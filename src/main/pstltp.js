'use strict';
/**
 * Lists, tables and properties (LTP) layer of Outlook data files, after
 * [MS-PST] section 2.3. It sits on top of the node database (pstndb.js):
 *
 *  - Heap-on-node (HN): a node's data stream divided into small
 *    allocations, addressed by heap ids (HID). A heap spans one or more
 *    blocks ("pages") of at most 8176 bytes.
 *  - BTree-on-heap (BTH): a sorted key/value tree stored in a heap.
 *  - Property context (PC): the properties of a folder, message or
 *    attachment, as a BTH keyed by property id.
 *  - Table context (TC): a table (folder list, message list, recipients,
 *    attachments) with fixed-size rows and a row index.
 *
 * Values larger than 3580 bytes (the biggest heap allocation Outlook
 * accepts) are stored in subnodes of the node instead.
 *
 * The module both parses (for the template file) and builds these
 * structures.
 */

/** Largest heap allocation Outlook accepts ([MS-PST] 2.3.3.3). */
const MAX_ALLOC = 3580;
/** Largest heap page (= one data block). */
const MAX_PAGE = 8176;

/** Property types ([MS-OXCDATA] 2.11.1). */
const PT = {
  I2: 0x0002, I4: 0x0003, R4: 0x0004, R8: 0x0005, CURRENCY: 0x0006, APPTIME: 0x0007,
  ERROR: 0x000a, BOOLEAN: 0x000b, OBJECT: 0x000d, I8: 0x0014, STRING8: 0x001e,
  UNICODE: 0x001f, SYSTIME: 0x0040, CLSID: 0x0048, BINARY: 0x0102
};

/** Types whose value fits in the 4 bytes of a PC record. */
const INLINE = new Set([PT.I2, PT.I4, PT.R4, PT.ERROR, PT.BOOLEAN]);
/** Fixed-size types and their sizes in a table row. */
const FIXED = {
  [PT.I2]: 2, [PT.I4]: 4, [PT.R4]: 4, [PT.ERROR]: 4, [PT.BOOLEAN]: 1,
  [PT.R8]: 8, [PT.CURRENCY]: 8, [PT.APPTIME]: 8, [PT.I8]: 8, [PT.SYSTIME]: 8
};

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

/**
 * Split a node's data into heap pages and give access to allocations.
 * `pages` is an array of Buffers (one per block); for a parsed node with
 * several blocks the caller passes them separately - the template's nodes
 * are all single-block, which is what parseHeap() assumes when given one
 * Buffer.
 */
function parseHeap(data) {
  const pages = Array.isArray(data) ? data : [data];
  const first = pages[0];
  if (first[2] !== 0xec) throw new Error('Not a heap');
  const alloc = (hid) => {
    if (!hid) return Buffer.alloc(0);
    const page = pages[hid >>> 16];
    const index = (hid >>> 5) & 0x7ff;
    const map = page.readUInt16LE(0);
    const start = page.readUInt16LE(map + 4 + (index - 1) * 2);
    const end = page.readUInt16LE(map + 4 + index * 2);
    return page.subarray(start, end);
  };
  return { clientSig: first[3], root: first.readUInt32LE(4), alloc };
}

/** Read all records of a BTH. @returns {{key:Buffer, value:Buffer}[]} */
function parseBth(heap, hid) {
  const h = heap.alloc(hid);
  if (h[0] !== 0xb5) throw new Error('Not a BTH');
  const cbKey = h[1];
  const cbEnt = h[2];
  const levels = h[3];
  const root = h.readUInt32LE(4);
  const out = [];
  const walk = (id, level) => {
    if (!id) return;
    const a = heap.alloc(id);
    const size = level > 0 ? cbKey + 4 : cbKey + cbEnt;
    for (let o = 0; o + size <= a.length; o += size) {
      if (level > 0) walk(a.readUInt32LE(o + cbKey), level - 1);
      else out.push({ key: a.subarray(o, o + cbKey), value: a.subarray(o + cbKey, o + size) });
    }
  };
  walk(root, levels);
  return out;
}

/**
 * Parse a property context. Values stored in subnodes are looked up in
 * `subs` (Map nid -> { data }).
 * @returns {Map<number, {type:number, value:Buffer|number}>} keyed by property id
 */
function parsePc(data, subs = new Map()) {
  const heap = parseHeap(data);
  if (heap.clientSig !== 0xbc) throw new Error('Not a property context');
  const props = new Map();
  for (const { key, value } of parseBth(heap, heap.root)) {
    const id = key.readUInt16LE(0);
    const type = value.readUInt16LE(0);
    const ref = value.readUInt32LE(2);
    let v;
    if (INLINE.has(type)) v = ref;
    else if ((ref & 0x1f) === 0) v = Buffer.from(heap.alloc(ref));
    else v = subs.get(ref)?.data || Buffer.alloc(0);
    props.set(id, { type, value: v });
  }
  return props;
}

/**
 * Parse a table context's column descriptors and rows (rows only when
 * stored in the heap; the template's tables are small or empty).
 */
function parseTc(data, subs = new Map()) {
  const heap = parseHeap(data);
  if (heap.clientSig !== 0x7c) throw new Error('Not a table context');
  const info = heap.alloc(heap.root);
  const cCols = info[1];
  const rgib = [info.readUInt16LE(2), info.readUInt16LE(4), info.readUInt16LE(6), info.readUInt16LE(8)];
  const hnidRows = info.readUInt32LE(14);
  const columns = [];
  for (let i = 0; i < cCols; i++) {
    const o = 22 + i * 8;
    const tag = info.readUInt32LE(o);
    columns.push({ tag, type: tag & 0xffff, id: tag >>> 16, ib: info.readUInt16LE(o + 4), cb: info[o + 6], bit: info[o + 7] });
  }
  let rows = Buffer.alloc(0);
  if (hnidRows && (hnidRows & 0x1f) === 0) rows = heap.alloc(hnidRows);
  else if (hnidRows) rows = subs.get(hnidRows)?.data || Buffer.alloc(0);
  const rowSize = rgib[3];
  const list = [];
  for (let o = 0; rowSize && o + rowSize <= rows.length; o += rowSize) {
    const row = rows.subarray(o, o + rowSize);
    const cells = new Map();
    for (const c of columns) {
      if (!(row[rgib[2] + (c.bit >> 3)] & (0x80 >> (c.bit & 7)))) continue;
      let v = c.cb === 8 ? row.readBigUInt64LE(c.ib) : c.cb === 4 ? row.readUInt32LE(c.ib) : c.cb === 2 ? row.readUInt16LE(c.ib) : row[c.ib];
      if (!FIXED[c.type] && typeof v === 'number') v = (v & 0x1f) === 0 ? Buffer.from(heap.alloc(v)) : subs.get(v)?.data;
      cells.set(c.id, v);
    }
    list.push(cells);
  }
  return { columns, rgib, rows: list };
}

/* ------------------------------------------------------------------ */
/* Building                                                            */
/* ------------------------------------------------------------------ */

/**
 * Collects heap allocations and lays them out in pages. Every allocation
 * must be at most 3580 bytes. Allocations are numbered per page; the
 * returned HID encodes page and index.
 */
class HeapBuilder {
  constructor(clientSig) {
    this.clientSig = clientSig;
    this.pages = [{ allocs: [], size: 0 }];
  }

  /** Header size of heap page n ([MS-PST] 2.3.1.2 - 2.3.1.4). */
  static headerSize(n) {
    if (n === 0) return 12;
    if (n % 128 === 8) return 66;
    return 2;
  }

  /** Add an allocation. @returns {number} its HID */
  add(buf) {
    if (buf.length > MAX_ALLOC) throw new Error('Heap allocation too big');
    let n = this.pages.length - 1;
    let page = this.pages[n];
    /* Room needed: data, plus a 2-byte page map entry, plus the page map head (4 + 2 bytes). */
    const fits = (p, k) => HeapBuilder.headerSize(k) + p.size + buf.length + 1 + 6 + 2 * (p.allocs.length + 2) <= MAX_PAGE;
    if (!fits(page, n)) {
      page = { allocs: [], size: 0 };
      this.pages.push(page);
      n += 1;
    }
    page.allocs.push(buf);
    page.size += buf.length;
    return ((n << 16) | (page.allocs.length << 5)) >>> 0;
  }

  /** Replace an allocation (same size or smaller; used for the root record set last). */
  set(hid, buf) {
    const page = this.pages[hid >>> 16];
    const index = (hid >>> 5) & 0x7ff;
    page.size += buf.length - page.allocs[index - 1].length;
    page.allocs[index - 1] = buf;
  }

  /** Encode the heap. @returns {Buffer[]} one Buffer per page (= per block) */
  finish(userRoot) {
    return this.pages.map((page, n) => {
      const head = HeapBuilder.headerSize(n);
      const body = Buffer.concat([Buffer.alloc(head), ...page.allocs]);
      const mapAt = body.length + (body.length & 1);
      const out = Buffer.alloc(mapAt + 4 + 2 * (page.allocs.length + 1));
      body.copy(out, 0);
      out.writeUInt16LE(mapAt, 0); // ibHnpm
      if (n === 0) {
        out[2] = 0xec; // bSig
        out[3] = this.clientSig;
        out.writeUInt32LE(userRoot >>> 0, 4);
        /* rgbFillLevel (bytes 8-11) stays 0: "empty" levels are a hint only. */
      }
      out.writeUInt16LE(page.allocs.length, mapAt); // cAlloc
      out.writeUInt16LE(0, mapAt + 2); // cFree
      let at = head;
      out.writeUInt16LE(at, mapAt + 4);
      page.allocs.forEach((a, i) => {
        at += a.length;
        out.writeUInt16LE(at, mapAt + 6 + i * 2);
      });
      return out;
    });
  }
}

/**
 * Build a BTH in a heap from records sorted by key. Leaves and index
 * nodes are split to stay within the allocation limit.
 * @returns {number} HID of the BTH header
 */
function buildBth(heap, cbKey, cbEnt, records, headerHid = heap.add(Buffer.alloc(8))) {
  /* The header is allocated first (as Outlook does; some readers expect
   * the BTH header of a property context at HID 0x20) and filled in last. */
  const header = Buffer.alloc(8);
  header[0] = 0xb5;
  header[1] = cbKey;
  header[2] = cbEnt;
  if (!records.length) {
    heap.set(headerHid, header);
    return headerHid;
  }
  let level = 0;
  let size = cbKey + cbEnt;
  let nodes = records; // [{ key: Buffer, value: Buffer }]
  for (;;) {
    const per = Math.floor(MAX_ALLOC / size);
    const next = [];
    for (let i = 0; i < nodes.length; i += per) {
      const part = nodes.slice(i, i + per);
      const hid = heap.add(Buffer.concat(part.flatMap((r) => [r.key, r.value])));
      const ref = Buffer.alloc(4);
      ref.writeUInt32LE(hid >>> 0, 0);
      next.push({ key: part[0].key, value: ref });
    }
    if (next.length === 1) {
      header[3] = level;
      header.writeUInt32LE(next[0].value.readUInt32LE(0), 4);
      heap.set(headerHid, header);
      return headerHid;
    }
    nodes = next;
    level += 1;
    size = cbKey + 4;
  }
}

/** Encode a property value to bytes (strings as UTF-16LE without terminator). */
function encodeValue(type, value) {
  if (Buffer.isBuffer(value)) return value;
  switch (type) {
    case PT.UNICODE: return Buffer.from(String(value), 'utf16le');
    case PT.STRING8: return Buffer.from(String(value), 'latin1');
    case PT.SYSTIME: case PT.I8: {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(BigInt(value), 0);
      return b;
    }
    case PT.R8: {
      const b = Buffer.alloc(8);
      b.writeDoubleLE(value, 0);
      return b;
    }
    default: throw new Error(`Unsupported property type ${type}`);
  }
}

/**
 * Allocates subnode ids for values too big for the heap
 * (NID_TYPE_LTP, the only type Outlook follows from a table cell).
 */
class SubnodeIds {
  constructor(start = 1) {
    this.next = start;
    this.values = []; // [{ nid, data }]
  }

  store(data) {
    const nid = ((this.next++ << 5) | 0x1f) >>> 0;
    this.values.push({ nid, data });
    return nid;
  }
}

/**
 * Build a property context.
 * @param {{id:number, type:number, value:any}[]} props
 * @param {SubnodeIds} big where values over 3580 bytes go
 * @returns {Buffer[]} heap pages
 */
function buildPc(props, big) {
  const heap = new HeapBuilder(0xbc);
  const headerHid = heap.add(Buffer.alloc(8)); // BTH header at HID 0x20, like Outlook
  const records = [];
  for (const p of [...props].sort((a, b) => a.id - b.id)) {
    const key = Buffer.alloc(2);
    key.writeUInt16LE(p.id, 0);
    const value = Buffer.alloc(6);
    value.writeUInt16LE(p.type, 0);
    if (INLINE.has(p.type)) {
      const v = p.type === PT.BOOLEAN ? (p.value ? 1 : 0) : p.value;
      if (p.type === PT.R4) value.writeFloatLE(v, 2);
      else if (p.type === PT.I2) value.writeUInt16LE(v & 0xffff, 2);
      else value.writeUInt32LE(v >>> 0, 2);
    } else {
      const bytes = encodeValue(p.type, p.value);
      const ref = !bytes.length ? 0 : bytes.length > MAX_ALLOC ? big.store(bytes) : heap.add(bytes);
      value.writeUInt32LE(ref >>> 0, 2);
    }
    records.push({ key, value });
  }
  const root = buildBth(heap, 2, 6, records, headerHid);
  return heap.finish(root);
}

/**
 * Build a table context with the column layout of a template table
 * (Outlook expects folder and message tables to have the columns of its
 * templates).
 * @param {{columns, rgib}} layout from parseTc() of the template
 * @param {{rowId:number, cells: Map<number, any>}[]} rows cells keyed by property id
 * @param {SubnodeIds} big where the row matrix and big values go
 * @returns {Buffer[]} heap pages
 */
function buildTc(layout, rows, big) {
  const { columns, rgib } = layout;
  const heap = new HeapBuilder(0x7c);
  /* Outlook's order: row index BTH header (HID 0x20), then TCINFO (0x40). */
  const indexHid = heap.add(Buffer.alloc(8));
  const infoHid = heap.add(Buffer.alloc(22 + columns.length * 8));
  const rowSize = rgib[3];
  const matrix = Buffer.alloc(rowSize * rows.length);
  rows.forEach((r, i) => {
    const row = matrix.subarray(i * rowSize, (i + 1) * rowSize);
    for (const c of columns) {
      let v;
      if (c.id === 0x67f2) v = r.rowId; // PidTagLtpRowId
      else if (c.id === 0x67f3) v = r.rowVer || 0; // PidTagLtpRowVer
      else v = r.cells.get(c.id);
      if (v === undefined || v === null || v === '') continue;
      if (FIXED[c.type]) {
        if (c.cb === 8) {
          if (c.type === PT.R8) row.writeDoubleLE(v, c.ib);
          else row.writeBigUInt64LE(BigInt(v), c.ib);
        } else if (c.cb === 4) row.writeUInt32LE((typeof v === 'boolean' ? +v : v) >>> 0, c.ib);
        else if (c.cb === 2) row.writeUInt16LE(v & 0xffff, c.ib);
        else row[c.ib] = typeof v === 'boolean' ? +v : v & 0xff;
      } else {
        const bytes = encodeValue(c.type, v);
        if (!bytes.length) continue;
        const ref = bytes.length > MAX_ALLOC ? big.store(bytes) : heap.add(bytes);
        row.writeUInt32LE(ref >>> 0, c.ib);
      }
      row[rgib[2] + (c.bit >> 3)] |= 0x80 >> (c.bit & 7); // cell exists
    }
  });

  /* Row index: BTH of (row id -> row number), sorted by row id. */
  const index = rows
    .map((r, i) => ({ id: r.rowId >>> 0, i }))
    .sort((a, b) => a.id - b.id)
    .map(({ id, i }) => {
      const key = Buffer.alloc(4);
      key.writeUInt32LE(id, 0);
      const value = Buffer.alloc(4);
      value.writeUInt32LE(i, 0);
      return { key, value };
    });
  const rowIndex = buildBth(heap, 4, 4, index, indexHid);

  /* Row matrix: in the heap when small, else in a subnode whose blocks
   * each hold whole rows. */
  let hnidRows = 0;
  if (matrix.length && matrix.length <= MAX_ALLOC) hnidRows = heap.add(matrix);
  else if (matrix.length) {
    /* Every block but the last is padded to the full 8176 bytes, as
     * Outlook writes them (readers compute row offsets that way). */
    const perBlock = Math.floor(MAX_PAGE / rowSize);
    const chunks = [];
    for (let o = 0; o < matrix.length; o += perBlock * rowSize) {
      const part = matrix.subarray(o, o + perBlock * rowSize);
      const last = o + perBlock * rowSize >= matrix.length;
      chunks.push(last ? part : Buffer.concat([part, Buffer.alloc(MAX_PAGE - part.length)]));
    }
    hnidRows = big.store(chunks);
  }

  const info = Buffer.alloc(22 + columns.length * 8);
  info[0] = 0x7c;
  info[1] = columns.length;
  rgib.forEach((v, i) => info.writeUInt16LE(v, 2 + i * 2));
  info.writeUInt32LE(rowIndex >>> 0, 10);
  info.writeUInt32LE(hnidRows >>> 0, 14);
  info.writeUInt32LE(0, 18); // hidIndex: deprecated
  columns.forEach((c, i) => {
    const o = 22 + i * 8;
    info.writeUInt32LE(c.tag >>> 0, o);
    info.writeUInt16LE(c.ib, o + 4);
    info[o + 6] = c.cb;
    info[o + 7] = c.bit;
  });
  heap.set(infoHid, info);
  return heap.finish(infoHid);
}

module.exports = {
  PT, MAX_ALLOC, MAX_PAGE, parseHeap, parseBth, parsePc, parseTc,
  HeapBuilder, buildBth, buildPc, buildTc, SubnodeIds, encodeValue
};
