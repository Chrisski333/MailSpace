'use strict';
/**
 * Node database (NDB) layer of Outlook data files (.pst, Unicode format),
 * after Microsoft's open specification [MS-PST], section 2.2.
 *
 * A PST file is a database of "nodes". Each node has an id (NID), a parent
 * NID, a data stream and optionally a tree of "subnodes" (nodes that belong
 * to it alone, e.g. the attachments of a message). Data streams are stored
 * in "blocks" of at most 8 KiB; bigger streams use a tree of block lists
 * (XBLOCK / XXBLOCK). Two B-trees index everything: the node B-tree (NBT,
 * NID -> data/subnode block) and the block B-tree (BBT, block id -> file
 * offset and size). Allocation maps (AMap) record which 64-byte slots of
 * the file are in use.
 *
 * This module offers:
 *  - readPst(): a small reader that loads all nodes of a (small) PST file
 *    into memory. MailSpace uses it for the empty Outlook data file that
 *    serves as template (see pstwrite.js) and in tests, to check files it
 *    wrote. Reading big files for import is done by pst-extractor (pst.js).
 *  - NdbWriter: writes a new PST file from scratch: blocks, data trees,
 *    subnode trees, both B-trees, the allocation maps, the density list
 *    and the header with its checksums.
 *
 * Only the Unicode (64-bit) format is written: it has no 2 GB limit and is
 * what every Outlook since 2003 creates. Blocks are written unencoded
 * (bCryptMethod = NDB_CRYPT_NONE), which Outlook accepts.
 */
const fs = require('node:fs');

/* ------------------------------------------------------------------ */
/* Constants of the Unicode format                                     */
/* ------------------------------------------------------------------ */

const PAGE_SIZE = 512;
/** Usable bytes of a page (the rest is the 16-byte page trailer). */
const PAGE_DATA = 496;
const MAX_BLOCK = 8192;
const BLOCK_TRAILER = 16;
/** Largest payload of one data block. */
const MAX_BLOCK_DATA = MAX_BLOCK - BLOCK_TRAILER; // 8176
/** Block ids in a XBLOCK / XXBLOCK: (8176 - 8) / 8. */
const XBLOCK_MAX = 1021;
/** Entries of a SLBLOCK: (8176 - 8) / 24. */
const SLBLOCK_MAX = 340;
/** Entries of a SIBLOCK: (8176 - 8) / 16. */
const SIBLOCK_MAX = 510;

const DLIST_OFFSET = 0x4200;
const AMAP_FIRST = 0x4400;
/** Bytes covered by one allocation map: 496 bytes * 8 bits * 64 bytes. */
const AMAP_RANGE = PAGE_DATA * 8 * 64; // 253952
const PMAP_EVERY = 8;
const FMAP_FIRST = 128;
const FMAP_EVERY = PAGE_DATA; // 496 AMaps per FMap page
const FPMAP_FIRST = 128 * 64;
const FPMAP_EVERY = PAGE_DATA * 64;

const PT = { BBT: 0x80, NBT: 0x81, FMAP: 0x82, PMAP: 0x83, AMAP: 0x84, FPMAP: 0x85, DL: 0x86 };

/* Header field offsets (Unicode header, [MS-PST] 2.2.2.6). */
const H = {
  magic: 0, crcPartial: 4, ver: 10, bidNextP: 32, unique: 40, rgnid: 44,
  root: 180, fileEof: 184, amapLast: 192, amapFree: 200, pmapFree: 208,
  nbtBid: 216, nbtIb: 224, bbtBid: 232, bbtIb: 240, amapValid: 248,
  rgbFM: 256, rgbFP: 384, sentinel: 512, crypt: 513, bidNextB: 516, crcFull: 524
};
const HEADER_SIZE = 564;

/* ------------------------------------------------------------------ */
/* Checksums                                                           */
/* ------------------------------------------------------------------ */

/** CRC table of [MS-PST] 5.3: the usual CRC-32 polynomial (reflected). */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

/**
 * The CRC of [MS-PST] 5.3. Unlike zlib's CRC-32 it starts at 0 and the
 * result is not inverted.
 */
function crc32(buf, start = 0, end = buf.length) {
  let crc = 0;
  for (let i = start; i < end; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return crc >>> 0;
}

/** Signature of a block or page: its file offset and id folded to 16 bits ([MS-PST] 5.5). */
function computeSig(ib, bid) {
  const x = BigInt(ib) ^ BigInt(bid);
  return Number(((x >> 16n) ^ x) & 0xffffn);
}

/** 64-bit little-endian helpers (offsets and ids stay below 2^53). */
const rd64 = (b, o) => Number(b.readBigUInt64LE(o));
const wr64 = (b, v, o) => b.writeBigUInt64LE(BigInt(v), o);

/** Size of a block on disk: payload plus trailer, rounded up to 64 bytes. */
const blockSpan = (cb) => Math.ceil((cb + BLOCK_TRAILER) / 64) * 64;

/** Number of map pages (AMap, PMap, FMap, FPMap) at the start of AMap region i. */
function mapPages(i) {
  const pmap = i % PMAP_EVERY === 0;
  const fmap = pmap && i >= FMAP_FIRST && (i - FMAP_FIRST) % FMAP_EVERY === 0;
  const fpmap = pmap && i >= FPMAP_FIRST && (i - FPMAP_FIRST) % FPMAP_EVERY === 0;
  return 1 + (pmap ? 1 : 0) + (fmap ? 1 : 0) + (fpmap ? 1 : 0);
}

/* ------------------------------------------------------------------ */
/* Reader                                                              */
/* ------------------------------------------------------------------ */

/**
 * Load every node of a Unicode PST file held in a Buffer.
 * @returns {{ header: Buffer, nodes: Map<number, {nid:number, parent:number, data:Buffer, subs:Map}> , bbt: Map }}
 *   subs maps a subnode NID to { nid, data, subs } in the same shape.
 */
function readPst(file, { decode } = {}) {
  if (file.readUInt32LE(0) !== 0x4e444221) throw new Error('Not an Outlook data file');
  const ver = file.readUInt16LE(H.ver);
  if (ver < 23) throw new Error('Only the Unicode format of Outlook data files is supported');
  const header = Buffer.from(file.subarray(0, HEADER_SIZE));
  const crypt = file[H.crypt];
  if (crypt !== 0 && crypt !== 1) throw new Error('Unsupported encoding of the Outlook data file');
  const permute = crypt === 1 ? decode || defaultDecode() : null;

  /* Walk a B-tree; `leaf` receives each leaf entry's offset. */
  const walk = (ib, type, leaf) => {
    const page = file.subarray(ib, ib + PAGE_SIZE);
    if (page[PAGE_DATA] !== type) throw new Error(`Damaged B-tree page at ${ib}`);
    const cEnt = page[488];
    const cbEnt = page[490];
    const level = page[491];
    for (let i = 0; i < cEnt; i++) {
      const o = i * cbEnt;
      if (level > 0) walk(rd64(page, o + 16), type, leaf);
      else leaf(page, o);
    }
  };

  const bbt = new Map();
  walk(rd64(header, H.bbtIb), PT.BBT, (p, o) => {
    bbt.set(rd64(p, o) & ~1, { ib: rd64(p, o + 8), cb: p.readUInt16LE(o + 16), cRef: p.readUInt16LE(o + 18) });
  });

  const block = (bid) => {
    const e = bbt.get(bid & ~1);
    if (!e) throw new Error(`Block ${bid} is missing`);
    const data = Buffer.from(file.subarray(e.ib, e.ib + e.cb));
    const internal = (bid & 2) !== 0;
    if (!internal && permute) for (let i = 0; i < data.length; i++) data[i] = permute[data[i]];
    return { data, internal };
  };

  /* A node's data: one block, or a XBLOCK/XXBLOCK tree of blocks. */
  const stream = (bid) => {
    if (!bid) return Buffer.alloc(0);
    const b = block(bid);
    if (!b.internal) return b.data;
    const parts = [];
    const cEnt = b.data.readUInt16LE(2);
    for (let i = 0; i < cEnt; i++) parts.push(stream(rd64(b.data, 8 + i * 8)));
    return Buffer.concat(parts);
  };

  /* A subnode tree (SLBLOCK / SIBLOCK). */
  const subtree = (bid, out = new Map()) => {
    if (!bid) return out;
    const b = block(bid).data;
    const level = b[1];
    const cEnt = b.readUInt16LE(2);
    for (let i = 0; i < cEnt; i++) {
      if (level === 0) {
        const o = 8 + i * 24;
        const nid = b.readUInt32LE(o);
        out.set(nid, { nid, data: stream(rd64(b, o + 8)), subs: subtree(rd64(b, o + 16)) });
      } else {
        subtree(rd64(b, 8 + i * 16 + 8), out);
      }
    }
    return out;
  };

  const nodes = new Map();
  walk(rd64(header, H.nbtIb), PT.NBT, (p, o) => {
    const nid = p.readUInt32LE(o);
    nodes.set(nid, {
      nid,
      parent: p.readUInt32LE(o + 24),
      data: stream(rd64(p, o + 8)),
      subs: subtree(rd64(p, o + 16))
    });
  });
  return { header, nodes, bbt };
}

/** The decoding table of NDB_CRYPT_PERMUTE ("compressible encryption"), from pst-extractor. */
function defaultDecode() {
  return require('pst-extractor/dist/PSTUtil.class.js').PSTUtil.compEnc;
}

/* ------------------------------------------------------------------ */
/* Writer                                                              */
/* ------------------------------------------------------------------ */

/**
 * Writes a new Unicode PST file. Blocks are written as they are created
 * (memory use stays small even for big exports); the B-trees, maps and
 * header follow in finish().
 *
 * Usage: addNode(nid, parent, writeData(buf), writeSubnodes([...])) for
 * every node, then finish(templateHeader, rgnid).
 */
class NdbWriter {
  /**
   * @param {string} file path of the new file (created with permissions 0600: it holds private mail)
   * @param {{ bidNextB?: number, bidNextP?: number }} [start] first block and page ids
   */
  constructor(file, start = {}) {
    this.fd = fs.openSync(file, 'w', 0o600);
    this.cursor = AMAP_FIRST; // next free byte; the first region starts with its map pages
    this.bitmaps = []; // one Uint8Array(496) per AMap region: 1 bit per 64 bytes
    this.bidNextB = start.bidNextB || 4; // data block ids count in steps of 4
    this.bidNextP = start.bidNextP || 1;
    /* Block B-tree entries, kept compact: [bid, ib, cb] triples. */
    this.bbt = [];
    /* Node B-tree entries: [nid, bidData, bidSub, parent]. */
    this.nbt = [];
    this.region(0);
  }

  /** Set up AMap region i: its map pages are allocated at its start. */
  region(i) {
    while (this.bitmaps.length <= i) {
      const bits = new Uint8Array(PAGE_DATA);
      const n = this.bitmaps.length;
      bits.fill(0xff, 0, mapPages(n)); // each map page is 512 bytes = 8 slots = 1 byte
      this.bitmaps.push(bits);
    }
  }

  /**
   * Reserve `size` bytes (a multiple of 64) aligned to `align`. Allocations
   * never cross the boundary of an AMap region or overlap its map pages.
   */
  alloc(size, align = 64) {
    let at = Math.ceil(this.cursor / align) * align;
    let r = Math.floor((at - AMAP_FIRST) / AMAP_RANGE);
    const start = (i) => AMAP_FIRST + i * AMAP_RANGE;
    if (at < start(r) + mapPages(r) * PAGE_SIZE) at = start(r) + mapPages(r) * PAGE_SIZE;
    if (at + size > start(r + 1)) {
      r += 1;
      at = start(r) + mapPages(r) * PAGE_SIZE;
    }
    this.region(r);
    const bits = this.bitmaps[r];
    const first = (at - start(r)) / 64;
    for (let b = first; b < first + size / 64; b++) bits[b >> 3] |= 0x80 >> (b & 7);
    this.cursor = at + size;
    return at;
  }

  write(buf, position) {
    let done = 0;
    while (done < buf.length) done += fs.writeSync(this.fd, buf, done, buf.length - done, position + done);
  }

  /** Write one block (payload at most 8176 bytes). @returns its block id */
  writeBlock(data, internal = false) {
    if (data.length > MAX_BLOCK_DATA) throw new Error('Block too big');
    const span = blockSpan(data.length);
    const ib = this.alloc(span);
    const bid = this.bidNextB + (internal ? 2 : 0);
    this.bidNextB += 4;
    const buf = Buffer.alloc(span);
    data.copy(buf, 0);
    const t = span - BLOCK_TRAILER;
    buf.writeUInt16LE(data.length, t);
    buf.writeUInt16LE(computeSig(ib, bid), t + 2);
    buf.writeUInt32LE(crc32(data), t + 4);
    wr64(buf, bid, t + 8);
    this.write(buf, ib);
    this.bbt.push([bid, ib, data.length]);
    return bid;
  }

  /**
   * Write a node's data stream. `chunks` is a Buffer (split into 8176-byte
   * blocks) or an array of Buffers that become one block each (heap pages
   * and table rows must not be split across blocks).
   * @returns {number} block id of the data (0 for an empty stream)
   */
  writeData(chunks) {
    if (Buffer.isBuffer(chunks)) {
      const list = [];
      for (let o = 0; o < chunks.length; o += MAX_BLOCK_DATA) list.push(chunks.subarray(o, o + MAX_BLOCK_DATA));
      chunks = list;
    }
    if (!chunks.length) return this.writeBlock(Buffer.alloc(0));
    if (chunks.length === 1) return this.writeBlock(chunks[0]);
    const total = chunks.reduce((s, c) => s + c.length, 0);
    let bids = chunks.map((c) => this.writeBlock(c));
    let level = 1;
    while (bids.length > 1 || level === 1) {
      const next = [];
      for (let i = 0; i < bids.length; i += XBLOCK_MAX) {
        const part = bids.slice(i, i + XBLOCK_MAX);
        const x = Buffer.alloc(8 + part.length * 8);
        x[0] = 0x01; // btype: XBLOCK / XXBLOCK
        x[1] = level;
        x.writeUInt16LE(part.length, 2);
        x.writeUInt32LE(total, 4); // lcbTotal: bytes of the whole stream
        part.forEach((b, k) => wr64(x, b, 8 + k * 8));
        next.push(this.writeBlock(x, true));
      }
      bids = next;
      level += 1;
      if (level > 2 && bids.length > 1) throw new Error('Value too big for an Outlook data file');
    }
    return bids[0];
  }

  /**
   * Write a subnode tree.
   * @param {{nid:number, bidData:number, bidSub:number}[]} entries
   * @returns {number} block id (0 without subnodes)
   */
  writeSubnodes(entries) {
    if (!entries.length) return 0;
    const sorted = [...entries].sort((a, b) => a.nid - b.nid);
    const leaves = [];
    for (let i = 0; i < sorted.length; i += SLBLOCK_MAX) {
      const part = sorted.slice(i, i + SLBLOCK_MAX);
      const b = Buffer.alloc(8 + part.length * 24);
      b[0] = 0x02; // btype: SLBLOCK
      b[1] = 0;
      b.writeUInt16LE(part.length, 2);
      part.forEach((e, k) => {
        wr64(b, e.nid, 8 + k * 24);
        wr64(b, e.bidData, 16 + k * 24);
        wr64(b, e.bidSub || 0, 24 + k * 24);
      });
      leaves.push({ nid: part[0].nid, bid: this.writeBlock(b, true) });
    }
    if (leaves.length === 1) return leaves[0].bid;
    if (leaves.length > SIBLOCK_MAX) throw new Error('Too many attachments or values in one item');
    const b = Buffer.alloc(8 + leaves.length * 16);
    b[0] = 0x02; // SIBLOCK
    b[1] = 1;
    b.writeUInt16LE(leaves.length, 2);
    leaves.forEach((e, k) => {
      wr64(b, e.nid, 8 + k * 16);
      wr64(b, e.bid, 16 + k * 16);
    });
    return this.writeBlock(b, true);
  }

  /** Enter a node into the node B-tree. */
  addNode(nid, parent, bidData, bidSub = 0) {
    this.nbt.push([nid >>> 0, bidData, bidSub, parent >>> 0]);
  }

  /** Write one B-tree page (512 bytes, 512-aligned). @returns {{bid, ib}} */
  writePage(type, entries, cbEnt, level, fill) {
    const ib = this.alloc(PAGE_SIZE, PAGE_SIZE);
    const bid = this.bidNextP++;
    const p = Buffer.alloc(PAGE_SIZE);
    entries.forEach((e, i) => fill(p, i * cbEnt, e));
    p[488] = entries.length;
    p[489] = Math.floor(488 / cbEnt);
    p[490] = cbEnt;
    p[491] = level;
    this.trailer(p, type, ib, bid);
    this.write(p, ib);
    return { bid, ib };
  }

  /** Fill in a page trailer: type, signature, CRC of the 496 data bytes, id. */
  trailer(p, type, ib, bid) {
    p[PAGE_DATA] = type;
    p[PAGE_DATA + 1] = type;
    const signed = type === PT.BBT || type === PT.NBT || type === PT.DL;
    p.writeUInt16LE(signed ? computeSig(ib, bid) : 0, PAGE_DATA + 2);
    p.writeUInt32LE(crc32(p, 0, PAGE_DATA), PAGE_DATA + 4);
    wr64(p, bid, PAGE_DATA + 8);
  }

  /**
   * Build a B-tree bottom-up from sorted leaf entries.
   * @returns {{bid, ib}} the root page
   */
  writeTree(type, leaves, cbLeaf, fillLeaf, keyOf) {
    const perLeaf = Math.floor(488 / cbLeaf);
    let level = 0;
    let refs = [];
    if (!leaves.length) return this.writePage(type, [], cbLeaf, 0, fillLeaf);
    for (let i = 0; i < leaves.length; i += perLeaf) {
      const part = leaves.slice(i, i + perLeaf);
      refs.push({ key: keyOf(part[0]), ...this.writePage(type, part, cbLeaf, 0, fillLeaf) });
    }
    /* Intermediate levels: BTENTRY = key, bid, ib (24 bytes, 20 per page). */
    while (refs.length > 1) {
      level += 1;
      const next = [];
      for (let i = 0; i < refs.length; i += 20) {
        const part = refs.slice(i, i + 20);
        const page = this.writePage(type, part, 24, level, (p, o, e) => {
          wr64(p, e.key, o);
          wr64(p, e.bid, o + 8);
          wr64(p, e.ib, o + 16);
        });
        next.push({ key: part[0].key, ...page });
      }
      refs = next;
    }
    return refs[0];
  }

  /**
   * Write both B-trees, the maps, the density list and the header.
   * @param {Buffer} template header of the template file (564 bytes); fields are copied from it
   * @param {number[]} rgnid next NID index per NID type (32 entries)
   */
  finish(template, rgnid) {
    this.nbt.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < this.nbt.length; i++) {
      if (this.nbt[i][0] === this.nbt[i - 1][0]) throw new Error(`Node ${this.nbt[i][0]} written twice`);
    }
    const nbtRoot = this.writeTree(PT.NBT, this.nbt, 32, (p, o, e) => {
      wr64(p, e[0], o); // nid (64-bit field, upper half zero)
      wr64(p, e[1], o + 8);
      wr64(p, e[2], o + 16);
      p.writeUInt32LE(e[3], o + 24);
    }, (e) => e[0]);
    /* The BBT lists blocks only (B-tree pages are not blocks). Block ids
     * were handed out in increasing order, so the list is already sorted. */
    const bbtRoot = this.writeTreeBbt();

    /* Grow the file to the end of the last AMap region, like Outlook. */
    const regions = this.bitmaps.length;
    const eof = AMAP_FIRST + regions * AMAP_RANGE;
    fs.ftruncateSync(this.fd, eof);

    /* Allocation maps and the deprecated PMap / FMap / FPMap pages. */
    let free = 0;
    for (let r = 0; r < regions; r++) {
      const base = AMAP_FIRST + r * AMAP_RANGE;
      const bits = this.bitmaps[r];
      const p = Buffer.alloc(PAGE_SIZE);
      Buffer.from(bits.buffer, bits.byteOffset, PAGE_DATA).copy(p, 0);
      this.trailer(p, PT.AMAP, base, base);
      this.write(p, base);
      for (const byte of bits) for (let k = 0; k < 8; k++) if (!(byte & (0x80 >> k))) free += 64;
      let at = base + PAGE_SIZE;
      if (r % PMAP_EVERY === 0) {
        const pm = Buffer.alloc(PAGE_SIZE, 0xff); // PMap: deprecated, all pages "in use"
        this.trailer(pm, PT.PMAP, at, at);
        this.write(pm, at);
        at += PAGE_SIZE;
      }
      if (r % PMAP_EVERY === 0 && r >= FMAP_FIRST && (r - FMAP_FIRST) % FMAP_EVERY === 0) {
        const fm = Buffer.alloc(PAGE_SIZE);
        /* Each byte: longest run of free slots in one of the following AMaps (max 255). */
        for (let k = 0; k < PAGE_DATA; k++) fm[k] = r + k < regions ? longestFree(this.bitmaps[r + k]) : 0xff;
        this.trailer(fm, PT.FMAP, at, at);
        this.write(fm, at);
        at += PAGE_SIZE;
      }
      if (r % PMAP_EVERY === 0 && r >= FPMAP_FIRST && (r - FPMAP_FIRST) % FPMAP_EVERY === 0) {
        const fp = Buffer.alloc(PAGE_SIZE, 0xff);
        this.trailer(fp, PT.FPMAP, at, at);
        this.write(fp, at);
      }
    }

    /* Density list: empty; Outlook fills it in on first use. Its id is
     * the next page id, as Outlook expects. */
    const dl = Buffer.alloc(PAGE_SIZE);
    dl[0] = 0; // not "backfill complete"
    dl[1] = 0; // no entries
    dl.writeUInt32LE(regions - 1, 4); // current AMap page
    this.trailer(dl, PT.DL, DLIST_OFFSET, this.bidNextP);
    this.write(dl, DLIST_OFFSET);

    /* Header. */
    const h = Buffer.alloc(HEADER_SIZE);
    template.copy(h, 0, 0, HEADER_SIZE);
    wr64(h, this.bidNextP, H.bidNextP);
    h.writeUInt32LE((template.readUInt32LE(H.unique) + 1) >>> 0, H.unique);
    rgnid.forEach((v, i) => h.writeUInt32LE(v >>> 0, H.rgnid + i * 4));
    wr64(h, eof, H.fileEof);
    wr64(h, AMAP_FIRST + (regions - 1) * AMAP_RANGE, H.amapLast);
    wr64(h, free, H.amapFree);
    wr64(h, 0, H.pmapFree);
    wr64(h, nbtRoot.bid, H.nbtBid);
    wr64(h, nbtRoot.ib, H.nbtIb);
    wr64(h, bbtRoot.bid, H.bbtBid);
    wr64(h, bbtRoot.ib, H.bbtIb);
    h[H.amapValid] = 0x02; // VALID_AMAP2
    h.fill(0xff, H.rgbFM, H.rgbFM + 128); // deprecated: MUST be 0xFF
    h.fill(0xff, H.rgbFP, H.rgbFP + 128);
    h[H.sentinel] = 0x80;
    h[H.crypt] = 0; // NDB_CRYPT_NONE
    wr64(h, this.bidNextB, H.bidNextB);
    h.writeUInt32LE(crc32(h, 8, 8 + 471), H.crcPartial);
    h.writeUInt32LE(crc32(h, 8, 8 + 516), H.crcFull);
    this.write(h, 0);
    fs.fsyncSync(this.fd);
    fs.closeSync(this.fd);
    this.fd = null;
    return { size: eof };
  }

  /** The block B-tree. Leaf entry: bid, ib, cb, cRef (24 bytes). */
  writeTreeBbt() {
    return this.writeTree(PT.BBT, this.bbt, 24, (p, o, e) => {
      wr64(p, e[0], o);
      wr64(p, e[1], o + 8);
      p.writeUInt16LE(e[2], o + 16);
      p.writeUInt16LE(2, o + 18); // cRef: references, as Outlook writes them
    }, (e) => e[0]);
  }

  /** Close the file without finishing it (after an error). */
  abort() {
    if (this.fd != null) fs.closeSync(this.fd);
    this.fd = null;
  }
}

/** Longest run of free 64-byte slots in an AMap, at most 255 (for the FMap). */
function longestFree(bits) {
  let best = 0;
  let run = 0;
  for (const byte of bits) {
    for (let k = 0; k < 8; k++) {
      if (byte & (0x80 >> k)) run = 0;
      else best = Math.max(best, ++run);
    }
  }
  return Math.min(best, 255);
}

module.exports = {
  readPst, NdbWriter, crc32, computeSig, blockSpan, mapPages,
  MAX_BLOCK_DATA, PAGE_SIZE, AMAP_FIRST, AMAP_RANGE, H, HEADER_SIZE
};
