'use strict';
/**
 * The MIME side of encryption and signatures (point 19).
 *
 * protect(): turns a finished message (built by Nodemailer) into a signed
 *   and/or encrypted one:
 *     OpenPGP: PGP/MIME (RFC 3156) - "multipart/signed" with an
 *              "application/pgp-signature" part, or "multipart/encrypted"
 *              with "application/pgp-encrypted" (signed in the same step)
 *     S/MIME:  RFC 8551 - "multipart/signed" with "application/pkcs7-signature",
 *              or "application/pkcs7-mime; smime-type=enveloped-data"
 *              around the signed message
 *   The headers that describe the message (From, To, Cc, Subject, Date,
 *   Message-ID, ...) stay outside, where every server and program needs
 *   them, and are repeated inside the protected part ("protected headers",
 *   RFC 9788). With `protectSubject` the outer subject becomes "..." and
 *   only the inner one is real (as in Thunderbird).
 *
 * unwrap(): the other way round when a message is read: decrypts and/or
 *   checks the signature, layer by layer, and returns a plain message that
 *   mailparser can show, plus a description of what was found.
 *
 * Everything runs on "latin1" strings, which hold bytes 1:1, so that
 * signed parts are checked on exactly the bytes that were signed.
 * The keys are handed in by the caller (mail.js); this module stores nothing.
 */
const crypto = require('node:crypto');
const libmime = require('libmime');

/** Headers repeated inside the protected part (never Bcc). */
const PROTECTED = ['from', 'to', 'cc', 'reply-to', 'subject', 'date', 'message-id', 'in-reply-to', 'references', 'followup-to', 'sender'];

/** Deepest nesting of protection layers that is unwrapped. */
const MAX_DEPTH = 5;

/* ------------------------------------------------------------------ */
/* Small MIME helpers                                                  */
/* ------------------------------------------------------------------ */

/**
 * Split an entity into header block and body.
 * @param {string} s latin1 text
 * @returns {{head:string, body:string}}
 */
function split(s) {
  const m = /\r?\n\r?\n/.exec(s);
  if (!m) return { head: s.replace(/\r?\n$/, ''), body: '' };
  return { head: s.slice(0, m.index), body: s.slice(m.index + m[0].length) };
}

/**
 * Header lines of a header block: [{ name, raw }]; `raw` keeps the folded
 * continuation lines (with CRLF) exactly.
 */
function headers(head) {
  const out = [];
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && out.length) { out[out.length - 1].raw += `\r\n${line}`; continue; }
    const i = line.indexOf(':');
    if (i <= 0) continue;
    out.push({ name: line.slice(0, i).trim(), raw: line });
  }
  return out;
}

/** Unfolded value of the first header with that name ('' if none). */
function value(list, name) {
  const h = list.find((x) => x.name.toLowerCase() === name);
  return h ? h.raw.slice(h.raw.indexOf(':') + 1).replace(/\r?\n[ \t]+/g, ' ').trim() : '';
}

/** Content-Type of a header list: { value (lower case), params }. */
function contentType(list) {
  const parsed = libmime.parseHeaderValue(value(list, 'content-type') || 'text/plain');
  const params = {};
  for (const [k, v] of Object.entries(parsed.params || {})) params[k.toLowerCase()] = v;
  return { value: String(parsed.value || '').toLowerCase(), params };
}

/** CRLF line ends everywhere (the canonical form that is signed). */
function canon(s) {
  return s.replace(/\r?\n/g, '\r\n');
}

/**
 * The parts of a multipart body, each exactly as it stands between its
 * boundary lines (the line break before the next boundary belongs to the
 * boundary, RFC 2046).
 */
function parts(body, boundary) {
  const out = [];
  const delim = `--${boundary}`;
  const lines = body.split(/(\r?\n)/); // keeps the line breaks
  let pos = 0;
  let start = -1;
  // Positions of boundary lines: [lineStart, lineEnd(after break)]
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    const brk = lines[i + 1] || '';
    const isDelim = line.startsWith(delim) && /^(--)?[ \t]*$/.test(line.slice(delim.length));
    if (isDelim) {
      if (start >= 0) {
        // Drop the line break that precedes the boundary.
        let end = pos;
        if (body.slice(end - 2, end) === '\r\n') end -= 2; else if (body[end - 1] === '\n') end -= 1;
        out.push(body.slice(start, Math.max(start, end)));
      }
      if (line.slice(delim.length).startsWith('--')) return out;
      start = pos + line.length + brk.length;
    }
    pos += line.length + brk.length;
  }
  return out;
}

/** Decoded body of an entity by its Content-Transfer-Encoding (as Buffer). */
function decodedBody(entity) {
  const { head, body } = split(entity);
  const cte = value(headers(head), 'content-transfer-encoding').toLowerCase();
  if (cte === 'base64') return Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  if (cte === 'quoted-printable') return decodeQp(body);
  return Buffer.from(body, 'latin1');
}

/** Decode quoted-printable text (RFC 2045) to bytes. */
function decodeQp(text) {
  const s = text.replace(/[ \t]+(\r?\n)/g, '$1').replace(/=\r?\n/g, '');
  const out = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { out.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; } else out.push(s.charCodeAt(i) & 0xff);
  }
  return Buffer.from(out);
}

/** A new random MIME boundary. */
function boundary() {
  return `----=_MailSpace_${crypto.randomBytes(12).toString('hex')}`;
}

/** Base64 in lines of 76 characters with CRLF. */
function base64Lines(buf) {
  return (Buffer.from(buf).toString('base64').match(/.{1,76}/g) || []).join('\r\n');
}

/* ------------------------------------------------------------------ */
/* Sending                                                             */
/* ------------------------------------------------------------------ */

/**
 * Split a finished message into the outer headers and the inner entity
 * (the message content with its own Content-* headers and the protected
 * headers).
 */
function separate(raw) {
  const { head, body } = split(raw);
  const list = headers(head);
  const contentHeaders = list.filter((h) => /^content-/i.test(h.name));
  const outer = list.filter((h) => !/^(content-|mime-version$)/i.test(h.name));
  // protected-headers="v1": the receiving program knows that the headers
  // inside are the real ones (RFC 9788 / Thunderbird, K-9, Delta Chat).
  const ct = contentHeaders.find((h) => h.name.toLowerCase() === 'content-type');
  const inner = contentHeaders.map((h) => (h === ct ? `${h.raw};\r\n protected-headers="v1"` : h.raw));
  if (!ct) inner.unshift('Content-Type: text/plain; charset=utf-8; protected-headers="v1"');
  for (const h of outer) if (PROTECTED.includes(h.name.toLowerCase())) inner.push(h.raw);
  return { outer, inner: `${inner.join('\r\n')}\r\n\r\n${body}` };
}

/** Assemble the final message from outer headers, Content-Type and body. */
function assemble(outer, typeLines, body, protectSubject) {
  const head = outer.map((h) => (protectSubject && h.name.toLowerCase() === 'subject' ? 'Subject: ...' : h.raw));
  return `${head.join('\r\n')}\r\nMIME-Version: 1.0\r\n${typeLines.join('\r\n')}\r\n\r\n${body}`;
}

/**
 * Sign and/or encrypt a finished message.
 * @param {Buffer|string} raw the message from Nodemailer (CRLF)
 * @param {object} o
 * @param {'pgp'|'smime'} o.method
 * @param {boolean} o.sign
 * @param {boolean} o.encrypt
 * @param {boolean} [o.protectSubject] hide the subject outside ("...")
 * @param {object} o.pgp   { secretKey, publicKeys[] } (publicKeys incl. the own one)
 * @param {object} o.smime { keyPem, certPem, chain[], certs[] } (certs incl. the own one)
 * @param {object} o.lib   { pgp, smime } the crypto modules
 * @returns {Promise<Buffer>}
 */
async function protect(raw, o) {
  const s = Buffer.isBuffer(raw) ? raw.toString('latin1') : String(raw);
  if (!o.sign && !o.encrypt) return Buffer.from(s, 'latin1');
  const { outer, inner } = separate(s);
  const entity = canon(inner);
  const b = boundary();
  if (o.method === 'pgp') {
    if (o.encrypt) {
      const armored = await o.lib.pgp.encrypt(Buffer.from(entity, 'latin1'), o.pgp.publicKeys, o.sign ? o.pgp.secretKey : '');
      const body = 'This is an OpenPGP/MIME encrypted message (RFC 4880 and 3156)\r\n'
        + `--${b}\r\nContent-Type: application/pgp-encrypted\r\nContent-Description: PGP/MIME version identification\r\n\r\nVersion: 1\r\n\r\n`
        + `--${b}\r\nContent-Type: application/octet-stream; name="encrypted.asc"\r\nContent-Description: OpenPGP encrypted message\r\n`
        + `Content-Disposition: inline; filename="encrypted.asc"\r\n\r\n${canon(armored)}\r\n--${b}--\r\n`;
      return Buffer.from(assemble(outer, [`Content-Type: multipart/encrypted;\r\n protocol="application/pgp-encrypted";\r\n boundary="${b}"`], body, o.protectSubject), 'latin1');
    }
    const { signature, micalg } = await o.lib.pgp.signDetached(Buffer.from(entity, 'latin1'), o.pgp.secretKey);
    const body = 'This is an OpenPGP/MIME signed message (RFC 4880 and 3156)\r\n'
      + `--${b}\r\n${entity}\r\n--${b}\r\nContent-Type: application/pgp-signature; name="OpenPGP_signature.asc"\r\n`
      + 'Content-Description: OpenPGP digital signature\r\nContent-Disposition: attachment; filename="OpenPGP_signature.asc"\r\n\r\n'
      + `${canon(signature)}\r\n--${b}--\r\n`;
    return Buffer.from(assemble(outer, [`Content-Type: multipart/signed; micalg=${micalg};\r\n protocol="application/pgp-signature";\r\n boundary="${b}"`], body), 'latin1');
  }
  // S/MIME: sign first (always when encrypting with a signature), then encrypt.
  let content = entity;
  let typeLines = null;
  if (o.sign) {
    const der = o.lib.smime.sign(Buffer.from(entity, 'latin1'), o.smime.keyPem, o.smime.certPem, o.smime.chain || []);
    // micalg names the hash of the own key (SHA-256, larger for P-384 / P-521 / Ed25519).
    const micalg = o.lib.smime.micalgFor ? o.lib.smime.micalgFor(o.smime.keyPem) : 'sha-256';
    typeLines = [`Content-Type: multipart/signed; protocol="application/pkcs7-signature";\r\n micalg=${micalg}; boundary="${b}"`];
    const body = 'This is a cryptographically signed message in MIME format.\r\n\r\n'
      + `--${b}\r\n${entity}\r\n--${b}\r\nContent-Type: application/pkcs7-signature; name="smime.p7s"\r\n`
      + 'Content-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="smime.p7s"\r\n'
      + `Content-Description: S/MIME Cryptographic Signature\r\n\r\n${base64Lines(der)}\r\n\r\n--${b}--\r\n`;
    if (!o.encrypt) return Buffer.from(assemble(outer, typeLines, body), 'latin1');
    content = `${typeLines.join('\r\n')}\r\n\r\n${body}`;
  }
  const der = o.lib.smime.encrypt(Buffer.from(content, 'latin1'), o.smime.certs);
  return Buffer.from(assemble(outer, [
    'Content-Type: application/pkcs7-mime; smime-type=enveloped-data;\r\n name="smime.p7m"',
    'Content-Transfer-Encoding: base64',
    'Content-Disposition: attachment; filename="smime.p7m"',
    'Content-Description: S/MIME Encrypted Message'
  ], `${base64Lines(der)}\r\n`, o.protectSubject), 'latin1');
}

/* ------------------------------------------------------------------ */
/* Reading                                                             */
/* ------------------------------------------------------------------ */

/**
 * Put an unwrapped inner entity back under the outer headers. Protected
 * headers inside replace the outer ones (RFC 9788), so the real subject
 * of a message sent with "..." outside is shown.
 */
function merge(outerList, innerEntity) {
  const { head, body } = split(innerEntity);
  const innerList = headers(head);
  const innerNames = new Set(innerList.map((h) => h.name.toLowerCase()));
  const isProtected = /protected-headers/i.test(value(innerList, 'content-type'));
  const keep = outerList.filter((h) => {
    const n = h.name.toLowerCase();
    if (/^(content-|mime-version$)/.test(n)) return false;
    // Only protected-headers messages (or "..." subjects) may change the outer headers.
    return !(innerNames.has(n) && PROTECTED.includes(n) && (isProtected || (n === 'subject' && /^(\.\.\.|…|\[\.\.\.\]|encrypted message)$/i.test(value(outerList, 'subject')))));
  });
  const fromInner = innerList.filter((h) => {
    const n = h.name.toLowerCase();
    if (/^content-/.test(n)) return true;
    return PROTECTED.includes(n) && !keep.some((k) => k.name.toLowerCase() === n);
  });
  return `${[...keep, ...fromInner].map((h) => h.raw).join('\r\n')}\r\nMIME-Version: 1.0\r\n\r\n${body}`;
}

/**
 * Decrypt and check a message.
 * @param {Buffer} raw
 * @param {object} ctx provided by mail.js:
 *   pgpDecrypt(armored) -> { data:Buffer, signatures }
 *   pgpVerify(bytes, armoredSignature) -> signature description
 *   pgpSignatures(signatures) -> signature description (for signatures inside)
 *   smimeDecrypt(der) -> Buffer
 *   smimeVerify(der, content|null) -> { description, content }
 * @returns {Promise<{raw:Buffer, security:{encrypted:null|'pgp'|'smime',
 *   signature:null|object, error:null|string, errorDetail?:string}}>}
 */
async function unwrap(raw, ctx) {
  let s = Buffer.isBuffer(raw) ? raw.toString('latin1') : String(raw);
  const security = { encrypted: null, signature: null, error: null };
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const { head, body } = split(s);
    const list = headers(head);
    const ct = contentType(list);
    const name = String(ct.params.name || '').toLowerCase();

    // OpenPGP/MIME encrypted
    if (ct.value === 'multipart/encrypted' && /pgp-encrypted/i.test(ct.params.protocol || '')) {
      const ps = parts(body, ct.params.boundary || '');
      const armored = ps[1] ? decodedBody(ps[1]).toString('latin1') : '';
      try {
        const res = await ctx.pgpDecrypt(armored);
        security.encrypted = 'pgp';
        if (res.signatures?.length) security.signature = await ctx.pgpSignatures(res.signatures);
        s = merge(list, res.data.toString('latin1'));
        continue;
      } catch (err) {
        security.error = err.code === 'PGP_NO_KEY' ? 'noKey' : 'decryptFailed';
        security.errorDetail = String(err.message || err);
        security.encrypted = 'pgp';
        break;
      }
    }

    // S/MIME encrypted or opaque signed
    const isPkcs7 = /^application\/(x-)?pkcs7-mime$/.test(ct.value)
      || (ct.value === 'application/octet-stream' && /\.p7m$/.test(name));
    if (isPkcs7) {
      const der = decodedBody(s);
      const smimeType = String(ct.params['smime-type'] || '').toLowerCase();
      if (smimeType === 'signed-data' || (!smimeType && isSignedData(der))) {
        const res = await ctx.smimeVerify(der, null);
        security.signature = res.description;
        if (!res.content) break;
        s = merge(list, res.content.toString('latin1'));
        continue;
      }
      try {
        const data = await ctx.smimeDecrypt(der);
        security.encrypted = 'smime';
        s = merge(list, data.toString('latin1'));
        continue;
      } catch (err) {
        security.error = err.code === 'SMIME_NO_KEY' ? 'noKey' : err.code === 'SMIME_UNSUPPORTED' ? 'unsupported' : 'decryptFailed';
        security.errorDetail = String(err.message || err);
        security.encrypted = 'smime';
        break;
      }
    }

    // Detached signature (OpenPGP or S/MIME)
    if (ct.value === 'multipart/signed') {
      const ps = parts(body, ct.params.boundary || '');
      if (ps.length < 2) break;
      const signed = Buffer.from(canon(ps[0]), 'latin1');
      const sigList = headers(split(ps[1]).head);
      const sigType = contentType(sigList).value;
      const protocol = String(ct.params.protocol || sigType).toLowerCase();
      // Only the outermost signature is reported (an inner one wins only
      // when there was none outside, e.g. inside an encrypted message).
      if (/pgp-signature/.test(protocol)) {
        const d = await ctx.pgpVerify(signed, decodedBody(ps[1]).toString('latin1'));
        if (!security.signature) security.signature = d;
      } else if (/pkcs7-signature/.test(protocol)) {
        const res = await ctx.smimeVerify(decodedBody(ps[1]), signed);
        if (!security.signature) security.signature = res.description;
      }
      s = merge(list, ps[0]);
      continue;
    }
    break;
  }
  return { raw: Buffer.from(s, 'latin1'), security };
}

/** Is a DER structure CMS SignedData (and not EnvelopedData)? */
function isSignedData(der) {
  // ContentInfo SEQUENCE { OID 1.2.840.113549.1.7.2 ... }: look at the first bytes.
  const oid = Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02]);
  return der.subarray(0, 32).includes(oid);
}

/**
 * Is the message protected at all (worth calling unwrap)? Cheap test on the
 * top-level Content-Type.
 */
function looksProtected(raw) {
  const s = (Buffer.isBuffer(raw) ? raw.subarray(0, 64 * 1024).toString('latin1') : String(raw).slice(0, 64 * 1024));
  const ct = contentType(headers(split(s).head));
  return ct.value === 'multipart/encrypted' || ct.value === 'multipart/signed'
    || /^application\/(x-)?pkcs7-mime$/.test(ct.value)
    || (ct.value === 'application/octet-stream' && /\.p7m$/i.test(String(ct.params.name || '')));
}

module.exports = { protect, unwrap, looksProtected, parts, split, headers, value, contentType, canon, merge };
