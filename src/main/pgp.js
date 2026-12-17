'use strict';
/**
 * OpenPGP for MailSpace (point 19), built on OpenPGP.js (LGPL-3.0, the
 * library used by Proton Mail; used unchanged as a separate module).
 *
 *  - keys: create (Curve25519, the default of GnuPG and Thunderbird),
 *    read, import secret keys (asking for their passphrase once: MailSpace
 *    keeps them protected by the operating system's key store instead),
 *    export a backup protected with a passphrase of the user's choice
 *  - sign / verify detached signatures (PGP/MIME, RFC 3156)
 *  - encrypt (optionally signed in the same step) / decrypt
 *  - inline PGP ("-----BEGIN PGP MESSAGE-----" in the text) is read only
 *  - Autocrypt (https://autocrypt.org/level1.html): the header that carries
 *    the own public key in every message, and reading it from others
 *  - Web Key Directory (WKD, draft-koch-openpgp-webkey-service): the key of
 *    an address is fetched over HTTPS from the address's own domain;
 *    optionally keys.openpgp.org (off by default: it learns the address)
 *
 * Everything works on bytes and armored text; the MIME structure is
 * handled by mimecrypt.js, the storage by keystore.js.
 */
const crypto = require('node:crypto');

let lib = null;
/** OpenPGP.js, loaded when first needed (it is large). */
function openpgp() {
  if (!lib) lib = require('openpgp');
  return lib;
}

/** Error with a code that the window translates (i18n ERROR_TEXTS). */
function fail(message, code) {
  return Object.assign(new Error(message), { code });
}

/* ------------------------------------------------------------------ */
/* Parsed keys                                                         */
/* ------------------------------------------------------------------ */

/** Parsed keys by their armored text (parsing costs a few milliseconds). */
const parsed = new Map();
const MAX_PARSED = 2000;

/**
 * Read one key (public or secret) from armored text or bytes.
 * @param {string|Uint8Array} key
 */
async function readKey(key) {
  const o = openpgp();
  if (typeof key === 'string') {
    const hit = parsed.get(key);
    if (hit) return hit;
    const k = await o.readKey({ armoredKey: key });
    if (parsed.size > MAX_PARSED) parsed.clear();
    parsed.set(key, k);
    return k;
  }
  return o.readKey({ binaryKey: key });
}

/** Read every key in a file or text (several keys may follow each other). */
async function readKeys(input) {
  const o = openpgp();
  const text = Buffer.isBuffer(input) ? input.toString('latin1') : String(input || '');
  if (/-----BEGIN PGP (PUBLIC|PRIVATE) KEY BLOCK-----/.test(text)) {
    // A file can hold several armored blocks one after the other.
    const blocks = text.match(/-----BEGIN PGP (PUBLIC|PRIVATE) KEY BLOCK-----[\s\S]*?-----END PGP \1 KEY BLOCK-----/g) || [];
    const out = [];
    for (const b of blocks) out.push(...await o.readKeys({ armoredKeys: b }));
    return out;
  }
  return o.readKeys({ binaryKeys: Buffer.isBuffer(input) ? new Uint8Array(input) : input });
}

/** Forget parsed keys (after the key store changed). */
function clearParsed() { parsed.clear(); }

/** E-mail addresses of a key's user IDs (lower case). */
function emailsOf(key) {
  return [...new Set(key.getUserIDs().map((u) => (/<([^<>@\s]+@[^<>\s]+)>/.exec(u)?.[1] || (/^[^\s@<>]+@[^\s@<>]+$/.test(u) ? u : '')).toLowerCase()).filter(Boolean))];
}

/** Readable algorithm of a key ("Ed25519", "RSA 4096", "ECDSA (P-256)"). */
function algorithmName(info) {
  if (/25519|ed448|x448/i.test(`${info.algorithm} ${info.curve || ''}`)) return /448/.test(info.curve || info.algorithm) ? 'Ed448' : 'Ed25519';
  if (/^rsa/i.test(info.algorithm)) return `RSA${info.bits ? ` ${info.bits}` : ''}`;
  return info.curve ? `${info.algorithm.toUpperCase()} (${info.curve})` : info.algorithm;
}

/**
 * Description of a key for storage and display.
 * @returns {Promise<{fingerprint, keyId, emails, label, algorithm, created, expires, revoked, expired, canEncrypt, isPrivate}>}
 */
async function describe(key) {
  const info = key.getAlgorithmInfo();
  let expires = null;
  try {
    const t = await key.getExpirationTime();
    if (t instanceof Date) expires = t.toISOString();
  } catch { /* no valid self-signature: treated as unusable below */ }
  let revoked = false;
  try { revoked = await key.isRevoked(); } catch { /* unknown */ }
  let canEncrypt = true;
  try { await key.getEncryptionKey(); } catch { canEncrypt = false; }
  return {
    fingerprint: key.getFingerprint().toLowerCase(),
    keyId: key.getKeyID().toHex().toLowerCase(),
    emails: emailsOf(key),
    label: key.getUserIDs()[0] || '',
    algorithm: algorithmName(info),
    created: key.getCreationTime().toISOString(),
    expires,
    expired: !!expires && Date.parse(expires) < Date.now(),
    revoked,
    canEncrypt,
    isPrivate: key.isPrivate()
  };
}

/* ------------------------------------------------------------------ */
/* Own keys                                                            */
/* ------------------------------------------------------------------ */

/**
 * Create a new key pair (Curve25519, version 4 like GnuPG 2.2/2.4 and
 * Thunderbird) for a name and the addresses of an account. Without a
 * passphrase: MailSpace stores the secret key encrypted by the operating
 * system (like the account password). Valid for 3 years (can be extended
 * later by creating a new key).
 * @returns {Promise<{publicKey:string, secretKey:string, info:object}>}
 */
async function generate(name, emails) {
  const o = openpgp();
  const list = [...new Set((emails || []).map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
  if (!list.length) throw fail('No e-mail address for the key.', 'PGP_NO_EMAIL');
  const { privateKey, publicKey } = await o.generateKey({
    type: 'ecc', curve: 'curve25519Legacy',
    userIDs: list.map((email) => ({ name: String(name || '').slice(0, 200), email })),
    keyExpirationTime: 3 * 365 * 24 * 3600,
    format: 'armored'
  });
  return { publicKey, secretKey: privateKey, info: await describe(await readKey(publicKey)) };
}

/**
 * Prepare a secret key for storage: decrypt it with its passphrase (if it
 * has one). Throws PGP_PASSPHRASE when the passphrase is wrong or missing.
 * @param {object} key parsed secret key
 * @param {string} [passphrase]
 * @returns {Promise<{publicKey:string, secretKey:string, info:object}>}
 */
async function unlockSecret(key, passphrase) {
  const o = openpgp();
  if (!key.isPrivate()) throw fail('This is no secret key.', 'PGP_NOT_SECRET');
  let open = key;
  if (!key.isDecrypted()) {
    if (!passphrase) throw fail('The secret key is protected with a passphrase.', 'PGP_PASSPHRASE');
    try { open = await o.decryptKey({ privateKey: key, passphrase }); } catch { throw fail('Wrong passphrase.', 'PGP_PASSPHRASE'); }
  }
  return { publicKey: open.toPublic().armor(), secretKey: open.armor(), info: await describe(open) };
}

/**
 * The secret key protected with a passphrase, as armored text for a backup
 * (it can be imported into GnuPG, Thunderbird, Proton ...).
 */
async function backup(secretArmored, passphrase) {
  const o = openpgp();
  if (!passphrase || String(passphrase).length < 8) throw fail('The passphrase is too short.', 'PGP_PASSPHRASE_SHORT');
  const key = await o.readPrivateKey({ armoredKey: secretArmored });
  return (await o.encryptKey({ privateKey: key, passphrase })).armor();
}

/* ------------------------------------------------------------------ */
/* Signing, encrypting, decrypting, verifying                          */
/* ------------------------------------------------------------------ */

/** Name of a signature's hash for the micalg parameter ("pgp-sha256"). */
async function micalgOf(armoredSignature) {
  const o = openpgp();
  try {
    const sig = await o.readSignature({ armoredSignature });
    const n = sig.packets[0]?.hashAlgorithm;
    return `pgp-${o.enums.read(o.enums.hash, n)}`.toLowerCase();
  } catch { return 'pgp-sha256'; }
}

/**
 * Detached signature of bytes (the canonical MIME part).
 * @returns {Promise<{signature:string, micalg:string}>}
 */
async function signDetached(bytes, secretArmored) {
  const o = openpgp();
  const signingKey = await o.readPrivateKey({ armoredKey: secretArmored });
  const message = await o.createMessage({ binary: new Uint8Array(bytes) });
  const signature = await o.sign({ message, signingKeys: signingKey, detached: true, format: 'armored' });
  return { signature, micalg: await micalgOf(signature) };
}

/**
 * Encrypt bytes for public keys (the sender's own key belongs in the list,
 * so the copy in "Sent" stays readable). With `secretArmored` the message
 * is also signed (one OpenPGP message, as Thunderbird does).
 */
async function encrypt(bytes, publicKeys, secretArmored = '') {
  const o = openpgp();
  const encryptionKeys = await Promise.all(publicKeys.map((k) => readKey(k)));
  const message = await o.createMessage({ binary: new Uint8Array(bytes) });
  const opts = { message, encryptionKeys, format: 'armored' };
  if (secretArmored) opts.signingKeys = await o.readPrivateKey({ armoredKey: secretArmored });
  return o.encrypt(opts);
}

/**
 * Results of signatures: [{ keyId, valid, fingerprint, key }].
 * `key` is the verifying public key (when known), `valid` false for a wrong
 * signature, null when the key is unknown.
 */
async function signatureResults(signatures, verificationKeys) {
  const out = [];
  for (const s of signatures || []) {
    const keyId = s.keyID.toHex().toLowerCase();
    const key = verificationKeys.find((k) => k.getKeys(s.keyID).length);
    let valid = null;
    let error = '';
    try {
      await s.verified;
      valid = true;
    } catch (err) {
      error = String(err.message || err);
      // Unknown key: not "wrong", only "cannot check".
      valid = key ? false : null;
    }
    out.push({ keyId, valid, error, fingerprint: key ? key.getFingerprint().toLowerCase() : '', key });
  }
  return out;
}

/**
 * Decrypt an armored (or binary) OpenPGP message.
 * @param {string|Uint8Array} input
 * @param {string[]} secretKeys armored secret keys to try
 * @param {string[]} publicKeys keys to check a signature inside with
 * @returns {Promise<{data:Buffer, signatures:Array}>}
 *   Throws PGP_NO_KEY when none of the keys fits, PGP_DECRYPT otherwise.
 */
async function decrypt(input, secretKeys, publicKeys = []) {
  const o = openpgp();
  if (!secretKeys.length) throw fail('No own secret key.', 'PGP_NO_KEY');
  const message = typeof input === 'string'
    ? await o.readMessage({ armoredMessage: input })
    : await o.readMessage({ binaryMessage: input });
  // Only the keys the message is encrypted for are tried.
  const wanted = message.getEncryptionKeyIDs().map((id) => id.toHex());
  const decryptionKeys = [];
  for (const armored of secretKeys) {
    try {
      const k = await o.readPrivateKey({ armoredKey: armored });
      if (k.getKeys().some((sub) => wanted.includes(sub.getKeyID().toHex()) || wanted.includes('0000000000000000'))) decryptionKeys.push(k);
    } catch { /* a damaged own key is skipped */ }
  }
  if (!decryptionKeys.length) throw fail('The message is not encrypted for any own key.', 'PGP_NO_KEY');
  const verificationKeys = await readMany(publicKeys);
  let res;
  try {
    res = await o.decrypt({ message, decryptionKeys, verificationKeys, format: 'binary' });
  } catch (err) {
    throw fail(`OpenPGP: ${err.message || err}`, 'PGP_DECRYPT');
  }
  return { data: Buffer.from(res.data), signatures: await signatureResults(res.signatures, verificationKeys) };
}

/** Parse a list of armored public keys, skipping broken ones. */
async function readMany(list) {
  const out = [];
  for (const a of list || []) {
    try { out.push(await readKey(a)); } catch { /* skipped */ }
  }
  return out;
}

/**
 * Check a detached signature (PGP/MIME).
 * @param {Buffer} bytes the signed data (canonical, CRLF line ends)
 * @param {string} armoredSignature
 * @param {string[]} publicKeys
 * @returns {Promise<Array>} as signatureResults
 */
async function verifyDetached(bytes, armoredSignature, publicKeys) {
  const o = openpgp();
  const signature = await o.readSignature({ armoredSignature });
  const verificationKeys = await readMany(publicKeys);
  const message = await o.createMessage({ binary: new Uint8Array(bytes) });
  const res = await o.verify({ message, signature, verificationKeys });
  return signatureResults(res.signatures, verificationKeys);
}

/**
 * Key IDs a detached signature was made with (to look up the key before
 * checking it).
 */
async function signatureKeyIds(armoredSignature) {
  const o = openpgp();
  const sig = await o.readSignature({ armoredSignature });
  return sig.getSigningKeyIDs().map((id) => id.toHex().toLowerCase());
}

/**
 * Inline PGP in a text body (old style, still sent by some programs and
 * web mailers): decrypt "BEGIN PGP MESSAGE" blocks and check "BEGIN PGP
 * SIGNED MESSAGE" texts.
 * @returns {Promise<{text:string, encrypted:boolean, signatures:Array}|null>} null = no inline PGP
 */
async function inline(text, secretKeys, publicKeys) {
  const o = openpgp();
  const s = String(text || '');
  const enc = /-----BEGIN PGP MESSAGE-----[\s\S]*?-----END PGP MESSAGE-----/.exec(s);
  if (enc) {
    const res = await decrypt(enc[0], secretKeys, publicKeys);
    let inner = res.data.toString('utf8');
    let signatures = res.signatures;
    // Some programs sign the text first and encrypt the signed text.
    if (/^-----BEGIN PGP SIGNED MESSAGE-----/m.test(inner)) {
      const signed = await inline(inner, secretKeys, publicKeys);
      if (signed) { inner = signed.text; signatures = signed.signatures; }
    }
    return { text: s.slice(0, enc.index) + inner + s.slice(enc.index + enc[0].length), encrypted: true, signatures };
  }
  const sig = /-----BEGIN PGP SIGNED MESSAGE-----[\s\S]*?-----END PGP SIGNATURE-----/.exec(s);
  if (!sig) return null;
  const message = await o.readCleartextMessage({ cleartextMessage: sig[0] });
  const verificationKeys = await readMany(publicKeys);
  const res = await o.verify({ message, verificationKeys });
  return {
    text: s.slice(0, sig.index) + message.getText() + s.slice(sig.index + sig[0].length),
    encrypted: false,
    signatures: await signatureResults(res.signatures, verificationKeys)
  };
}

/* ------------------------------------------------------------------ */
/* Autocrypt                                                           */
/* ------------------------------------------------------------------ */

/** Largest key sent in an Autocrypt header (larger keys are left out). */
const MAX_AUTOCRYPT_KEY = 16 * 1024;

/**
 * The value of the Autocrypt header for the own address: only the primary
 * key, the user ID of that address and the encryption subkey (the
 * "minimal" key the specification asks for).
 * @returns {Promise<string>} folded header value, '' when not possible
 */
async function autocryptHeader(addr, publicArmored, preferEncrypt = true) {
  const o = openpgp();
  try {
    const key = await readKey(publicArmored);
    const email = String(addr).toLowerCase();
    const minimal = await minimalKey(key, email);
    const bytes = minimal.write();
    if (bytes.length > MAX_AUTOCRYPT_KEY) return '';
    const data = Buffer.from(bytes).toString('base64');
    const lines = data.match(/.{1,72}/g) || [];
    // Folded for the header: each line starts with a space.
    return `addr=${email}; ${preferEncrypt ? 'prefer-encrypt=mutual; ' : ''}keydata=\r\n ${lines.join('\r\n ')}`;
  } catch {
    return '';
  } finally {
    void o;
  }
}

/** Public key reduced to the primary key, one user ID and one encryption subkey. */
async function minimalKey(key, email) {
  const o = openpgp();
  const pub = key.isPrivate() ? key.toPublic() : key;
  const user = pub.users.find((u) => u.userID && String(u.userID.email || '').toLowerCase() === email) || pub.users[0];
  let sub = null;
  try {
    const enc = await pub.getEncryptionKey();
    sub = pub.subkeys.find((s) => s.getKeyID().equals(enc.getKeyID())) || null;
  } catch { /* no subkey: the primary key encrypts */ }
  const packets = new o.PacketList();
  packets.push(pub.keyPacket);
  if (user) {
    packets.push(user.userID || user.userAttribute);
    for (const s of user.selfCertifications) packets.push(s);
  }
  if (sub) {
    packets.push(sub.keyPacket);
    for (const s of sub.bindingSignatures) packets.push(s);
  }
  return new o.PublicKey(packets);
}

/**
 * Parse an Autocrypt header value.
 * @returns {{addr:string, preferEncrypt:string, keydata:Buffer}|null}
 */
function parseAutocrypt(value) {
  const attrs = {};
  for (const part of String(value || '').replace(/\r?\n[ \t]+/g, ' ').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    attrs[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  // Unknown critical attributes (not starting with "_") make the header invalid.
  for (const k of Object.keys(attrs)) {
    if (!['addr', 'prefer-encrypt', 'keydata', 'type'].includes(k) && !k.startsWith('_')) return null;
  }
  if (attrs.type && attrs.type !== '1') return null;
  if (!attrs.addr || !attrs.keydata) return null;
  const keydata = Buffer.from(attrs.keydata.replace(/\s+/g, ''), 'base64');
  if (!keydata.length) return null;
  return { addr: attrs.addr.toLowerCase(), preferEncrypt: attrs['prefer-encrypt'] === 'mutual' ? 'mutual' : 'nopreference', keydata };
}

/* ------------------------------------------------------------------ */
/* Finding keys of others: WKD and keys.openpgp.org                    */
/* ------------------------------------------------------------------ */

/** z-base-32 (used for the WKD file names). */
function zbase32(buf) {
  const alphabet = 'ybndrfg8ejkmcpqxot1uwisza345h769';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

/** The two WKD addresses of an e-mail address (advanced, then direct method). */
function wkdUrls(email) {
  const [local, domain] = String(email).split('@');
  if (!local || !domain) return [];
  const d = domain.toLowerCase();
  const hash = zbase32(crypto.createHash('sha1').update(local.toLowerCase()).digest());
  const l = encodeURIComponent(local);
  return [
    `https://openpgpkey.${d}/.well-known/openpgpkey/${d}/hu/${hash}?l=${l}`,
    `https://${d}/.well-known/openpgpkey/hu/${hash}?l=${l}`
  ];
}

/** Results of recent look-ups by address (also "nothing found"), 6 hours. */
const lookups = new Map();
const LOOKUP_TTL = 6 * 3600 * 1000;

/**
 * Fetch with a time limit; only https and only small answers.
 * @returns {Promise<Buffer|null>}
 */
async function fetchKey(url, accept = 'application/octet-stream') {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow', headers: { Accept: accept } });
    if (!res.ok || !/^https:/i.test(res.url || url)) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length && buf.length < 512 * 1024 ? buf : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Look up the key of an address.
 *  - WKD at the address's own domain (the provider already knows that
 *    someone writes to its customer)
 *  - keys.openpgp.org when `keyserver` is on (the server learns the address)
 * Only a key whose user ID has exactly this address is taken.
 * @returns {Promise<{publicKey:string, info:object, source:'wkd'|'keyserver'}|null>}
 */
async function lookup(email, { wkd = true, keyserver = false } = {}) {
  const e = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || (!wkd && !keyserver)) return null;
  const cacheKey = `${e}|${wkd}|${keyserver}`;
  const hit = lookups.get(cacheKey);
  if (hit && Date.now() - hit.at < LOOKUP_TTL) return hit.result;
  const tries = [];
  if (wkd) for (const url of wkdUrls(e)) tries.push({ url, source: 'wkd' });
  if (keyserver) tries.push({ url: `https://keys.openpgp.org/vks/v1/by-email/${encodeURIComponent(e)}`, source: 'keyserver', accept: 'application/pgp-keys' });
  let result = null;
  for (const t of tries) {
    const buf = await fetchKey(t.url, t.accept);
    if (!buf) continue;
    try {
      for (const key of await readKeys(buf)) {
        const info = await describe(key);
        if (!info.emails.includes(e) || info.revoked || info.expired || !info.canEncrypt) continue;
        result = { publicKey: (key.isPrivate() ? key.toPublic() : key).armor(), info, source: t.source };
        break;
      }
    } catch { /* not a key */ }
    if (result) break;
  }
  lookups.set(cacheKey, { at: Date.now(), result });
  return result;
}

/** Fingerprint in groups of four for display ("ABCD 1234 …"). */
function formatFingerprint(fp) {
  return String(fp || '').toUpperCase().replace(/(.{4})/g, '$1 ').trim();
}

module.exports = {
  readKey, readKeys, describe, emailsOf, clearParsed,
  generate, unlockSecret, backup,
  signDetached, encrypt, decrypt, verifyDetached, signatureKeyIds, inline,
  autocryptHeader, parseAutocrypt, minimalKey,
  zbase32, wkdUrls, lookup, formatFingerprint
};
