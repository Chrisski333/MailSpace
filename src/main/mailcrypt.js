'use strict';
/**
 * Encryption and signatures of messages (point 19): the link between the
 * key store (keystore.js), OpenPGP (pgp.js), S/MIME (smime.js), the MIME
 * layers (mimecrypt.js) and the mail functions (mail.js).
 *
 * Reading:  unwrap() decrypts / checks a message, learns keys from it
 *           (Autocrypt headers, certificates of signed S/MIME messages)
 *           and describes the result for the reading pane.
 * Writing:  plan() tells the message window what is possible for its
 *           recipients (looking up missing OpenPGP keys in the Web Key
 *           Directory); protect() signs / encrypts the finished message.
 * Keys:     the functions behind the "Encryption" dialog.
 *
 * Decrypted content only lives in memory: the cache and the system search
 * keep the encrypted message as it came from the server.
 */
const fs = require('node:fs');
const store = require('./store');
const keystore = require('./keystore');
const pgp = require('./pgp');
const smime = require('./smime');
const certcheck = require('./certcheck');
const mimecrypt = require('./mimecrypt');

// Parsed keys are dropped when keys are added or removed.
keystore.onChange(() => pgp.clearParsed());

/** Error with a code the window translates. */
function fail(message, code, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

/* ------------------------------------------------------------------ */
/* Keys at hand                                                        */
/* ------------------------------------------------------------------ */

/** Armored secret keys of all own OpenPGP keys (any account may be addressed). */
function ownPgpSecrets() {
  return keystore.ownKeys(null, 'pgp').map((k) => keystore.ownSecret(k.id)).filter(Boolean);
}

/** Own S/MIME keys: [{ keyPem, certPem }]. */
function ownSmimeKeys() {
  return keystore.ownKeys(null, 'smime').map((k) => ({ keyPem: keystore.ownSecret(k.id), certPem: k.publicKey })).filter((k) => k.keyPem);
}

/** Public OpenPGP keys known (others and own), for checking signatures. */
function knownPgpKeys() {
  return [
    ...keystore.listPeers().filter((p) => p.pgp).map((p) => p.pgp.publicKey),
    ...keystore.ownKeys(null, 'pgp').map((k) => k.publicKey)
  ];
}

/** Who owns a fingerprint: { emails, verified, own } or null. */
function ownerOf(fingerprint) {
  const fp = String(fingerprint || '').toLowerCase();
  if (!fp) return null;
  const own = keystore.ownKeys().find((k) => k.fingerprint === fp);
  if (own) return { emails: own.emails, verified: true, own: true, label: own.label };
  const emails = [];
  let verified = false;
  let label = '';
  for (const p of keystore.listPeers()) {
    for (const type of ['pgp', 'smime']) {
      if (p[type]?.fingerprint === fp) { emails.push(p.email); verified = verified || !!p[type].verified; label = label || p[type].label; }
    }
  }
  return emails.length ? { emails, verified, own: false, label } : null;
}

/* ------------------------------------------------------------------ */
/* Reading                                                             */
/* ------------------------------------------------------------------ */

/**
 * Description of OpenPGP signature results for the reading pane.
 * @returns {{type:'pgp', status:'good'|'bad'|'unknown', fingerprint, keyId, emails, verified, fromMatch, label}}
 */
function describePgp(results, from) {
  // A good signature wins over others (e.g. one of two signers unknown).
  const r = results.find((x) => x.valid === true) || results.find((x) => x.valid === false) || results[0];
  if (!r) return null;
  const owner = ownerOf(r.fingerprint);
  let emails = owner?.emails || [];
  if (!emails.length && r.key) emails = pgp.emailsOf(r.key);
  const f = String(from || '').toLowerCase();
  return {
    type: 'pgp',
    status: r.valid === true ? 'good' : r.valid === false ? 'bad' : 'unknown',
    fingerprint: r.fingerprint || '',
    keyId: r.keyId,
    emails,
    label: owner?.label || (r.key ? r.key.getUserIDs()[0] || '' : ''),
    verified: !!owner?.verified,
    own: !!owner?.own,
    fromMatch: !!f && emails.includes(f)
  };
}

/**
 * Description of an S/MIME signature, and the signer's certificate is kept
 * (it is how S/MIME users exchange their keys).
 */
/**
 * Check an S/MIME signature completely: the signature itself (smime.js),
 * then the signer's certificate (certcheck.js): chain up to a root of the
 * operating system or one the user trusts, downloading missing
 * intermediates, and revocation (OCSP / revocation list) when the
 * "check certificates online" setting is on.
 * @returns {Promise<object>} smime.verify's result, with revocation fields
 */
async function checkSmimeSignature(der, content) {
  const extraRoots = keystore.authorities().map((a) => a.pem);
  const res = smime.verify(der, content, { extraRoots });
  res.revocation = 'off';
  if (res.status !== 'good' || !res.certPem || res.reason === 'expired') return res;
  const online = store.getSettings().certOnlineCheck !== false;
  try {
    const chk = await certcheck.check(res.certPem, res.pool || [], { extraRoots, online, revocation: online });
    res.trusted = chk.trusted;
    res.reason = chk.reason;
    res.revocation = chk.revocation;
    res.revokedAt = chk.revokedAt || null;
    res.revokedReason = chk.revokedReason || '';
    // A revoked certificate makes the signature worthless: whoever had the
    // key may have signed it.
    if (chk.reason === 'revoked') res.status = 'bad';
  } catch {
    // The offline result of smime.verify stays.
  }
  return res;
}

function describeSmime(res, from, date) {
  const f = String(from || '').toLowerCase();
  const signer = res.signer;
  const emails = signer?.emails || [];
  if (res.status === 'good' && signer && res.certPem) {
    for (const email of emails) {
      // Only certificates that can be used for encryption are worth keeping;
      // others (EC) still show as signer.
      keystore.setPeer(email, 'smime', {
        publicKey: res.certPem, fingerprint: signer.fingerprint, source: 'message',
        label: signer.label, issuer: signer.issuer, expires: signer.expires, seen: date || new Date().toISOString()
      });
    }
  }
  const owner = signer ? ownerOf(signer.fingerprint) : null;
  return {
    type: 'smime',
    status: res.status === 'good' ? 'good' : res.status === 'bad' ? 'bad' : 'unknown',
    reason: res.reason || '',
    fingerprint: signer?.fingerprint || '',
    emails,
    label: signer?.label || '',
    issuer: signer?.issuer || '',
    // Trusted: the chain leads to a known root, or the user verified it.
    verified: !!res.trusted || !!owner?.verified,
    trusted: !!res.trusted,
    own: !!owner?.own,
    fromMatch: !!f && emails.includes(f),
    signedAt: res.signedAt,
    // 'good' | 'revoked' | 'unknown' | 'off' (not checked)
    revocation: res.revocation || 'off',
    revokedAt: res.revokedAt || null
  };
}

/**
 * Decrypt / check a message.
 * @param {Buffer} raw
 * @param {{from?:string, date?:string}} info sender address (for "signed by
 *        the sender?") and date (for keys learned from the message)
 * @returns {Promise<{raw:Buffer, security:object|null}>} security null = not protected
 */
async function unwrap(raw, info = {}) {
  if (!mimecrypt.looksProtected(raw)) return { raw, security: null };
  const from = String(info.from || '').toLowerCase();
  const ctx = {
    pgpDecrypt: (armored) => pgp.decrypt(armored, ownPgpSecrets(), knownPgpKeys()),
    pgpSignatures: (results) => describePgp(results, from),
    pgpVerify: async (bytes, armoredSignature) => {
      try {
        return describePgp(await pgp.verifyDetached(bytes, armoredSignature, knownPgpKeys()), from)
          || { type: 'pgp', status: 'unknown', emails: [], fromMatch: false };
      } catch (err) {
        return { type: 'pgp', status: 'unknown', emails: [], fromMatch: false, reason: String(err.message || err) };
      }
    },
    smimeDecrypt: async (der) => smime.decrypt(der, ownSmimeKeys()),
    smimeVerify: async (der, content) => {
      const res = await checkSmimeSignature(der, content);
      return { description: describeSmime(res, from, info.date), content: res.content };
    }
  };
  return mimecrypt.unwrap(raw, ctx);
}

/**
 * Inline OpenPGP in a text body ("-----BEGIN PGP MESSAGE-----").
 * @returns {Promise<{text:string, security:object}|null>}
 */
async function unwrapInline(text, from) {
  if (!/-----BEGIN PGP (SIGNED )?MESSAGE-----/.test(String(text || ''))) return null;
  try {
    const res = await pgp.inline(text, ownPgpSecrets(), knownPgpKeys());
    if (!res) return null;
    return {
      text: res.text,
      security: { encrypted: res.encrypted ? 'pgp' : null, inline: true, error: null, signature: res.signatures.length ? describePgp(res.signatures, from) : null }
    };
  } catch (err) {
    return { text, security: { encrypted: 'pgp', inline: true, error: err.code === 'PGP_NO_KEY' ? 'noKey' : 'decryptFailed', errorDetail: String(err.message || err), signature: null } };
  }
}

/**
 * Learn the OpenPGP key of an Autocrypt header (only for the sender's own
 * address, never from a message of the own accounts).
 * @param {string} header value of the Autocrypt header
 * @param {string} from sender address
 * @param {string} date ISO date of the message
 */
async function learnAutocrypt(header, from, date) {
  if (!store.getSettings().autocrypt || !header) return false;
  const a = pgp.parseAutocrypt(header);
  const f = String(from || '').toLowerCase();
  if (!a || a.addr !== f) return false;
  if (keystore.ownKeys().some((k) => k.emails.includes(f))) return false;
  try {
    const [key] = await pgp.readKeys(a.keydata);
    if (!key || key.isPrivate()) return false;
    const info = await pgp.describe(key);
    if (info.revoked || !info.canEncrypt) return false;
    return keystore.setPeer(f, 'pgp', {
      publicKey: key.armor(), fingerprint: info.fingerprint, source: 'autocrypt', preferEncrypt: a.preferEncrypt,
      label: info.label, expires: info.expires, seen: date
    });
  } catch { return false; }
}

/**
 * Public keys in the attachments of a message (application/pgp-keys or
 * .asc files with a key): [{ index, fingerprint, emails, label, known }].
 */
async function keysInAttachments(attachments) {
  const out = [];
  for (const [index, a] of (attachments || []).entries()) {
    const type = String(a.contentType || '').toLowerCase();
    const name = String(a.filename || '').toLowerCase();
    if (!(type === 'application/pgp-keys' || (/\.(asc|gpg|pgp|key)$/.test(name) && a.size < 256 * 1024))) continue;
    const text = Buffer.from(a.content || '').toString('latin1');
    if (type !== 'application/pgp-keys' && !text.includes('-----BEGIN PGP PUBLIC KEY BLOCK-----')) continue;
    try {
      for (const key of await pgp.readKeys(a.content)) {
        if (key.isPrivate()) continue;
        const info = await pgp.describe(key);
        const known = info.emails.some((e) => keystore.peer(e).pgp?.fingerprint === info.fingerprint);
        out.push({ index, fingerprint: info.fingerprint, emails: info.emails, label: info.label, known });
      }
    } catch { /* no key */ }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Writing                                                             */
/* ------------------------------------------------------------------ */

/** Is a stored key of another person usable now (not expired)? */
const usable = (k) => !!k && !!k.publicKey && (!k.expires || Date.parse(k.expires) > Date.now());

/**
 * What the message window can do for its recipients.
 * @param {string} accountId
 * @param {string[]} recipients e-mail addresses
 * @param {{lookup?:boolean}} [opts] look up missing OpenPGP keys (WKD / keys.openpgp.org)
 * @returns {Promise<object>} { own:{pgp,smime}, prefs, recipients:[{email,pgp,smime,verified}],
 *   pgp:{canEncrypt, missing}, smime:{canEncrypt, missing}, encryptMethod, signMethod }
 */
async function plan(accountId, recipients, opts = {}) {
  const settings = store.getSettings();
  const prefs = keystore.accountPrefs(accountId);
  const own = { pgp: !!keystore.activeOwn(accountId, 'pgp'), smime: !!keystore.activeOwn(accountId, 'smime') };
  // S/MIME needs certificates that can receive (RSA or EC; Ed25519 only
  // signs) - the own one too, for the copy in "Sent".
  const ownSmime = keystore.activeOwn(accountId, 'smime');
  const ownSmimeEncrypt = !!ownSmime && smime.canEncryptTo(ownSmime.publicKey);
  const smimeOk = (k) => usable(k) && smime.canEncryptTo(k.publicKey);
  const list = [...new Set((recipients || []).map(keystore.normEmail).filter(Boolean))].slice(0, 200);
  if (opts.lookup && own.pgp && (settings.wkdLookup || settings.keyserverLookup)) {
    // Missing keys are looked up a few at a time.
    const missing = list.filter((e) => !usable(keystore.peer(e).pgp));
    await Promise.all(missing.slice(0, 20).map(async (email) => {
      const found = await pgp.lookup(email, { wkd: settings.wkdLookup, keyserver: settings.keyserverLookup }).catch(() => null);
      if (found) {
        keystore.setPeer(email, 'pgp', {
          publicKey: found.publicKey, fingerprint: found.info.fingerprint, source: found.source,
          label: found.info.label, expires: found.info.expires
        });
      }
    }));
  }
  const rows = list.map((email) => {
    const p = keystore.peer(email);
    // Writing to oneself: the own key counts.
    const self = keystore.ownKeys(accountId).filter((k) => k.emails.includes(email));
    return {
      email,
      pgp: usable(p.pgp) || self.some((k) => k.type === 'pgp'),
      smime: smimeOk(p.smime) || self.some((k) => k.type === 'smime' && smime.canEncryptTo(k.publicKey)),
      verified: !!(p.pgp?.verified || p.smime?.verified),
      source: p.pgp?.source || p.smime?.source || ''
    };
  });
  const result = {
    own, prefs,
    recipients: rows,
    pgp: { canEncrypt: own.pgp && rows.length > 0 && rows.every((r) => r.pgp), missing: rows.filter((r) => !r.pgp).map((r) => r.email) },
    smime: { canEncrypt: ownSmimeEncrypt && rows.length > 0 && rows.every((r) => r.smime), missing: rows.filter((r) => !r.smime).map((r) => r.email) }
  };
  const order = prefs.method === 'smime' ? ['smime', 'pgp'] : ['pgp', 'smime'];
  result.encryptMethod = order.find((m) => result[m].canEncrypt) || null;
  result.signMethod = order.find((m) => own[m]) || null;
  return result;
}

/**
 * Sign and/or encrypt a finished outgoing message.
 * @param {string} accountId
 * @param {Buffer} raw message from Nodemailer
 * @param {{sign?:boolean, encrypt?:boolean}} security what the user chose
 * @param {string[]} recipients all recipients (To, Cc, Bcc)
 * @param {{draft?:boolean}} [opts] drafts are encrypted for the own key only
 * @returns {Promise<Buffer>}
 */
async function protect(accountId, raw, security, recipients, opts = {}) {
  const sign = !!security?.sign && !opts.draft;
  const encrypt = !!security?.encrypt;
  if (!sign && !encrypt) return raw;
  const p = await plan(accountId, opts.draft ? [] : recipients);
  let method;
  if (opts.draft) {
    method = p.own.pgp ? 'pgp' : p.own.smime ? 'smime' : null;
    if (!method) throw fail('No own key to encrypt the draft with.', 'CRYPTO_NO_OWN_KEY');
  } else if (encrypt) {
    method = p.encryptMethod;
    if (!method) {
      const best = p.own.pgp ? p.pgp : p.smime;
      if (!p.own.pgp && !p.own.smime) throw fail('No own key for encryption.', 'CRYPTO_NO_OWN_KEY');
      throw fail(`No key for: ${best.missing.join(', ')}`, 'CRYPTO_MISSING_KEYS', { missing: best.missing, vars: { list: best.missing.join(', ') } });
    }
  } else {
    method = p.signMethod;
    if (!method) throw fail('No own key for signing.', 'CRYPTO_NO_OWN_KEY');
  }
  const own = keystore.activeOwn(accountId, method);
  const secret = keystore.ownSecret(own.id);
  const emails = opts.draft ? [] : [...new Set(recipients.map(keystore.normEmail).filter(Boolean))];
  const o = { method, sign, encrypt, protectSubject: encrypt && store.getSettings().protectSubject, lib: { pgp, smime } };
  if (method === 'pgp') {
    o.pgp = {
      secretKey: secret,
      publicKeys: [own.publicKey, ...emails.map((e) => keystore.peer(e).pgp?.publicKey || ownPublicFor(accountId, e, 'pgp')).filter(Boolean)]
    };
  } else {
    o.smime = {
      keyPem: secret, certPem: own.publicKey, chain: own.chain || [],
      certs: [own.publicKey, ...emails.map((e) => keystore.peer(e).smime?.publicKey || ownPublicFor(accountId, e, 'smime')).filter(Boolean)]
    };
  }
  return mimecrypt.protect(raw, o);
}

/** The own public key of an address of the account (writing to oneself). */
function ownPublicFor(accountId, email, type) {
  return keystore.ownKeys(accountId, type).find((k) => k.emails.includes(email))?.publicKey || '';
}

/**
 * Value of the Autocrypt header for a sender address, or ''.
 * Only when the account has an own OpenPGP key that contains the address.
 */
async function autocryptFor(accountId, from) {
  if (!store.getSettings().autocrypt) return '';
  const own = keystore.activeOwn(accountId, 'pgp');
  const f = String(from || '').toLowerCase();
  if (!own || !own.emails.includes(f)) return '';
  return pgp.autocryptHeader(f, own.publicKey, true);
}

/* ------------------------------------------------------------------ */
/* Key management (the "Encryption" dialog)                            */
/* ------------------------------------------------------------------ */

/** Addresses of an account: its own and those of its identities. */
function accountEmails(account) {
  return [...new Set([account.email, ...(account.identities || []).map((i) => i.email)].map(keystore.normEmail).filter(Boolean))];
}

/** Everything the dialog shows for an account. */
function overview(accountId) {
  return {
    own: keystore.ownKeys(accountId).map((k) => ({ ...k, publicKey: undefined, chain: undefined, active: keystore.activeOwn(accountId, k.type)?.id === k.id })),
    prefs: keystore.accountPrefs(accountId),
    encryptionAvailable: store.isEncryptionAvailable()
  };
}

/** Create a new OpenPGP key for an account. */
async function generatePgp(accountId) {
  const account = store.getAccount(accountId);
  if (!account) throw fail('Unknown account', 'NO_ACCOUNT');
  const g = await pgp.generate(account.name || '', accountEmails(account));
  return keystore.addOwn({ type: 'pgp', accountId, ...g.info, publicKey: g.publicKey }, g.secretKey);
}

/**
 * Import an own OpenPGP secret key from a file (GnuPG: `gpg --export-secret-keys
 * --armor`, Thunderbird, Proton ...).
 */
async function importOwnPgp(accountId, file, passphrase) {
  const keys = await pgp.readKeys(fs.readFileSync(file)).catch(() => []);
  const secret = keys.find((k) => k.isPrivate());
  if (!secret) throw fail('The file contains no secret OpenPGP key.', 'PGP_NOT_SECRET');
  const u = await pgp.unlockSecret(secret, passphrase);
  return keystore.addOwn({ type: 'pgp', accountId, ...u.info, publicKey: u.publicKey }, u.secretKey);
}

/** Import the own S/MIME certificate with its key (.p12/.pfx). */
function importOwnSmime(accountId, file, password) {
  const r = smime.importP12(fs.readFileSync(file), password);
  return keystore.addOwn({
    type: 'smime', accountId, fingerprint: r.info.fingerprint, emails: r.info.emails,
    label: `${r.info.label} (${r.info.issuer})`, algorithm: r.info.algorithm, created: r.info.created,
    expires: r.info.expires, publicKey: r.certPem, chain: r.chain
  }, r.keyPem);
}

/** The public part of an own key (to send or publish): { name, data }. */
function exportPublic(id) {
  const k = keystore.ownKey(id);
  if (!k) throw fail('Unknown key', 'NO_KEY');
  const base = (k.emails[0] || 'key').replace(/[^\w.@-]/g, '_');
  if (k.type === 'pgp') return { name: `${base}-${k.fingerprint.slice(-8).toUpperCase()}.asc`, data: k.publicKey };
  return { name: `${base}.pem`, data: [k.publicKey, ...(k.chain || [])].join('') };
}

/** Backup of an own secret key, protected with a passphrase: { name, data }. */
async function exportSecret(id, passphrase) {
  const k = keystore.ownKey(id);
  if (!k) throw fail('Unknown key', 'NO_KEY');
  if (!passphrase || String(passphrase).length < 8) throw fail('The passphrase is too short.', 'PGP_PASSPHRASE_SHORT');
  const base = (k.emails[0] || 'key').replace(/[^\w.@-]/g, '_');
  if (k.type === 'pgp') {
    return { name: `${base}-${k.fingerprint.slice(-8).toUpperCase()}-secret.asc`, data: await pgp.backup(keystore.ownSecret(id), passphrase) };
  }
  // S/MIME: a .p12 file again (AES-256, as current programs expect), for
  // RSA and elliptic-curve keys.
  return { name: `${base}.p12`, data: smime.toP12(keystore.ownSecret(id), [k.publicKey, ...(k.chain || [])], passphrase, base) };
}

/**
 * Import keys of other people from a file: OpenPGP keys (.asc/.gpg) or
 * certificates (.pem/.crt/.cer). Each key is stored for its addresses.
 * @returns {Promise<Array<{email, type, fingerprint}>>}
 */
async function importPeers(file) {
  const buf = fs.readFileSync(file);
  return importPeerData(buf);
}

/** As importPeers, for bytes (also used for key attachments of messages). */
async function importPeerData(buf) {
  const out = [];
  const text = buf.toString('latin1');
  if (/-----BEGIN CERTIFICATE-----/.test(text) || (buf[0] === 0x30 && !/PGP/.test(text.slice(0, 100)))) {
    for (const c of smime.readCerts(buf)) {
      for (const email of c.emails) {
        keystore.setPeer(email, 'smime', { publicKey: c.pem, fingerprint: c.fingerprint, source: 'import', label: c.label, issuer: c.issuer, expires: c.expires });
        out.push({ email, type: 'smime', fingerprint: c.fingerprint });
      }
    }
    return out;
  }
  const keys = await pgp.readKeys(buf).catch(() => []);
  for (const key of keys) {
    const pub = key.isPrivate() ? key.toPublic() : key;
    const info = await pgp.describe(pub);
    for (const email of info.emails) {
      keystore.setPeer(email, 'pgp', { publicKey: pub.armor(), fingerprint: info.fingerprint, source: 'import', label: info.label, expires: info.expires });
      out.push({ email, type: 'pgp', fingerprint: info.fingerprint });
    }
  }
  if (!out.length) throw fail('The file contains no key or certificate with an e-mail address.', 'NO_KEYS_FOUND');
  return out;
}

/* ------------------------------------------------------------------ */
/* Certificate authorities the user trusts (3.3.1)                     */
/* ------------------------------------------------------------------ */

/**
 * Authority certificates in a file (.pem/.crt/.cer/.der), for the dialog
 * "Trust an authority". Only certificates of authorities (basic
 * constraints "CA") count: a person's certificate is no authority.
 * Never called for message attachments: trusting an authority is a
 * decision the user makes with a file of their own.
 * @returns {Array<{fingerprint, label, issuer, expires, selfSigned, pem}>}
 */
function readAuthorities(buf) {
  let infos;
  try { infos = smime.readCerts(buf); } catch { infos = []; }
  const out = [];
  for (const info of infos) {
    const x = smime.x509(info.pem);
    if (!x || !x.ca) continue;
    let selfSigned = false;
    try { selfSigned = x.checkIssued(x) && x.verify(x.publicKey); } catch { selfSigned = false; }
    out.push({ fingerprint: info.fingerprint, label: info.label || info.subject, issuer: info.issuer, expires: info.expires, selfSigned, pem: info.pem });
  }
  if (!out.length) throw fail('The file contains no certificate of an authority.', 'NO_CA_FOUND');
  return out;
}

/** The authorities the user trusts, for the dialog (without the certificates). */
function authorities() {
  return keystore.authorities().map((a) => {
    const x = smime.x509(a.pem);
    return { fingerprint: a.fingerprint, label: a.label, expires: a.expires, added: a.added, issuer: x ? smime.certInfo(x.raw).issuer : '' };
  });
}

/** Trust the authorities read by readAuthorities. @returns {number} newly added */
function trustAuthorities(list) {
  let added = 0;
  for (const a of list) if (keystore.addAuthority(a)) added++;
  certcheck.clearCache();
  return added;
}

/** Stop trusting an authority. */
function removeAuthority(fingerprint) {
  keystore.removeAuthority(fingerprint);
  certcheck.clearCache();
}

/** Keys of other people for the dialog (without the key data). */
function peers(emails = null) {
  const only = emails ? new Set(emails.map(keystore.normEmail)) : null;
  return keystore.listPeers()
    .filter((p) => !only || only.has(p.email))
    .map((p) => ({
      email: p.email,
      pgp: p.pgp ? { ...p.pgp, publicKey: undefined, usable: usable(p.pgp) } : null,
      smime: p.smime ? { ...p.smime, publicKey: undefined, usable: usable(p.smime) } : null
    }));
}

module.exports = {
  unwrap, unwrapInline, learnAutocrypt, keysInAttachments, importPeerData,
  plan, protect, autocryptFor,
  readAuthorities, authorities, trustAuthorities, removeAuthority,
  overview, generatePgp, importOwnPgp, importOwnSmime, exportPublic, exportSecret, importPeers, peers,
  describePgp, describeSmime, checkSmimeSignature
};
