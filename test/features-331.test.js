'use strict';
/**
 * Tests for version 3.3.1:
 *  - asn1.js: reading and writing DER (round trip, indefinite lengths)
 *  - smime.js with elliptic curves: own certificates on P-256 / P-384 and
 *    Ed25519 sign and are verified; messages to EC certificates are
 *    encrypted with ECDH key agreement and decrypted again; AES key wrap
 *    against the test vector of RFC 3394; reading AES-GCM messages
 *    (AuthEnvelopedData, RFC 5083/5084) and rejecting changed ones
 *  - certcheck.js: missing intermediate certificates are downloaded (AIA),
 *    revocation by OCSP (also with a delegated responder) and by
 *    revocation lists, forged answers are ignored, no network = "unknown"
 *  - certificate authorities the user trusts (keystore + mailcrypt):
 *    only CA certificates, kept once, used for the chain
 *  - the help texts (shared/help.js) and the new translations
 *
 * All certificates, OCSP answers and revocation lists are made here with
 * node:crypto and asn1.js, so the tests need neither OpenSSL nor a
 * network; certcheck's downloads go to an in-memory "web".
 * Interoperability with OpenSSL 3 (CMS with EC keys, GCM, 3DES key wrap,
 * RSA-OAEP, PKCS#12 with EC keys, `openssl ocsp` as responder, CRLs made
 * by `openssl ca`) was checked by hand.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-331-'));
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => userData }, safeStorage: { isEncryptionAvailable: () => false }, shell: {} };
  return origLoad.call(this, request, parent, isMain);
};
const store = require('../src/main/store');
const keystore = require('../src/main/keystore');
const mailcrypt = require('../src/main/mailcrypt');
Module._load = origLoad;
// Read before any test changes the settings.
const initialOnlineCheck = store.getSettings().certOnlineCheck;
const A = require('../src/main/asn1');
const smime = require('../src/main/smime');
const certcheck = require('../src/main/certcheck');
const help = require('../src/shared/help');
const i18n = require('../src/shared/i18n');

test.after(() => { fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

/* ------------------------------------------------------------------ */
/* A small certificate authority made with asn1.js                     */
/* ------------------------------------------------------------------ */

const OIDS = {
  cn: '2.5.4.3', basicConstraints: '2.5.29.19', keyUsage: '2.5.29.15', extKeyUsage: '2.5.29.37', san: '2.5.29.17',
  aia: '1.3.6.1.5.5.7.1.1', ocsp: '1.3.6.1.5.5.7.48.1', caIssuers: '1.3.6.1.5.5.7.48.2', crlDp: '2.5.29.31',
  ecdsaSha256: '1.2.840.10045.4.3.2', sha256Rsa: '1.2.840.113549.1.1.11', ed25519: '1.3.101.112', ocspSigning: '1.3.6.1.5.5.7.3.9'
};
const DAY = 86400000;
const bool = () => A.tlv(0x01, Buffer.from([0xff]));
const enumerated = (n) => A.tlv(0x0a, Buffer.from([n]));
const genTime = (d) => {
  const s = new Date(d).toISOString().replace(/[-:T]/g, '').replace(/\.\d+Z$/, 'Z');
  return A.tlv(0x18, Buffer.from(s, 'latin1'));
};
const nameOf = (cn) => A.seq(A.set(A.seq(A.oid(OIDS.cn), A.utf8(cn))));
const ext = (id, value, critical = false) => A.seq(A.oid(id), critical ? bool() : null, A.octets(value));

/** Algorithm identifier and signature for a signing key. */
function signWith(key, data) {
  const type = key.asymmetricKeyType;
  if (type === 'ed25519') return { alg: A.alg(OIDS.ed25519), sig: crypto.sign(null, data, key) };
  if (type === 'ec') return { alg: A.alg(OIDS.ecdsaSha256), sig: crypto.sign('sha256', data, { key, dsaEncoding: 'der' }) };
  return { alg: A.alg(OIDS.sha256Rsa, A.nul()), sig: crypto.sign('sha256', data, key) };
}

let serialCounter = 0x1000;
/**
 * Make a certificate.
 * @returns {{pem:string, der:Buffer, key:crypto.KeyObject, keyPem:string, name:string, serial:string}}
 */
function makeCert({ name, keyType = 'ec', curve = 'prime256v1', issuer = null, ca = false, email = null, ocsp = null, crl = null, caIssuers = null, eku = null, from = Date.now() - DAY, to = Date.now() + 365 * DAY }) {
  const pair = keyType === 'rsa' ? crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
    : keyType === 'ed25519' ? crypto.generateKeyPairSync('ed25519') : crypto.generateKeyPairSync('ec', { namedCurve: curve });
  const serial = ++serialCounter;
  const exts = [ext(OIDS.basicConstraints, ca ? A.seq(bool()) : A.seq(), true)];
  exts.push(ext(OIDS.keyUsage, ca ? A.tlv(0x03, Buffer.from([1, 0x06])) : A.tlv(0x03, Buffer.from([3, 0x88])), true));
  if (email) exts.push(ext(OIDS.san, A.seq(A.implicitPrim(1, Buffer.from(email)))));
  if (eku) exts.push(ext(OIDS.extKeyUsage, A.seq(A.oid(eku))));
  const access = [];
  if (ocsp) access.push(A.seq(A.oid(OIDS.ocsp), A.implicitPrim(6, Buffer.from(ocsp))));
  if (caIssuers) access.push(A.seq(A.oid(OIDS.caIssuers), A.implicitPrim(6, Buffer.from(caIssuers))));
  if (access.length) exts.push(ext(OIDS.aia, A.seq(...access)));
  if (crl) exts.push(ext(OIDS.crlDp, A.seq(A.seq(A.implicitCons(0, A.implicitCons(0, A.implicitPrim(6, Buffer.from(crl))))))));
  const signer = issuer ? issuer.key : pair.privateKey;
  const { alg } = signWith(signer, Buffer.alloc(0));
  const tbs = A.seq(
    A.explicit(0, A.int(2)), A.int(serial), alg, nameOf(issuer ? issuer.name : name),
    A.seq(A.time(from), A.time(to)), nameOf(name),
    pair.publicKey.export({ type: 'spki', format: 'der' }),
    A.explicit(3, A.seq(...exts))
  );
  const { sig } = signWith(signer, tbs);
  const der = A.seq(tbs, alg, A.bits(sig));
  const pem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  return { pem, der, key: pair.privateKey, keyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), name, serial: serial.toString(16).toUpperCase() };
}

/** A revocation list of `issuer` naming `revoked` serials. */
function makeCrl(issuer, revoked = [], { next = Date.now() + 7 * DAY, signer = issuer } = {}) {
  const { alg } = signWith(signer.key, Buffer.alloc(0));
  const entries = revoked.map((s) => A.seq(A.int(Buffer.from(s.length % 2 ? `0${s}` : s, 'hex')), A.time(Date.now() - DAY),
    A.seq(A.seq(A.oid('2.5.29.21'), A.octets(enumerated(1))))));
  const tbs = A.seq(A.int(1), alg, nameOf(issuer.name), A.time(Date.now() - 3600000), A.time(next), entries.length ? A.seq(...entries) : null);
  const { sig } = signWith(signer.key, tbs);
  return A.seq(tbs, alg, A.bits(sig));
}

/**
 * An OCSP responder: answers for the CertID of the request with the
 * status `statusOf(serial)` ('good' | 'revoked' | 'unknown'), signed by
 * `signer` (the issuer or a delegated responder whose certificate is sent along).
 */
function ocspAnswer(requestDer, signer, statusOf, { sendCert = null } = {}) {
  const req = A.decode(requestDer);
  const certIdNode = A.kids(A.kids(A.kids(A.kids(req)[0])[0])[0])[0];
  const serial = A.intHex(A.kids(certIdNode)[3]);
  const status = statusOf(serial);
  const statusDer = status === 'good' ? A.implicitPrim(0, Buffer.alloc(0))
    : status === 'revoked' ? A.implicitCons(1, Buffer.concat([genTime(Date.now() - DAY), A.explicit(0, enumerated(1))]))
      : A.implicitPrim(2, Buffer.alloc(0));
  const single = A.seq(Buffer.from(A.raw(certIdNode)), statusDer, genTime(Date.now() - 60000), A.explicit(0, genTime(Date.now() + DAY)));
  const tbs = A.seq(A.explicit(1, nameOf(signer.name)), genTime(Date.now()), A.seq(single));
  const { alg, sig } = signWith(signer.key, tbs);
  const basic = A.seq(tbs, alg, A.bits(sig), sendCert ? A.explicit(0, A.seq(sendCert.der)) : null);
  return A.seq(enumerated(0), A.explicit(0, A.seq(A.oid('1.3.6.1.5.5.7.48.1.1'), A.octets(basic))));
}

/* ------------------------------------------------------------------ */
/* asn1.js                                                             */
/* ------------------------------------------------------------------ */

test('asn1: DER written and read back, indefinite lengths', () => {
  const der = A.seq(A.int(0), A.int(Buffer.from('ff01', 'hex')), A.oid('1.2.840.113549.1.7.2'), A.octets(Buffer.alloc(300, 7)),
    A.explicit(0, A.utf8('Grüße')), A.set(A.int(5), A.int(1)), A.time(Date.UTC(2030, 0, 2, 3, 4, 5)), A.time(Date.UTC(2051, 0, 1)));
  const n = A.decode(der);
  const k = A.kids(n);
  assert.strictEqual(A.intOf(k[0]), 0);
  assert.strictEqual(A.intHex(k[1]), 'FF01');
  assert.strictEqual(k[1].value[0], 0, 'positive INTEGER gets a leading zero');
  assert.strictEqual(A.oidOf(k[2]), '1.2.840.113549.1.7.2');
  assert.strictEqual(A.bytes(k[3]).length, 300);
  assert.ok(A.isCtx(k[4], 0));
  assert.strictEqual(Buffer.from(A.kids(k[4])[0].value).toString(), 'Grüße');
  assert.deepStrictEqual(A.kids(k[5]).map(A.intOf), [1, 5], 'SET OF sorted');
  assert.strictEqual(A.timeOf(k[6]).toISOString(), '2030-01-02T03:04:05.000Z');
  assert.ok(A.is(k[7], A.T.GENERALIZED_TIME));
  assert.ok(Buffer.from(A.raw(n)).equals(der));
  // BER: indefinite length and a constructed OCTET STRING.
  const ber = Buffer.from('3080' + '2480' + '0402abcd' + '0401ef' + '0000' + '020101' + '0000', 'hex');
  const b = A.kids(A.decode(ber));
  assert.strictEqual(A.bytes(b[0]).toString('hex'), 'abcdef');
  assert.strictEqual(A.intOf(b[1]), 1);
  assert.throws(() => A.decode(Buffer.from('3005020101', 'hex')));
});

/* ------------------------------------------------------------------ */
/* S/MIME with elliptic curves and AES-GCM                             */
/* ------------------------------------------------------------------ */

test('S/MIME: AES key wrap matches RFC 3394', () => {
  const kek = Buffer.from('000102030405060708090A0B0C0D0E0F', 'hex');
  const key = Buffer.from('00112233445566778899AABBCCDDEEFF', 'hex');
  const wrapped = smime.aesWrap(kek, key);
  assert.strictEqual(wrapped.toString('hex').toUpperCase(), '1FA68B0A8112B447AEF34BD8FB5A7B829D3E862371D2CFE5');
  assert.ok(smime.aesUnwrap(kek, wrapped).equals(key));
  const broken = Buffer.from(wrapped);
  broken[3] ^= 1;
  assert.throws(() => smime.aesUnwrap(kek, broken));
});

test('S/MIME: own EC and Ed25519 certificates sign, EC certificates receive', () => {
  const root = makeCert({ name: 'Test Root EC', ca: true });
  const anna = makeCert({ name: 'Anna', email: 'anna@ec.example', issuer: root });
  const bob = makeCert({ name: 'Bob', email: 'bob@ec.example', issuer: root, curve: 'secp384r1' });
  const carl = makeCert({ name: 'Carl', email: 'carl@ed.example', issuer: root, keyType: 'ed25519' });
  const content = Buffer.from('Content-Type: text/plain\r\n\r\nElliptic\r\n');

  for (const [who, micalg] of [[anna, 'sha-256'], [bob, 'sha-384'], [carl, 'sha-512']]) {
    assert.strictEqual(smime.micalgFor(who.keyPem), micalg);
    const der = smime.sign(content, who.keyPem, who.pem, []);
    const res = smime.verify(der, content, { extraRoots: [root.pem] });
    assert.strictEqual(res.status, 'good', who.name);
    assert.strictEqual(res.trusted, true, who.name);
    assert.strictEqual(smime.verify(der, Buffer.from('Content-Type: text/plain\r\n\r\nElliptic!\r\n')).status, 'bad', who.name);
  }

  assert.strictEqual(smime.canEncryptTo(anna.pem), true);
  assert.strictEqual(smime.canEncryptTo(bob.pem), true);
  assert.strictEqual(smime.canEncryptTo(carl.pem), false, 'Ed25519 only signs');
  assert.throws(() => smime.encrypt(content, [carl.pem]), (err) => err.code === 'SMIME_RECIPIENT');

  const enc = smime.encrypt(content, [anna.pem, bob.pem]);
  assert.strictEqual(smime.decrypt(enc, [{ keyPem: anna.keyPem, certPem: anna.pem }]).toString(), content.toString());
  assert.strictEqual(smime.decrypt(enc, [{ keyPem: bob.keyPem, certPem: bob.pem }]).toString(), content.toString());
  const eve = makeCert({ name: 'Eve', email: 'eve@ec.example', issuer: root });
  assert.throws(() => smime.decrypt(enc, [{ keyPem: eve.keyPem, certPem: eve.pem }]), (err) => err.code === 'SMIME_NO_KEY');

  // A backup (.p12) with an EC key is read again.
  const p12 = smime.toP12(anna.keyPem, [anna.pem, root.pem], 'secret-pass', 'Anna');
  const back = smime.importP12(p12, 'secret-pass');
  assert.deepStrictEqual(back.info.emails, ['anna@ec.example']);
  assert.strictEqual(crypto.createPrivateKey(back.keyPem).asymmetricKeyDetails.namedCurve, 'prime256v1');
});

test('S/MIME: messages encrypted with AES-GCM are read, changed ones rejected', () => {
  const root = makeCert({ name: 'Test Root RSA', ca: true, keyType: 'rsa' });
  const dora = makeCert({ name: 'Dora', email: 'dora@rsa.example', issuer: root, keyType: 'rsa' });
  const content = Buffer.from('Content-Type: text/plain\r\n\r\nGalois counter mode\r\n');
  const parts = smime.certParts(dora.pem);
  const cek = crypto.randomBytes(16);
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([c.update(content), c.final()]);
  const tag = c.getAuthTag();
  const ktri = A.seq(A.int(0), A.seq(Buffer.from(parts.issuerRaw), Buffer.from(parts.serialRaw)), A.alg('1.2.840.113549.1.1.1', A.nul()),
    A.octets(crypto.publicEncrypt({ key: crypto.createPublicKey(dora.pem), padding: crypto.constants.RSA_PKCS1_PADDING }, cek)));
  const build = (mac) => A.seq(A.oid('1.2.840.113549.1.9.16.1.23'), A.explicit(0, A.seq(
    A.int(0), A.set(ktri),
    A.seq(A.oid('1.2.840.113549.1.7.1'), A.alg('2.16.840.1.101.3.4.1.6', A.seq(A.octets(nonce), A.int(16))), A.implicitPrim(0, ciphertext)),
    A.octets(mac))));
  const own = [{ keyPem: dora.keyPem, certPem: dora.pem }];
  assert.strictEqual(smime.decrypt(build(tag), own).toString(), content.toString());
  const forged = Buffer.from(tag);
  forged[0] ^= 1;
  assert.throws(() => smime.decrypt(build(forged), own), (err) => err.code === 'SMIME_DECRYPT');
});

/* ------------------------------------------------------------------ */
/* Online checks (certcheck.js)                                        */
/* ------------------------------------------------------------------ */

/** A small PKI with AIA, OCSP and CRL addresses, and an in-memory web. */
function onlinePki() {
  const web = new Map();
  const root = makeCert({ name: 'Online Root', ca: true });
  const inter = makeCert({ name: 'Online Intermediate', ca: true, issuer: root, keyType: 'rsa' });
  const at = (p) => `http://pki.test/${p}`;
  const leaf = (name, opts = {}) => makeCert({ name, email: `${name.toLowerCase()}@pki.test`, issuer: inter, caIssuers: at('inter.der'), ocsp: opts.ocsp ? at('ocsp') : null, crl: at('inter.crl') });
  web.set(at('inter.der'), inter.der);
  const requests = [];
  certcheck.setFetcher(async (url, o = {}) => {
    requests.push(url);
    const v = web.get(url);
    return typeof v === 'function' ? v(o) : v || null;
  });
  certcheck.clearCache();
  return { web, root, inter, leaf, at, requests };
}

test('certcheck: intermediate from AIA, revocation list, offline', async () => {
  const pki = onlinePki();
  const good = pki.leaf('Good');
  const bad = pki.leaf('Bad');
  const roots = [pki.root.pem];
  // Without network the chain stays incomplete.
  let res = await certcheck.check(good.pem, [], { extraRoots: roots, online: false });
  assert.strictEqual(res.trusted, false);
  assert.strictEqual(res.revocation, 'off');
  // The list is not there yet: chain fine, revocation unknown.
  res = await certcheck.check(good.pem, [], { extraRoots: roots });
  assert.strictEqual(res.trusted, true);
  assert.strictEqual(res.chain.length, 3);
  assert.strictEqual(res.revocation, 'unknown');
  pki.web.set(pki.at('inter.crl'), makeCrl(pki.inter, [bad.serial]));
  certcheck.clearCache();
  res = await certcheck.check(good.pem, [], { extraRoots: roots });
  assert.deepStrictEqual([res.trusted, res.revocation, res.revocationSource], [true, 'good', 'crl']);
  res = await certcheck.check(bad.pem, [], { extraRoots: roots });
  assert.deepStrictEqual([res.trusted, res.reason, res.revocation, res.revokedReason], [false, 'revoked', 'revoked', 'keyCompromise']);
  // Answers are cached: no new download for the same list.
  const before = pki.requests.length;
  await certcheck.check(bad.pem, [pki.inter.pem], { extraRoots: roots });
  assert.strictEqual(pki.requests.length, before);
  // A list signed by somebody else is ignored.
  const other = makeCert({ name: 'Online Intermediate', ca: true });
  pki.web.set(pki.at('inter.crl'), makeCrl(pki.inter, [], { signer: other }));
  certcheck.clearCache();
  res = await certcheck.check(bad.pem, [pki.inter.pem], { extraRoots: roots });
  assert.strictEqual(res.revocation, 'unknown');
  assert.strictEqual(res.trusted, true);
  // Switched off: nothing is asked.
  certcheck.clearCache();
  const n = pki.requests.length;
  res = await certcheck.check(bad.pem, [pki.inter.pem], { extraRoots: roots, revocation: false });
  assert.strictEqual(res.revocation, 'off');
  assert.strictEqual(pki.requests.length, n);
});

test('certcheck: OCSP by the issuer and by a delegated responder; forged answers', async () => {
  const pki = onlinePki();
  const good = pki.leaf('Olga', { ocsp: true });
  const bad = pki.leaf('Oscar', { ocsp: true });
  const roots = [pki.root.pem];
  const statusOf = (serial) => (serial === bad.serial ? 'revoked' : 'good');
  pki.web.set(pki.at('ocsp'), (o) => ocspAnswer(o.body, pki.inter, statusOf));
  let res = await certcheck.check(good.pem, [pki.inter.pem], { extraRoots: roots });
  assert.deepStrictEqual([res.trusted, res.revocation, res.revocationSource], [true, 'good', 'ocsp']);
  res = await certcheck.check(bad.pem, [pki.inter.pem], { extraRoots: roots });
  assert.deepStrictEqual([res.reason, res.revocation, res.revocationSource], ['revoked', 'revoked', 'ocsp']);

  // Delegated responder: a certificate of the intermediate for "OCSP signing".
  const responder = makeCert({ name: 'OCSP Responder', issuer: pki.inter, eku: OIDS.ocspSigning });
  pki.web.set(pki.at('ocsp'), (o) => ocspAnswer(o.body, responder, statusOf, { sendCert: responder }));
  certcheck.clearCache();
  res = await certcheck.check(bad.pem, [pki.inter.pem], { extraRoots: roots });
  assert.strictEqual(res.revocation, 'revoked');

  // A responder without the "OCSP signing" purpose, or one of another
  // authority, cannot speak for the intermediate: the answer is ignored
  // (and there is no list here).
  const intruder = makeCert({ name: 'Intruder', issuer: pki.inter });
  pki.web.set(pki.at('ocsp'), (o) => ocspAnswer(o.body, intruder, () => 'good', { sendCert: intruder }));
  certcheck.clearCache();
  res = await certcheck.check(bad.pem, [pki.inter.pem], { extraRoots: roots });
  assert.strictEqual(res.revocation, 'unknown');
  const foreign = makeCert({ name: 'Foreign', eku: OIDS.ocspSigning });
  pki.web.set(pki.at('ocsp'), (o) => ocspAnswer(o.body, foreign, () => 'good', { sendCert: foreign }));
  certcheck.clearCache();
  res = await certcheck.check(bad.pem, [pki.inter.pem], { extraRoots: roots });
  assert.strictEqual(res.revocation, 'unknown');
  // Garbage instead of an answer.
  pki.web.set(pki.at('ocsp'), Buffer.from('not ocsp'));
  certcheck.clearCache();
  res = await certcheck.check(good.pem, [pki.inter.pem], { extraRoots: roots });
  assert.strictEqual(res.revocation, 'unknown');
});

test('certcheck: addresses of a certificate', () => {
  const pki = onlinePki();
  const parts = smime.certParts(pki.leaf('Paula', { ocsp: true }).pem);
  assert.deepStrictEqual(certcheck.accessInfo(parts), { ocsp: [pki.at('ocsp')], issuers: [pki.at('inter.der')] });
  assert.deepStrictEqual(certcheck.crlUrls(parts), [pki.at('inter.crl')]);
});

/* ------------------------------------------------------------------ */
/* Authorities the user trusts                                         */
/* ------------------------------------------------------------------ */

test('authorities: only CA certificates, kept once, used for signatures', async () => {
  const companyRoot = makeCert({ name: 'Company Root', ca: true });
  const worker = makeCert({ name: 'Worker', email: 'worker@company.test', issuer: companyRoot });
  assert.throws(() => mailcrypt.readAuthorities(Buffer.from(worker.pem)), (err) => err.code === 'NO_CA_FOUND');
  const list = mailcrypt.readAuthorities(Buffer.from(worker.pem + companyRoot.pem));
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].label, 'Company Root');
  assert.strictEqual(list[0].selfSigned, true);
  assert.strictEqual(mailcrypt.trustAuthorities(list), 1);
  assert.strictEqual(mailcrypt.trustAuthorities(list), 0, 'kept once');
  assert.deepStrictEqual(mailcrypt.authorities().map((a) => a.label), ['Company Root']);

  // A message signed by the worker is now trusted (offline check).
  store.saveSettings({ ...store.getSettings(), certOnlineCheck: false });
  const content = Buffer.from('Content-Type: text/plain\r\n\r\nFrom the company\r\n');
  const der = smime.sign(content, worker.keyPem, worker.pem, []);
  let res = await mailcrypt.checkSmimeSignature(der, content);
  assert.deepStrictEqual([res.status, res.trusted, res.revocation], ['good', true, 'off']);
  mailcrypt.removeAuthority(list[0].fingerprint);
  assert.strictEqual(mailcrypt.authorities().length, 0);
  res = await mailcrypt.checkSmimeSignature(der, content);
  assert.deepStrictEqual([res.status, res.trusted, res.reason], ['good', false, 'untrusted']);
  const shown = mailcrypt.describeSmime(res, 'worker@company.test');
  assert.strictEqual(shown.revocation, 'off');
});

test('settings: online certificate check is on by default and kept', () => {
  assert.strictEqual(initialOnlineCheck, true, 'on in a new profile');
  store.saveSettings({ ...store.getSettings(), certOnlineCheck: false });
  assert.strictEqual(store.getSettings().certOnlineCheck, false);
  store.saveSettings({ ...store.getSettings(), certOnlineCheck: true });
  assert.strictEqual(store.getSettings().certOnlineCheck, true);
});

/* ------------------------------------------------------------------ */
/* Help and texts                                                      */
/* ------------------------------------------------------------------ */

test('help: every language describes every topic', () => {
  const ids = help.topics('en').map((x) => x.id);
  assert.ok(ids.length >= 15);
  assert.deepStrictEqual(Object.keys(i18n.STRINGS).sort(), help.languages().sort(), 'help for every UI language');
  for (const lang of help.languages()) {
    const own = help.raw[lang];
    assert.deepStrictEqual(own.map((x) => x[0]), ids, lang);
    for (const [id, title, text] of own) {
      assert.ok(title.length >= 3 && text.length > 80, `${lang}.${id}`);
      assert.ok(!/[<>]/.test(title + text), `${lang}.${id}: plain text only`);
    }
  }
  assert.strictEqual(help.topics('xx')[0].title, help.raw.en[0][1], 'unknown language: English');
  // German texts are German.
  assert.match(help.topics('de').find((x) => x.id === 'certificates').text, /Zertifizierungsstelle/);
});

test('texts: new keys exist in all languages with the same placeholders', () => {
  const keys = ['certOnlineSetting', 'secSignedRevoked', 'secCertRevokedTip', 'sigRevocation', 'revocationGood', 'revocationRevoked',
    'revocationUnknown', 'revocationOff', 'authorities', 'addAuthority', 'authorityName', 'noAuthorities', 'authoritiesHint',
    'removeAuthorityConfirm', 'trustAuthorityConfirm', 'authorityAdded', 'errNoCaFound', 'menuHelpContents', 'helpSearch', 'noResults',
    'errSmimeKey', 'errSmimeRecipient', 'secUnsupported'];
  const placeholders = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
  for (const [lang, strings] of Object.entries(i18n.STRINGS)) {
    for (const k of keys) {
      assert.ok(strings[k], `${lang}.${k}`);
      assert.strictEqual(placeholders(strings[k]), placeholders(i18n.STRINGS.en[k]), `${lang}.${k}`);
    }
    assert.doesNotMatch(strings.errSmimeKey, /^Only RSA/, lang);
    assert.doesNotMatch(strings.secUnsupported, /GCM/, lang);
  }
  assert.ok(i18n.STRINGS.en[i18n.ERROR_TEXTS.NO_CA_FOUND]);
});
