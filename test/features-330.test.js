'use strict';
/**
 * Tests for version 3.3.0:
 *  - dangerous attachments (attachrisk.js): programs, double extensions,
 *    hidden right-to-left characters, programs with a harmless name,
 *    programs inside ZIP archives, Office macros, disk images, web pages,
 *    encrypted archives - and no warning for ordinary documents
 *  - link helpers of render.js: plain-text addresses (end punctuation,
 *    brackets, "www." and e-mail addresses), the host a link text shows,
 *    addresses with a hidden user name, the status bar description
 *  - OpenPGP (pgp.js): keys, detached signatures, encryption with
 *    signatures, wrong keys, backups with a passphrase, Autocrypt headers
 *    and the Web Key Directory address (test vector of the specification)
 *  - S/MIME (smime.js): .p12 import, signing, encryption, a changed
 *    message, certificates of an unknown authority
 *  - the key store (keystore.js): rules for keys of other people
 *  - whole messages (mailcrypt.js + mimecrypt.js): plan for the message
 *    window, signed / encrypted / both, with OpenPGP and S/MIME, read back
 *    with the protected subject, attachments and the signature state
 *  - Autocrypt learning, store settings and the new texts
 * The dialogs, the reading pane and the message window are tested
 * end-to-end; GnuPG and OpenSSL interoperability was checked by hand.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { simpleParser } = require('mailparser');
const MailComposer = require('nodemailer/lib/mail-composer');
const forge = require('node-forge');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-330-'));
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => userData }, safeStorage: { isEncryptionAvailable: () => false }, shell: {} };
  return origLoad.call(this, request, parent, isMain);
};
const store = require('../src/main/store');
const keystore = require('../src/main/keystore');
const mailcrypt = require('../src/main/mailcrypt');
Module._load = origLoad;
const attachrisk = require('../src/main/attachrisk');
const pgp = require('../src/main/pgp');
const smime = require('../src/main/smime');
const mimecrypt = require('../src/main/mimecrypt');
const i18n = require('../src/shared/i18n');

test.after(() => { fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** A ZIP file with empty entries of the given names (stored, no data). */
function zipWith(names, { encrypted = false } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const name of names) {
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(encrypted ? 1 : 0, 6);
    local.writeUInt16LE(n.length, 26);
    locals.push(local, n);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(encrypted ? 1 : 0, 8);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, n);
    offset += 30 + n.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** A small certificate authority and certificates made with it (RSA). */
function makeCa() {
  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 86400000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 86400000);
  const attrs = [{ name: 'commonName', value: 'MailSpace Test CA' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([{ name: 'basicConstraints', cA: true }, { name: 'keyUsage', keyCertSign: true, cRLSign: true }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { keys, cert };
}
function makeUser(ca, name, email, serial) {
  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serial;
  cert.validity.notBefore = new Date(Date.now() - 86400000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 86400000);
  cert.setSubject([{ name: 'commonName', value: name }, { name: 'emailAddress', value: email }]);
  cert.setIssuer(ca.cert.subject.attributes);
  cert.setExtensions([
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', emailProtection: true },
    { name: 'subjectAltName', altNames: [{ type: 1, value: email }] }
  ]);
  cert.sign(ca.keys.privateKey, forge.md.sha256.create());
  return { keys, cert, pem: forge.pki.certificateToPem(cert) };
}
function p12Of(user, ca, password) {
  const asn1 = forge.pkcs12.toPkcs12Asn1(user.keys.privateKey, [user.cert, ca.cert], password, { algorithm: 'aes256' });
  return Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary');
}

/** An outgoing message as Nodemailer builds it. */
function build(fields) {
  return new MailComposer({ keepBcc: true, ...fields }).compile().build();
}

let annaId;
let bobId;
function setupAccounts() {
  if (annaId) return;
  store.saveAccount({ id: 'anna', name: 'Anna Example', email: 'anna@example.org', type: 'imap', imap: { host: 'x', port: 993, secure: true }, smtp: { host: 'x', port: 465, secure: true }, username: 'anna' }, 'pw');
  store.saveAccount({ id: 'bob', name: 'Bob Example', email: 'bob@example.net', type: 'imap', imap: { host: 'y', port: 993, secure: true }, smtp: { host: 'y', port: 465, secure: true }, username: 'bob' }, 'pw');
  const accounts = store.listAccounts();
  annaId = accounts.find((a) => a.email === 'anna@example.org').id;
  bobId = accounts.find((a) => a.email === 'bob@example.net').id;
}

/* ------------------------------------------------------------------ */
/* Dangerous attachments                                               */
/* ------------------------------------------------------------------ */

test('attachments: programs and disguised programs are dangerous', () => {
  const plain = Buffer.from('hello');
  assert.deepStrictEqual(attachrisk.assess('setup.exe', plain), { level: 'danger', reason: 'executable', detail: 'exe' });
  for (const name of ['run.bat', 'a.js', 'link.lnk', 'x.scr', 'b.vbs', 'c.ps1', 'd.msi', 'e.hta', 'f.jar']) {
    assert.strictEqual(attachrisk.assess(name, plain)?.level, 'danger', name);
  }
  assert.strictEqual(attachrisk.assess('Rechnung.pdf.exe', plain).reason, 'doubleExt');
  assert.strictEqual(attachrisk.assess('Rechnung.pdf          .exe', plain).reason, 'doubleExt');
  // U+202E turns "Rechnung\u202Efdp.exe" into "Rechnungexe.pdf" on screen.
  assert.strictEqual(attachrisk.assess('Rechnung\u202Efdp.exe', plain).reason, 'bidi');
  // Program code behind a harmless name or content type.
  assert.strictEqual(attachrisk.assess('photo.jpg', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)])).reason, 'disguised');
  assert.strictEqual(attachrisk.assess('doc.pdf', Buffer.from('\x7fELF\x02\x01\x01', 'latin1')).reason, 'disguised');
  assert.strictEqual(attachrisk.assess('data.bin', plain, 'application/x-msdownload').reason, 'disguised');
  // Programs inside archives.
  const zipped = attachrisk.assess('invoice.zip', zipWith(['readme.txt', 'docs/invoice.pdf.exe']));
  assert.deepStrictEqual(zipped, { level: 'danger', reason: 'archiveExec', detail: 'invoice.pdf.exe' });
  assert.deepStrictEqual(attachrisk.zipEntries(zipWith(['a.txt', 'b/c.doc'])), { names: ['a.txt', 'b/c.doc'], encrypted: false });
  assert.strictEqual(attachrisk.zipEntries(Buffer.from('no zip')), null);
});

test('attachments: macros, containers, pages and locked archives get a warning', () => {
  const plain = Buffer.from('x');
  assert.deepStrictEqual(attachrisk.assess('budget.xlsm', plain), { level: 'warn', reason: 'macro' });
  assert.strictEqual(attachrisk.assess('report.docx', zipWith(['[Content_Types].xml', 'word/vbaProject.bin'])).reason, 'macro');
  assert.strictEqual(attachrisk.assess('report.docx', zipWith(['[Content_Types].xml', 'word/document.xml'])), null);
  // Legacy Office file (OLE) with a VBA project: the stream name is UTF-16.
  const ole = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(100), Buffer.from('_VBA_PROJECT', 'utf16le'), Buffer.alloc(20)]);
  assert.strictEqual(attachrisk.assess('old.doc', ole).reason, 'macro');
  assert.strictEqual(attachrisk.assess('old.doc', Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(200)])), null);
  assert.deepStrictEqual(attachrisk.assess('disk.iso', plain), { level: 'warn', reason: 'container', detail: 'iso' });
  assert.strictEqual(attachrisk.assess('login.html', plain).reason, 'page');
  assert.strictEqual(attachrisk.assess('logo.svg', plain).reason, 'page');
  assert.strictEqual(attachrisk.assess('secret.zip', zipWith(['a.pdf'], { encrypted: true })).reason, 'encryptedArchive');
});

test('attachments: ordinary files stay quiet', () => {
  for (const [name, content] of [
    ['photo.jpg', Buffer.from('ffd8ffe000104a464946', 'hex')],
    ['paper.pdf', Buffer.from('%PDF-1.7\n')],
    ['notes.txt', Buffer.from('Hello')],
    ['table.xlsx', zipWith(['[Content_Types].xml', 'xl/workbook.xml'])],
    ['archive.zip', zipWith(['a.txt', 'b.png'])],
    ['cert.crt', Buffer.from('-----BEGIN CERTIFICATE-----')],
    ['key.asc', Buffer.from('-----BEGIN PGP PUBLIC KEY BLOCK-----')],
    ['mail.pst', Buffer.from('!BDN')],
    ['scan.tmp', Buffer.from('x')]
  ]) {
    assert.strictEqual(attachrisk.assess(name, content), null, name);
  }
});

test('attachments: files saved from a message are marked as downloaded', () => {
  // Only Windows (Zone.Identifier) and macOS (quarantine) have such a mark;
  // elsewhere the call must simply do nothing.
  const file = path.join(userData, 'saved.exe');
  fs.writeFileSync(file, 'x');
  assert.doesNotThrow(() => attachrisk.markDownloaded(file));
  assert.doesNotThrow(() => attachrisk.markDownloaded(path.join(userData, 'missing.exe')));
});

/* ------------------------------------------------------------------ */
/* Link helpers                                                        */
/* ------------------------------------------------------------------ */

test('render.js: addresses in plain text and the link status bar', () => {
  require('../src/renderer/render.js');
  const R = globalThis.MailRender;
  // End punctuation and unbalanced brackets are not part of an address.
  assert.strictEqual(R.trimLink('https://example.org/a.'), 'https://example.org/a');
  assert.strictEqual(R.trimLink('https://example.org/a),'), 'https://example.org/a');
  assert.strictEqual(R.trimLink('https://en.wikipedia.org/wiki/Mail_(software)'), 'https://en.wikipedia.org/wiki/Mail_(software)');
  assert.strictEqual(R.trimLink('www.example.org!?'), 'www.example.org');
  assert.strictEqual(R.linkTarget('www.example.org/x'), 'https://www.example.org/x');
  assert.strictEqual(R.linkTarget('http://example.org'), 'http://example.org');
  assert.strictEqual(R.linkTarget('max@example.org'), 'mailto:max@example.org');
  assert.strictEqual(R.linkTarget('https://localhost'), '');
  assert.strictEqual(R.linkTarget('https://'), '');

  // The host a link text shows: the whole text, or one address in a sentence.
  assert.strictEqual(R.shownHost('www.bank.example'), 'www.bank.example');
  assert.strictEqual(R.shownHost('Log in at https://www.bank.example/login now'), 'www.bank.example');
  assert.strictEqual(R.shownHost('Visit https://a.example or https://b.example'), '');
  assert.strictEqual(R.shownHost('Click here'), '');
  const a = (text) => ({ textContent: text });
  assert.strictEqual(R.linkWarning(a('www.bank.example'), 'https://evil.example/'), 'mismatch');
  assert.strictEqual(R.linkWarning(a('Click here'), 'https://www.bank.example@evil.example/'), 'userinfo');
  assert.strictEqual(R.linkWarning(a('www.bank.example'), 'https://login.bank.example/x'), '');

  // What the status bar shows for the address under the mouse.
  assert.deepStrictEqual(R.describeLink('https://shop.example/cart?x=1'), { target: 'https://shop.example/cart?x=1', host: 'shop.example', reason: '', shown: '' });
  assert.deepStrictEqual(R.describeLink('mailto:max%40example.org?subject=Hi'), { target: 'mailto:max%40example.org?subject=Hi', host: 'max@example.org', reason: '', shown: '' });
  const warn = 'mailspace-warn:?' + new URLSearchParams({ url: 'https://evil.example/', reason: 'mismatch', shown: 'bank.example' });
  assert.deepStrictEqual(R.describeLink(warn), { target: 'https://evil.example/', host: 'evil.example', reason: 'mismatch', shown: 'bank.example' });
  assert.strictEqual(R.describeLink(''), null);
  assert.strictEqual(R.describeLink('javascript:alert(1)'), null);
  assert.strictEqual(R.formatFingerprint('0123456789abcdef0123456789ABCDEF01234567'), '0123 4567 89AB CDEF 0123 4567 89AB CDEF 0123 4567');
});

test('render.js: security chips of a message', () => {
  const R = globalThis.MailRender;
  const t = (k, v) => k + (v ? JSON.stringify(v) : '');
  assert.deepStrictEqual(R.securityInfo({}, t), { chips: [], error: '' });
  const good = R.securityInfo({ security: { encrypted: 'pgp', signature: { type: 'pgp', status: 'good', fromMatch: true, verified: true, emails: ['bob@example.net'], label: 'Bob' } } }, t);
  assert.deepStrictEqual(good.chips.map((c) => c.cls), ['enc', 'good']);
  const other = R.securityInfo({ security: { signature: { type: 'pgp', status: 'good', fromMatch: false, emails: ['eve@example.com'], label: 'Eve' } } }, t);
  assert.strictEqual(other.chips[0].cls, 'warn');
  const bad = R.securityInfo({ security: { signature: { type: 'smime', status: 'bad', emails: [] } } }, t);
  assert.strictEqual(bad.chips[0].cls, 'bad');
  const locked = R.securityInfo({ security: { encrypted: 'pgp', error: 'noKey' } }, t);
  assert.match(locked.error, /secNoKey/);
});

/* ------------------------------------------------------------------ */
/* OpenPGP                                                             */
/* ------------------------------------------------------------------ */

test('OpenPGP: keys, signatures, encryption and backups', async () => {
  const anna = await pgp.generate('Anna Example', ['anna@example.org']);
  const bob = await pgp.generate('Bob Example', ['bob@example.net', 'bob@example.com']);
  assert.match(anna.info.fingerprint, /^[0-9a-f]{40}$/);
  assert.deepStrictEqual(anna.info.emails, ['anna@example.org']);
  assert.deepStrictEqual(bob.info.emails, ['bob@example.net', 'bob@example.com']);
  assert.strictEqual(anna.info.canEncrypt, true);
  assert.ok(Date.parse(anna.info.expires) > Date.now() + 2 * 365 * 86400000);

  const data = Buffer.from('Hello Bob, ümlauts!\r\n');
  const sig = await pgp.signDetached(data, anna.secretKey);
  assert.match(sig.signature, /BEGIN PGP SIGNATURE/);
  assert.match(sig.micalg, /^pgp-sha(256|512)$/);
  const ok = await pgp.verifyDetached(data, sig.signature, [anna.publicKey]);
  assert.strictEqual(ok[0].valid, true);
  assert.strictEqual(ok[0].fingerprint, anna.info.fingerprint);
  const changed = await pgp.verifyDetached(Buffer.from('Hello Bob, ümlauts?\r\n'), sig.signature, [anna.publicKey]);
  assert.strictEqual(changed[0].valid, false);
  const unknown = await pgp.verifyDetached(data, sig.signature, [bob.publicKey]);
  assert.strictEqual(unknown[0].valid, null);

  const armored = await pgp.encrypt(data, [anna.publicKey, bob.publicKey], anna.secretKey);
  const opened = await pgp.decrypt(armored, [bob.secretKey], [anna.publicKey]);
  assert.strictEqual(Buffer.from(opened.data).toString(), data.toString());
  assert.strictEqual(opened.signatures[0].valid, true);
  const eve = await pgp.generate('Eve', ['eve@example.com']);
  await assert.rejects(pgp.decrypt(armored, [eve.secretKey], []), (err) => err.code === 'PGP_NO_KEY');

  // Backups need the passphrase again.
  const backup = await pgp.backup(anna.secretKey, 'correct horse');
  const keys = await pgp.readKeys(Buffer.from(backup));
  await assert.rejects(pgp.unlockSecret(keys[0], 'wrong one'), (err) => err.code === 'PGP_PASSPHRASE');
  const unlocked = await pgp.unlockSecret(keys[0], 'correct horse');
  assert.strictEqual(unlocked.info.fingerprint, anna.info.fingerprint);
  await assert.rejects(pgp.backup(anna.secretKey, 'short'), (err) => err.code === 'PGP_PASSPHRASE_SHORT');
});

test('OpenPGP: Autocrypt header and Web Key Directory', async () => {
  const anna = await pgp.generate('Anna Example', ['anna@example.org', 'a@example.com']);
  const header = await pgp.autocryptHeader('Anna@Example.org', anna.publicKey);
  assert.match(header, /^addr=anna@example\.org; prefer-encrypt=mutual; keydata=\r\n /);
  assert.ok(header.split('\r\n').every((line) => line.length <= 78));
  const parsed = pgp.parseAutocrypt(header);
  assert.strictEqual(parsed.addr, 'anna@example.org');
  assert.strictEqual(parsed.preferEncrypt, 'mutual');
  const [key] = await pgp.readKeys(parsed.keydata);
  const info = await pgp.describe(key);
  assert.strictEqual(info.fingerprint, anna.info.fingerprint);
  // The minimal key holds only the address of the header.
  assert.deepStrictEqual(info.emails, ['anna@example.org']);
  assert.strictEqual(pgp.parseAutocrypt('addr=x@example.org; critical=1; keydata=AAAA'), null);
  // Attributes starting with "_" are optional and ignored.
  assert.strictEqual(pgp.parseAutocrypt('addr=x@example.org; _extra=1; keydata=AAAA').addr, 'x@example.org');

  // Test vector of draft-koch-openpgp-webkey-service.
  assert.strictEqual(pgp.zbase32(crypto.createHash('sha1').update('joe.doe').digest()), 'iy9q119eutrkn8s1mk4r39qejnbu3n5q');
  const urls = pgp.wkdUrls('Joe.Doe@Example.ORG');
  assert.deepStrictEqual(urls, [
    'https://openpgpkey.example.org/.well-known/openpgpkey/example.org/hu/iy9q119eutrkn8s1mk4r39qejnbu3n5q?l=Joe.Doe',
    'https://example.org/.well-known/openpgpkey/hu/iy9q119eutrkn8s1mk4r39qejnbu3n5q?l=Joe.Doe'
  ]);
  assert.deepStrictEqual(pgp.wkdUrls('nonsense'), []);
});

/* ------------------------------------------------------------------ */
/* S/MIME                                                              */
/* ------------------------------------------------------------------ */

let pki;
function getPki() {
  if (!pki) {
    const ca = makeCa();
    pki = { ca, anna: makeUser(ca, 'Anna Example', 'anna@example.org', '02'), bob: makeUser(ca, 'Bob Example', 'bob@example.net', '03') };
  }
  return pki;
}

test('S/MIME: .p12 import, signing, encryption and trust', () => {
  const { ca, anna, bob } = getPki();
  const p12 = p12Of(anna, ca, 'pw123');
  assert.throws(() => smime.importP12(p12, 'wrong'), (err) => err.code === 'SMIME_PASSWORD');
  assert.throws(() => smime.importP12(Buffer.from('not a p12'), 'x'), (err) => err.code === 'SMIME_P12');
  const own = smime.importP12(p12, 'pw123');
  assert.deepStrictEqual(own.info.emails, ['anna@example.org']);
  assert.match(own.keyPem, /BEGIN PRIVATE KEY/);
  assert.strictEqual(own.chain.length, 1);

  const content = Buffer.from('Content-Type: text/plain\r\n\r\nSigned text\r\n');
  const der = smime.sign(content, own.keyPem, own.certPem, own.chain);
  const caPem = forge.pki.certificateToPem(ca.cert);
  const untrusted = smime.verify(der, content);
  assert.strictEqual(untrusted.status, 'good');
  assert.strictEqual(untrusted.trusted, false);
  assert.strictEqual(untrusted.reason, 'untrusted');
  const trusted = smime.verify(der, content, { extraRoots: [caPem] });
  assert.strictEqual(trusted.trusted, true);
  assert.ok(Math.abs(Date.parse(trusted.signedAt) - Date.now()) < 60000);
  const changed = smime.verify(der, Buffer.from('Content-Type: text/plain\r\n\r\nSigned text!\r\n'));
  assert.strictEqual(changed.status, 'bad');

  const enc = smime.encrypt(content, [own.certPem, bob.pem]);
  const bobKey = forge.pki.privateKeyToPem(bob.keys.privateKey);
  assert.strictEqual(smime.decrypt(enc, [{ keyPem: bobKey, certPem: bob.pem }]).toString(), content.toString());
  assert.strictEqual(smime.decrypt(enc, [{ keyPem: own.keyPem, certPem: own.certPem }]).toString(), content.toString());
  const eve = makeUser(ca, 'Eve', 'eve@example.com', '04');
  assert.throws(() => smime.decrypt(enc, [{ keyPem: forge.pki.privateKeyToPem(eve.keys.privateKey), certPem: eve.pem }]), (err) => err.code === 'SMIME_NO_KEY');
  assert.deepStrictEqual(smime.certInfo(bob.pem).emails, ['bob@example.net']);
});

/* ------------------------------------------------------------------ */
/* Key store                                                           */
/* ------------------------------------------------------------------ */

test('key store: keys of other people are replaced only when that is safe', () => {
  const email = 'Carol@Example.org';
  assert.strictEqual(keystore.setPeer(email, 'pgp', { publicKey: 'A', fingerprint: 'AAAA', source: 'autocrypt', seen: '2026-03-01T00:00:00Z' }), true);
  assert.strictEqual(keystore.peer('carol@example.org').pgp.fingerprint, 'aaaa');
  // An older message must not bring back an older key.
  assert.strictEqual(keystore.setPeer(email, 'pgp', { publicKey: 'B', fingerprint: 'BBBB', source: 'autocrypt', seen: '2026-02-01T00:00:00Z' }), false);
  // A newer one may.
  assert.strictEqual(keystore.setPeer(email, 'pgp', { publicKey: 'B', fingerprint: 'BBBB', source: 'autocrypt', seen: '2026-04-01T00:00:00Z' }), true);
  // The same key only refreshes its dates.
  assert.strictEqual(keystore.setPeer(email, 'pgp', { publicKey: 'B', fingerprint: 'bbbb', source: 'wkd', seen: '2026-05-01T00:00:00Z' }), true);
  assert.strictEqual(keystore.peer(email).pgp.source, 'autocrypt');
  // A verified key is replaced only by an import.
  keystore.setVerified(email, 'pgp', true);
  assert.strictEqual(keystore.setPeer(email, 'pgp', { publicKey: 'C', fingerprint: 'CCCC', source: 'autocrypt', seen: '2026-06-01T00:00:00Z' }), false);
  assert.strictEqual(keystore.setPeer(email, 'pgp', { publicKey: 'C', fingerprint: 'CCCC', source: 'wkd' }), false);
  assert.strictEqual(keystore.setPeer(email, 'pgp', { publicKey: 'C', fingerprint: 'CCCC', source: 'import' }), true);
  assert.strictEqual(keystore.peer(email).pgp.verified, false);
  keystore.removePeer(email, 'pgp');
  assert.deepStrictEqual(keystore.peer(email), {});
  assert.strictEqual(keystore.setPeer('not an address', 'pgp', { fingerprint: 'x' }), false);

  // The file is private to the user.
  const file = path.join(userData, 'keys.json');
  assert.ok(fs.existsSync(file));
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o077, 0);
});

/* ------------------------------------------------------------------ */
/* Whole messages                                                      */
/* ------------------------------------------------------------------ */

test('messages: OpenPGP signed, encrypted and both, read back', async () => {
  setupAccounts();
  const annaKey = await mailcrypt.generatePgp(annaId);
  const bobKey = await mailcrypt.generatePgp(bobId);
  assert.strictEqual(annaKey.type, 'pgp');
  assert.strictEqual(mailcrypt.overview(annaId).own.length, 1);
  assert.strictEqual(mailcrypt.overview(annaId).own[0].active, true);

  // Before Bob's key is known only signing is possible.
  let p = await mailcrypt.plan(annaId, ['bob@example.net']);
  assert.strictEqual(p.encryptMethod, null);
  assert.deepStrictEqual(p.pgp.missing, ['bob@example.net']);
  assert.strictEqual(p.signMethod, 'pgp');
  const exported = mailcrypt.exportPublic(bobKey.id);
  assert.match(exported.name, /^bob@example\.net-[0-9A-F]{8}\.asc$/);
  const imported = await mailcrypt.importPeerData(Buffer.from(exported.data));
  assert.deepStrictEqual(imported.map((r) => r.email), ['bob@example.net']);
  p = await mailcrypt.plan(annaId, ['bob@example.net', 'anna@example.org']);
  assert.strictEqual(p.encryptMethod, 'pgp');
  await assert.rejects(mailcrypt.importPeerData(Buffer.from('nothing here')), (err) => err.code === 'NO_KEYS_FOUND');

  const raw = await build({
    from: { name: 'Anna Example', address: 'anna@example.org' }, to: 'bob@example.net', bcc: 'hidden@example.com',
    subject: 'Secret plans äöü', text: 'Hello Bob, ümlaut!\n', html: '<p>Hello <b>Bob</b></p>',
    attachments: [{ filename: 'plan.txt', content: 'Attachment text' }]
  });
  for (const security of [{ sign: true }, { encrypt: true }, { sign: true, encrypt: true }]) {
    const out = await mailcrypt.protect(annaId, raw, security, ['bob@example.net', 'hidden@example.com'].slice(0, 1));
    const s = out.toString('latin1');
    if (security.encrypt) {
      assert.match(s, /multipart\/encrypted;\s+protocol="application\/pgp-encrypted"/);
      assert.doesNotMatch(s, /Hello Bob/);
    } else {
      assert.match(s, /multipart\/signed;[\s\S]*protocol="application\/pgp-signature"/);
    }
    const back = await mailcrypt.unwrap(out, { from: 'anna@example.org' });
    const parsed = await simpleParser(back.raw);
    assert.strictEqual(parsed.subject, 'Secret plans äöü', JSON.stringify(security));
    assert.strictEqual(parsed.text.trim(), 'Hello Bob, ümlaut!');
    assert.deepStrictEqual(parsed.attachments.map((a) => a.filename), ['plan.txt']);
    assert.strictEqual(back.security.encrypted, security.encrypt ? 'pgp' : null);
    if (security.sign) {
      assert.strictEqual(back.security.signature.status, 'good');
      assert.strictEqual(back.security.signature.fromMatch, true);
    } else {
      assert.strictEqual(back.security.signature, null);
    }
  }

  // A changed signed message.
  const signed = (await mailcrypt.protect(annaId, raw, { sign: true }, ['bob@example.net'])).toString('latin1');
  const tampered = Buffer.from(signed.replace('Hello Bob, =C3=BCmlaut!', 'Hello Bob, =C3=BCmlaut?').replace('Hello Bob, ümlaut!', 'Hello Bob, ümlaut?'), 'latin1');
  assert.notStrictEqual(tampered.toString('latin1'), signed);
  const t = await mailcrypt.unwrap(tampered, { from: 'anna@example.org' });
  assert.strictEqual(t.security.signature.status, 'bad');
  // Signed by someone else than the sender.
  const other = await mailcrypt.unwrap(Buffer.from(signed, 'latin1'), { from: 'mallory@example.com' });
  assert.strictEqual(other.security.signature.fromMatch, false);
  // Not protected at all.
  assert.strictEqual((await mailcrypt.unwrap(raw, {})).security, null);
});

test('messages: hidden subject and keys a recipient does not have', async () => {
  setupAccounts();
  store.saveSettings({ ...store.getSettings(), protectSubject: true });
  try {
    const raw = await build({ from: 'anna@example.org', to: 'bob@example.net', subject: 'Salary', text: 'Body' });
    const out = await mailcrypt.protect(annaId, raw, { encrypt: true }, ['bob@example.net']);
    const outer = mimecrypt.split(out.toString('latin1'));
    assert.strictEqual(mimecrypt.value(mimecrypt.headers(outer.head), 'subject'), '...');
    const back = await simpleParser((await mailcrypt.unwrap(out, { from: 'anna@example.org' })).raw);
    assert.strictEqual(back.subject, 'Salary');
  } finally {
    store.saveSettings({ ...store.getSettings(), protectSubject: false });
  }
  const raw = await build({ from: 'anna@example.org', to: 'zoe@example.com', subject: 'x', text: 'y' });
  await assert.rejects(mailcrypt.protect(annaId, raw, { encrypt: true }, ['zoe@example.com']),
    (err) => err.code === 'CRYPTO_MISSING_KEYS' && err.vars.list === 'zoe@example.com');
  // Drafts are encrypted for the own key only.
  const draft = await mailcrypt.protect(annaId, raw, { encrypt: true }, ['zoe@example.com'], { draft: true });
  const read = await mailcrypt.unwrap(draft, {});
  assert.strictEqual(read.security.encrypted, 'pgp');
  // Nothing chosen: unchanged.
  assert.strictEqual(await mailcrypt.protect(annaId, raw, {}, ['zoe@example.com']), raw);
});

test('messages: S/MIME with the own certificate', async () => {
  setupAccounts();
  const { ca, anna, bob } = getPki();
  const file = path.join(userData, 'anna.p12');
  fs.writeFileSync(file, p12Of(anna, ca, 'pw123'));
  assert.throws(() => mailcrypt.importOwnSmime(annaId, file, 'nope'), (err) => err.code === 'SMIME_PASSWORD');
  const own = mailcrypt.importOwnSmime(annaId, file, 'pw123');
  assert.strictEqual(own.type, 'smime');
  keystore.setAccountPrefs(annaId, { method: 'smime' });
  await mailcrypt.importPeerData(Buffer.from(bob.pem));
  const p = await mailcrypt.plan(annaId, ['bob@example.net']);
  assert.strictEqual(p.encryptMethod, 'smime');
  assert.strictEqual(p.signMethod, 'smime');

  const raw = await build({ from: 'anna@example.org', to: 'bob@example.net', subject: 'Contract', text: 'Please sign.', attachments: [{ filename: 'c.txt', content: 'C' }] });
  const signed = await mailcrypt.protect(annaId, raw, { sign: true }, ['bob@example.net']);
  assert.match(signed.toString('latin1'), /protocol="application\/pkcs7-signature"/);
  const s = await mailcrypt.unwrap(signed, { from: 'anna@example.org' });
  assert.strictEqual(s.security.signature.type, 'smime');
  assert.strictEqual(s.security.signature.status, 'good');
  assert.strictEqual(s.security.signature.trusted, false); // test authority is unknown
  const both = await mailcrypt.protect(annaId, raw, { sign: true, encrypt: true }, ['bob@example.net']);
  assert.match(both.toString('latin1'), /application\/pkcs7-mime;[\s\S]*smime-type=enveloped-data/);
  const b = await mailcrypt.unwrap(both, { from: 'anna@example.org' });
  assert.strictEqual(b.security.encrypted, 'smime');
  assert.strictEqual(b.security.signature.status, 'good');
  const parsed = await simpleParser(b.raw);
  assert.strictEqual(parsed.subject, 'Contract');
  assert.deepStrictEqual(parsed.attachments.map((a) => a.filename), ['c.txt']);

  // Backup as a new .p12 that can be read again.
  const backup = await mailcrypt.exportSecret(own.id, 'backup-pass');
  assert.strictEqual(smime.importP12(backup.data, 'backup-pass').info.fingerprint, own.fingerprint);
  keystore.setAccountPrefs(annaId, { method: 'pgp' });
});

test('Autocrypt: keys are learned from the sender only', async () => {
  setupAccounts();
  const dave = await pgp.generate('Dave', ['dave@example.com']);
  const header = await pgp.autocryptHeader('dave@example.com', dave.publicKey);
  assert.strictEqual(await mailcrypt.learnAutocrypt(header, 'someone@example.com', '2026-01-01T00:00:00Z'), false);
  assert.strictEqual(await mailcrypt.learnAutocrypt(header, 'dave@example.com', '2026-01-01T00:00:00Z'), true);
  assert.strictEqual(keystore.peer('dave@example.com').pgp.source, 'autocrypt');
  assert.strictEqual(keystore.peer('dave@example.com').pgp.fingerprint, dave.info.fingerprint);
  // Never for the own addresses.
  const own = await mailcrypt.autocryptFor(annaId, 'anna@example.org');
  assert.match(own, /^addr=anna@example\.org;/);
  assert.strictEqual(await mailcrypt.learnAutocrypt(own, 'anna@example.org', '2026-01-01T00:00:00Z'), false);
  // Switched off in the settings.
  store.saveSettings({ ...store.getSettings(), autocrypt: false });
  const erin = await pgp.generate('Erin', ['erin@example.com']);
  assert.strictEqual(await mailcrypt.learnAutocrypt(await pgp.autocryptHeader('erin@example.com', erin.publicKey), 'erin@example.com', ''), false);
  assert.strictEqual(await mailcrypt.autocryptFor(annaId, 'anna@example.org'), '');
  store.saveSettings({ ...store.getSettings(), autocrypt: true });
});

/* ------------------------------------------------------------------ */
/* Settings and texts                                                  */
/* ------------------------------------------------------------------ */

test('settings: encryption options have safe defaults', () => {
  const s = store.getSettings();
  assert.strictEqual(s.autocrypt, true);
  assert.strictEqual(s.wkdLookup, true);
  assert.strictEqual(s.keyserverLookup, false);
  assert.strictEqual(s.protectSubject, false);
  store.saveSettings({ ...s, keyserverLookup: true, wkdLookup: false, protectSubject: 'yes' });
  assert.strictEqual(store.getSettings().keyserverLookup, true);
  assert.strictEqual(store.getSettings().wkdLookup, false);
  assert.strictEqual(store.getSettings().protectSubject, false); // only a real true counts
  store.saveSettings({ ...store.getSettings(), keyserverLookup: false, wkdLookup: true });
});

test('texts: new keys exist in all languages with the same placeholders', () => {
  const keys = ['encryption', 'encryptionKeys', 'secSigned', 'secSignedVerified', 'secSignatureUnknown', 'secNoKey', 'cryptoMissing',
    'cryptoMissingAsk', 'cryptoWillEncrypt', 'keyAttached', 'removeOwnKeyConfirm', 'riskExecutable', 'riskArchiveExec', 'riskMore',
    'riskSaveTitleDanger', 'linkStatusMismatch', 'linkStatusUserinfo', 'linkWarnUserinfo', 'wrongPassword', 'keySource_wkd',
    'cryptoEncrypt_auto', 'errSmimePassword', 'errNoKeysFound', 'encryptTip', 'signTip', 'sigMarkVerified', 'sigMarkTrusted'];
  const placeholders = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
  for (const [lang, strings] of Object.entries(i18n.STRINGS)) {
    for (const k of keys) {
      assert.ok(strings[k], `${lang}.${k}`);
      assert.strictEqual(placeholders(strings[k]), placeholders(i18n.STRINGS.en[k]), `${lang}.${k}`);
    }
  }
  for (const code of ['PGP_NO_KEY', 'SMIME_PASSWORD', 'CRYPTO_MISSING_KEYS', 'NO_KEYS_FOUND']) {
    assert.ok(i18n.STRINGS.en[i18n.ERROR_TEXTS[code]], code);
  }
});
