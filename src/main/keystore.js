'use strict';
/**
 * Key store for encryption and signatures (point 19: OpenPGP and S/MIME).
 *
 * Kept in "keys.json" in the per-user application data folder, next to
 * mailspace.json - never in the program folder or the repository.
 *
 *  own:   the user's own keys, one or more per account:
 *         { id, type: 'pgp'|'smime', accountId, emails[], fingerprint,
 *           label, algorithm, created, expires, publicKey, chain[], secret }
 *         `publicKey` is the armored OpenPGP public key or the PEM
 *         certificate; `chain` holds the PEM certificates of the issuers
 *         (S/MIME). `secret` is the secret key (armored OpenPGP key without
 *         passphrase / PKCS#8 PEM), encrypted with the operating system's
 *         key store exactly like the account passwords (store.encryptSecret).
 *  peers: the keys of other people, by lower-case e-mail address:
 *         { pgp: { publicKey, fingerprint, source, seen, firstSeen,
 *                  preferEncrypt, verified, label, expires },
 *           smime: { publicKey (PEM), fingerprint, source, seen, verified,
 *                    label (subject), issuer, expires } }
 *         source: 'autocrypt' | 'wkd' | 'keyserver' | 'import' | 'message'
 *         verified: the user compared the fingerprint (e.g. on the phone).
 *  accounts: per account { sign, encrypt, method }:
 *         sign:    sign every message by default
 *         encrypt: 'auto' = encrypt as soon as keys of all recipients are
 *                  known; 'always' = start every message encrypted;
 *                  'never' = only when switched on in the message window
 *         method:  'pgp' | 'smime' preferred when both are possible
 *
 * Nothing here is ever sent anywhere; the file is written with mode 0600.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { app } = require('electron');
const store = require('./store');

/** Default preferences of an account. */
const ACCOUNT_DEFAULTS = { sign: false, encrypt: 'auto', method: 'pgp' };

/** Accepted sources of a peer key. */
const SOURCES = new Set(['autocrypt', 'wkd', 'keyserver', 'import', 'message']);

let data = null;

/** Absolute path of the key file. */
function keyFile() {
  return path.join(app.getPath('userData'), 'keys.json');
}

/** Load (once) and return the key data. A damaged file is kept as .bad. */
function load() {
  if (data) return data;
  const file = keyFile();
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      // Never throw away keys: the damaged file stays for a manual rescue.
      try { fs.copyFileSync(file, `${file}.bad`); } catch { /* nothing to keep */ }
    }
    data = null;
  }
  if (!data || typeof data !== 'object') data = {};
  data.version = 1;
  if (!Array.isArray(data.own)) data.own = [];
  if (!data.peers || typeof data.peers !== 'object') data.peers = {};
  if (!data.accounts || typeof data.accounts !== 'object') data.accounts = {};
  if (!Array.isArray(data.authorities)) data.authorities = [];
  return data;
}

/** Write the key file atomically. */
function save() {
  const file = keyFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  changed();
}

/** Listeners called after every change (pgp.js drops its parsed keys). */
const listeners = new Set();
function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function changed() { for (const fn of listeners) { try { fn(); } catch { /* a listener must not break saving */ } } }

/** Lower-case, trimmed e-mail address, or '' when it is none. */
function normEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+$/.test(e) && e.length <= 320 ? e : '';
}

/* ------------------------------------------------------------------ */
/* Own keys                                                            */
/* ------------------------------------------------------------------ */

/** Own key without its secret (safe for the window). */
function publicView(k) {
  const { secret, ...rest } = k;
  return { ...rest, hasSecret: !!secret };
}

/**
 * The own keys, optionally of one account and/or one type. Without the
 * secret part (use ownSecret for that).
 */
function ownKeys(accountId = null, type = null) {
  return load().own.filter((k) => (!accountId || k.accountId === accountId) && (!type || k.type === type)).map(publicView);
}

/** One own key (without secret) or null. */
function ownKey(id) {
  const k = load().own.find((x) => x.id === id);
  return k ? publicView(k) : null;
}

/** The secret part of an own key, decrypted - only used inside main. */
function ownSecret(id) {
  const k = load().own.find((x) => x.id === id);
  return k && k.secret ? store.decryptSecret(k.secret) : '';
}

/**
 * Add an own key. A key with the same fingerprint for the same account is
 * replaced (e.g. imported again with a longer validity).
 * @param {object} entry fields as described at the top (without id/secret)
 * @param {string} secretPlain armored OpenPGP secret key / PKCS#8 PEM
 * @returns {object} the stored key (without secret)
 */
function addOwn(entry, secretPlain) {
  const d = load();
  const fp = String(entry.fingerprint || '').toLowerCase();
  const old = d.own.find((k) => k.accountId === entry.accountId && k.type === entry.type && k.fingerprint === fp);
  const k = {
    id: old?.id || crypto.randomUUID(),
    type: entry.type === 'smime' ? 'smime' : 'pgp',
    accountId: String(entry.accountId || ''),
    emails: [...new Set((entry.emails || []).map(normEmail).filter(Boolean))],
    fingerprint: fp,
    label: String(entry.label || '').slice(0, 500),
    algorithm: String(entry.algorithm || '').slice(0, 100),
    created: entry.created || new Date().toISOString(),
    expires: entry.expires || null,
    publicKey: String(entry.publicKey || ''),
    chain: (entry.chain || []).map(String),
    secret: secretPlain ? store.encryptSecret(secretPlain) : ''
  };
  if (old) Object.assign(old, k); else d.own.push(k);
  save();
  return publicView(k);
}

/** Remove an own key (asked in the window first: messages for it can no longer be read). */
function removeOwn(id) {
  const d = load();
  const before = d.own.length;
  d.own = d.own.filter((k) => k.id !== id);
  if (d.own.length !== before) save();
}

/**
 * The own key used for an account and type: the newest one that has not
 * expired, else the newest one at all.
 */
function activeOwn(accountId, type) {
  const list = load().own.filter((k) => k.accountId === accountId && k.type === type && k.secret);
  if (!list.length) return null;
  const now = Date.now();
  const valid = list.filter((k) => !k.expires || Date.parse(k.expires) > now);
  const pick = (valid.length ? valid : list).sort((a, b) => String(b.created).localeCompare(String(a.created)))[0];
  return publicView(pick);
}

/* ------------------------------------------------------------------ */
/* Keys of other people                                                */
/* ------------------------------------------------------------------ */

/** Keys known for an address: { pgp?, smime? } (copies). */
function peer(email) {
  const e = normEmail(email);
  const p = e ? load().peers[e] : null;
  return p ? JSON.parse(JSON.stringify(p)) : {};
}

/** All addresses with keys: [{ email, pgp?, smime? }], sorted. */
function listPeers() {
  return Object.entries(load().peers)
    .map(([email, p]) => ({ email, ...JSON.parse(JSON.stringify(p)) }))
    .filter((p) => p.pgp || p.smime)
    .sort((a, b) => a.email.localeCompare(b.email));
}

/**
 * Store the key of another person.
 * A key that the user marked as verified is not replaced by a different
 * one silently from Autocrypt or a server: only `import` (the user's own
 * choice) replaces it. The same key only gets its dates refreshed.
 * @param {string} email
 * @param {'pgp'|'smime'} type
 * @param {object} entry { publicKey, fingerprint, source, label, expires, preferEncrypt, issuer, seen }
 * @returns {boolean} whether something changed
 */
function setPeer(email, type, entry) {
  const e = normEmail(email);
  if (!e || (type !== 'pgp' && type !== 'smime')) return false;
  const d = load();
  const p = d.peers[e] || (d.peers[e] = {});
  const old = p[type];
  const fp = String(entry.fingerprint || '').toLowerCase();
  const source = SOURCES.has(entry.source) ? entry.source : 'import';
  const seen = entry.seen || new Date().toISOString();
  if (old && old.fingerprint === fp) {
    let dirty = false;
    if (String(seen) > String(old.seen || '')) { old.seen = seen; dirty = true; }
    if (entry.preferEncrypt && entry.preferEncrypt !== old.preferEncrypt) { old.preferEncrypt = entry.preferEncrypt; dirty = true; }
    // A newer copy of the same key (new expiry date, new subkey).
    if (entry.publicKey && entry.publicKey !== old.publicKey && String(entry.expires || '') >= String(old.expires || '')) {
      old.publicKey = entry.publicKey; old.expires = entry.expires || null; dirty = true;
    }
    if (dirty) save();
    return dirty;
  }
  if (old && old.verified && source !== 'import') return false;
  // Autocrypt: an older message must not replace a key seen in a newer one.
  if (old && source === 'autocrypt' && old.source === 'autocrypt' && String(seen) < String(old.seen || '')) return false;
  p[type] = {
    publicKey: String(entry.publicKey || ''),
    fingerprint: fp,
    source,
    label: String(entry.label || '').slice(0, 500),
    issuer: entry.issuer ? String(entry.issuer).slice(0, 500) : undefined,
    expires: entry.expires || null,
    preferEncrypt: entry.preferEncrypt || undefined,
    firstSeen: new Date().toISOString(),
    seen,
    verified: false
  };
  save();
  return true;
}

/** Remove the key of a person (one type). */
function removePeer(email, type) {
  const e = normEmail(email);
  const p = e && load().peers[e];
  if (!p || !p[type]) return;
  delete p[type];
  if (!p.pgp && !p.smime) delete load().peers[e];
  save();
}

/** Mark a person's key as verified (fingerprint compared) or not. */
function setVerified(email, type, verified) {
  const e = normEmail(email);
  const k = e && load().peers[e]?.[type];
  if (!k) return;
  k.verified = !!verified;
  save();
}

/* ------------------------------------------------------------------ */
/* Preferences per account                                             */
/* ------------------------------------------------------------------ */

/** Preferences of an account (defaults filled in). */
function accountPrefs(accountId) {
  const p = load().accounts[accountId] || {};
  return {
    sign: typeof p.sign === 'boolean' ? p.sign : ACCOUNT_DEFAULTS.sign,
    encrypt: ['auto', 'always', 'never'].includes(p.encrypt) ? p.encrypt : ACCOUNT_DEFAULTS.encrypt,
    method: p.method === 'smime' ? 'smime' : 'pgp'
  };
}

/** Change the preferences of an account. */
function setAccountPrefs(accountId, prefs) {
  if (!store.getAccount(accountId)) return accountPrefs(accountId);
  const cur = accountPrefs(accountId);
  load().accounts[accountId] = {
    sign: typeof prefs?.sign === 'boolean' ? prefs.sign : cur.sign,
    encrypt: ['auto', 'always', 'never'].includes(prefs?.encrypt) ? prefs.encrypt : cur.encrypt,
    method: prefs?.method === 'smime' ? 'smime' : prefs?.method === 'pgp' ? 'pgp' : cur.method
  };
  save();
  return accountPrefs(accountId);
}

/* ------------------------------------------------------------------ */
/* Certificate authorities the user trusts                             */
/* ------------------------------------------------------------------ */

/**
 * Root or intermediate certificates the user trusts for S/MIME in
 * addition to those of the operating system - e.g. the authority of the
 * own company on a computer where it is not installed system-wide.
 * @returns {Array<{fingerprint, pem, label, expires, added}>}
 */
function authorities() {
  return load().authorities.map((a) => ({ ...a }));
}

/** Trust an authority (same fingerprint: kept once). @returns {boolean} added */
function addAuthority(entry) {
  const fp = String(entry.fingerprint || '').toLowerCase();
  if (!fp || !entry.pem) return false;
  const d = load();
  if (d.authorities.some((a) => a.fingerprint === fp)) return false;
  d.authorities.push({
    fingerprint: fp, pem: String(entry.pem), label: String(entry.label || '').slice(0, 500),
    expires: entry.expires || null, added: new Date().toISOString()
  });
  save();
  return true;
}

/** Stop trusting an authority. */
function removeAuthority(fingerprint) {
  const d = load();
  const fp = String(fingerprint || '').toLowerCase();
  const before = d.authorities.length;
  d.authorities = d.authorities.filter((a) => a.fingerprint !== fp);
  if (d.authorities.length !== before) save();
}

/** Forget the cached data (tests). */
function reset() { data = null; }

module.exports = {
  ownKeys, ownKey, ownSecret, addOwn, removeOwn, activeOwn,
  peer, listPeers, setPeer, removePeer, setVerified,
  accountPrefs, setAccountPrefs, authorities, addAuthority, removeAuthority, normEmail, onChange, reset
};
