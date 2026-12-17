'use strict';
/**
 * A small ASN.1 reader and DER writer for the S/MIME code (CMS messages,
 * certificates, OCSP answers and revocation lists).
 *
 * Why not node-forge's ASN.1 module for everything? Signatures cover the
 * exact bytes that were signed. This reader keeps the position of every
 * element in the original buffer, so `raw(node)` returns those bytes
 * unchanged instead of an encoding made again (which may differ for BER
 * input). It reads BER as well (indefinite lengths, constructed strings),
 * which Outlook and other programs use for large messages.
 *
 * Reading:  decode(buffer) -> node
 *   node = { cls, tag, constructed, start, header, end, children?, value? }
 *   cls: 0 universal, 1 application, 2 context-specific, 3 private
 *   value: the content bytes of primitive elements
 * Writing:  seq(...), set(...), oid('1.2.3'), int(n), octets(buf), ...
 *   each returns a Buffer with the DER encoding.
 */

const UNIVERSAL = 0;
const CONTEXT = 2;

/** Universal tags used below. */
const T = {
  BOOLEAN: 1, INTEGER: 2, BIT_STRING: 3, OCTET_STRING: 4, NULL: 5, OID: 6, ENUMERATED: 10,
  UTF8: 12, SEQUENCE: 16, SET: 17, PRINTABLE: 19, IA5: 22, UTC_TIME: 23, GENERALIZED_TIME: 24
};

/* ------------------------------------------------------------------ */
/* Reading                                                             */
/* ------------------------------------------------------------------ */

/**
 * Decode one element at `pos` (BER or DER).
 * @param {Buffer} buf
 * @param {number} [pos]
 * @param {number} [depth] protection against deeply nested input
 * @returns {object} node
 */
function decode(buf, pos = 0, depth = 0) {
  if (depth > 64) throw new Error('ASN.1 nesting too deep');
  const start = pos;
  if (pos + 2 > buf.length) throw new Error('ASN.1 element cut off');
  const first = buf[pos++];
  const cls = first >> 6;
  const constructed = !!(first & 0x20);
  let tag = first & 0x1f;
  if (tag === 0x1f) {
    // High tag numbers in base-128.
    tag = 0;
    let b;
    do {
      if (pos >= buf.length) throw new Error('ASN.1 tag cut off');
      b = buf[pos++];
      tag = tag * 128 + (b & 0x7f);
    } while (b & 0x80);
  }
  if (pos >= buf.length) throw new Error('ASN.1 length missing');
  let len = buf[pos++];
  let indefinite = false;
  if (len === 0x80) {
    indefinite = true;
  } else if (len & 0x80) {
    const n = len & 0x7f;
    if (n > 4 || pos + n > buf.length) throw new Error('ASN.1 length too large');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[pos++];
  }
  const header = pos - start;
  const node = { cls, tag, constructed, start, header, end: 0, buf };
  if (indefinite) {
    // BER: children until the end-of-contents marker 00 00.
    if (!constructed) throw new Error('ASN.1 indefinite primitive');
    node.children = [];
    for (;;) {
      if (pos + 2 > buf.length) throw new Error('ASN.1 end-of-contents missing');
      if (buf[pos] === 0 && buf[pos + 1] === 0) { pos += 2; break; }
      const child = decode(buf, pos, depth + 1);
      node.children.push(child);
      pos = child.end;
    }
    node.end = pos;
    return node;
  }
  const end = pos + len;
  if (end > buf.length) throw new Error('ASN.1 element longer than the data');
  node.end = end;
  if (constructed) {
    node.children = [];
    while (pos < end) {
      const child = decode(buf, pos, depth + 1);
      node.children.push(child);
      pos = child.end;
    }
  } else {
    node.value = buf.subarray(pos, end);
  }
  return node;
}

/** The original bytes of an element (header included). */
function raw(node) {
  return node.buf.subarray(node.start, node.end);
}

/** Is the node a universal element with this tag? */
function is(node, tag) {
  return !!node && node.cls === UNIVERSAL && node.tag === tag;
}

/** Is the node the context-specific element [n]? */
function isCtx(node, n) {
  return !!node && node.cls === CONTEXT && node.tag === n;
}

/** Children of a constructed node ([] otherwise). */
function kids(node) {
  return node?.children || [];
}

/**
 * Content bytes of a string-like element. Constructed (BER, in pieces)
 * strings are joined.
 */
function bytes(node) {
  if (!node) return Buffer.alloc(0);
  if (!node.constructed) return Buffer.from(node.value);
  return Buffer.concat(kids(node).map(bytes));
}

/** Dotted text of an OBJECT IDENTIFIER node. */
function oidOf(node) {
  if (!node || node.constructed) return '';
  const v = node.value;
  if (!v.length) return '';
  const parts = [];
  let n = 0;
  for (let i = 0; i < v.length; i++) {
    n = n * 128 + (v[i] & 0x7f);
    if (!(v[i] & 0x80)) {
      if (!parts.length) {
        const a = n < 40 ? 0 : n < 80 ? 1 : 2;
        parts.push(a, n - a * 40);
      } else {
        parts.push(n);
      }
      n = 0;
    }
  }
  return parts.join('.');
}

/** INTEGER as hex text without leading zeros (serial numbers). */
function intHex(node) {
  const hex = Buffer.from(node.value).toString('hex').replace(/^(00)+/, '');
  return (hex || '0').toUpperCase();
}

/** INTEGER / ENUMERATED as a JavaScript number (small values). */
function intOf(node) {
  let n = 0;
  for (const b of node.value) n = n * 256 + b;
  return n;
}

/** Date of a UTCTime / GeneralizedTime node, or null. */
function timeOf(node) {
  if (!node) return null;
  const s = Buffer.from(node.value).toString('latin1');
  let m;
  if (node.tag === T.UTC_TIME) {
    m = /^(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?Z$/.exec(s);
    if (!m) return null;
    const y = Number(m[1]);
    return new Date(Date.UTC(y < 50 ? 2000 + y : 1900 + y, m[2] - 1, m[3], m[4], m[5], m[6] || 0));
  }
  m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?:\.\d+)?Z$/.exec(s);
  if (!m) return null;
  return new Date(Date.UTC(m[1], m[2] - 1, m[3], m[4], m[5], m[6]));
}

/** Content of a BIT STRING without the "unused bits" byte. */
function bitString(node) {
  return bytes(node).subarray(1);
}

/** Algorithm OID of an AlgorithmIdentifier node. */
function algOf(node) {
  return oidOf(kids(node)[0]);
}

/* ------------------------------------------------------------------ */
/* Writing (DER)                                                       */
/* ------------------------------------------------------------------ */

/** DER length bytes. */
function lengthBytes(n) {
  if (n < 0x80) return Buffer.from([n]);
  const out = [];
  while (n > 0) { out.unshift(n & 0xff); n = Math.floor(n / 256); }
  return Buffer.from([0x80 | out.length, ...out]);
}

/**
 * Element with a tag byte and content.
 * @param {number} first identifier byte (class, constructed bit, tag)
 * @param {Buffer} content
 */
function tlv(first, content) {
  return Buffer.concat([Buffer.from([first]), lengthBytes(content.length), content]);
}

const seq = (...items) => tlv(0x30, Buffer.concat(items.filter(Boolean)));
/** SET OF in DER order (elements sorted by their encoding). */
const set = (...items) => tlv(0x31, Buffer.concat(items.filter(Boolean).sort(Buffer.compare)));
const octets = (buf) => tlv(0x04, Buffer.from(buf));
const nul = () => Buffer.from([0x05, 0x00]);
const bits = (buf) => tlv(0x03, Buffer.concat([Buffer.from([0]), Buffer.from(buf)]));
const utf8 = (s) => tlv(0x0c, Buffer.from(String(s), 'utf8'));
/** [n] EXPLICIT (constructed, wraps whole elements). */
const explicit = (n, ...items) => tlv(0xa0 | n, Buffer.concat(items.filter(Boolean)));
/** [n] IMPLICIT constructed (replaces the SEQUENCE / SET tag). */
const implicitCons = (n, content) => tlv(0xa0 | n, content);
/** [n] IMPLICIT primitive (replaces e.g. the OCTET STRING tag). */
const implicitPrim = (n, content) => tlv(0x80 | n, Buffer.from(content));

/** OBJECT IDENTIFIER of dotted text. */
function oid(text) {
  const p = String(text).split('.').map(Number);
  const out = [40 * p[0] + p[1]];
  for (const n of p.slice(2)) {
    const b = [n & 0x7f];
    let v = Math.floor(n / 128);
    while (v > 0) { b.unshift((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
    out.push(...b);
  }
  return tlv(0x06, Buffer.from(out));
}

/** INTEGER of a small number or of big-endian bytes (made positive). */
function int(value) {
  let b;
  if (Buffer.isBuffer(value)) {
    b = Buffer.from(value);
    let i = 0;
    while (i < b.length - 1 && b[i] === 0 && !(b[i + 1] & 0x80)) i++;
    b = b.subarray(i);
    if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  } else {
    const out = [];
    let n = value;
    do { out.unshift(n & 0xff); n = Math.floor(n / 256); } while (n > 0);
    if (out[0] & 0x80) out.unshift(0);
    b = Buffer.from(out);
  }
  return tlv(0x02, b);
}

/** UTCTime (dates 1950-2049) or GeneralizedTime. */
function time(date) {
  const d = new Date(date);
  const pad = (n, l = 2) => String(n).padStart(l, '0');
  const body = `${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  const y = d.getUTCFullYear();
  if (y >= 1950 && y < 2050) return tlv(0x17, Buffer.from(`${pad(y % 100)}${body}`, 'latin1'));
  return tlv(0x18, Buffer.from(`${pad(y, 4)}${body}`, 'latin1'));
}

/** AlgorithmIdentifier: OID with optional parameters (Buffer, or null for none). */
function alg(id, params = null) {
  return seq(oid(id), params);
}

/** Change the first (tag) byte of a DER element, e.g. [0] IMPLICIT -> SET. */
function retag(der, first) {
  const out = Buffer.from(der);
  out[0] = first;
  return out;
}

module.exports = {
  T, UNIVERSAL, CONTEXT,
  decode, raw, is, isCtx, kids, bytes, oidOf, intHex, intOf, timeOf, bitString, algOf,
  tlv, seq, set, octets, nul, bits, utf8, explicit, implicitCons, implicitPrim, oid, int, time, alg, retag
};
