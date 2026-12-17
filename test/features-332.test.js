'use strict';
/**
 * Tests for version 3.3.2:
 *  - update files: the Windows installer and the portable program have
 *    names without spaces, so that the names electron-updater reads in
 *    latest.yml are the names of the files on the release page
 *  - PST export (pstndb.js, pstltp.js, pstwrite.js): a written Outlook
 *    data file has correct checksums, and pst-extractor (the reader of the
 *    PST import) reads its folders, messages, flags and attachments back
 *  - two-way contact synchronisation (contacts-remote.js): merging into a
 *    server's vCard keeps unknown fields; Google People API and Microsoft
 *    Graph against an in-memory server: first synchronisation, changes on
 *    both sides, deletions, conflicts, protection against mass deletion
 *  - menu entries end with exactly one "…"
 *  - the new translations exist in every language
 *
 * Nothing here needs a network: fetch is replaced by in-memory servers.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-332-'));
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => userData }, safeStorage: { isEncryptionAvailable: () => false }, shell: {} };
  return origLoad.call(this, request, parent, isMain);
};
const contacts = require('../src/main/contacts');
const remote = require('../src/main/contacts-remote');
const { menuTemplate } = require('../src/main/menu');
Module._load = origLoad;
const ndb = require('../src/main/pstndb');
const { PstExport } = require('../src/main/pstwrite');
const pst = require('../src/main/pst');
const i18n = require('../src/shared/i18n');
const { simpleParser } = require('mailparser');

test.after(() => fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

/* ------------------------------------------------------------------ */
/* Update file names                                                   */
/* ------------------------------------------------------------------ */

test('update: Windows artifacts have names without spaces', () => {
  const yml = fs.readFileSync(path.join(__dirname, '..', 'electron-builder.yml'), 'utf8');
  const names = [...yml.matchAll(/artifactName:\s*(\S.*)$/gm)].map((m) => m[1].trim());
  assert.ok(names.length >= 2, 'nsis and portable name their files');
  for (const n of names) assert.ok(!/\s/.test(n), n);
  const product = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).build?.productName || 'MailSpace';
  assert.ok(!/\s/.test(product));
});

/* ------------------------------------------------------------------ */
/* PST export                                                          */
/* ------------------------------------------------------------------ */

/** Check every page and block of a written file (header, CRCs, signatures). */
function checkStructure(buf) {
  const info = ndb.readPst(buf);
  assert.ok(info.nodes.size > 20);
  // Header checksums.
  assert.strictEqual(buf.readUInt32LE(4), ndb.crc32(buf.subarray(8, 479)));
  assert.strictEqual(buf.readUInt32LE(524), ndb.crc32(buf.subarray(8, 524)));
  return info;
}

test('pst export: folders, messages, flags and attachments are read back', async () => {
  const file = path.join(userData, 'export.pst');
  const out = new PstExport(file, { storeName: 'Test' });
  const top = out.addFolder(null, 'Konto');
  const inbox = out.addFolder(top, 'Posteingang');
  const sub = out.addFolder(inbox, 'Unterordner');
  const big = Buffer.alloc(40000, 7);
  const raw = (i, extra = '') => Buffer.from([
    'From: "Anna Ä" <anna@example.org>', 'To: bob@example.org', 'Cc: carl@example.org',
    `Subject: Nachricht ${i} – Grüße`, `Message-ID: <m${i}@example.org>`, 'Date: Tue, 01 Dec 2026 10:00:00 +0000',
    'MIME-Version: 1.0', extra || 'Content-Type: text/plain; charset=utf-8', '', `Hallo ${i}, schöne Grüße.`, ''
  ].join('\r\n'));
  for (let i = 0; i < 70; i++) await out.addMessage(inbox, raw(i), { seen: i % 2 === 0, flagged: i === 3 });
  const withFile = Buffer.from([
    'From: anna@example.org', 'To: bob@example.org', 'Subject: Anhang', 'Message-ID: <att@example.org>',
    'Date: Tue, 01 Dec 2026 11:00:00 +0000', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b"', '',
    '--b', 'Content-Type: text/html; charset=utf-8', '', '<p>Mit <b>Anhang</b></p>',
    '--b', 'Content-Type: application/octet-stream; name="daten.bin"', 'Content-Disposition: attachment; filename="daten.bin"',
    'Content-Transfer-Encoding: base64', '', big.toString('base64').replace(/.{76}/g, '$&\r\n'), '--b--', ''
  ].join('\r\n'));
  await out.addMessage(sub, withFile, { seen: true });
  await out.finish();

  const buf = fs.readFileSync(file);
  checkStructure(buf);

  const p = pst.open(file);
  try {
    const info = pst.listFolders(p);
    // The import leaves out a single folder that wraps all others (the
    // account's folder of an account export), as it does for Outlook's own.
    const byPath = new Map(info.folders.map((f) => [f.path.join('/').replace(/^Konto\//, ''), f]));
    assert.ok(byPath.has('Posteingang'), [...byPath.keys()].join(', '));
    assert.ok(byPath.has('Posteingang/Unterordner'));
    const read = async (f) => {
      const r = pst.messagesOf(p, f.id);
      const all = [];
      for (let b; (b = await r.next(50)).length;) all.push(...b);
      assert.strictEqual(r.skipped(), 0);
      return all;
    };
    const msgs = await read(byPath.get('Posteingang'));
    assert.strictEqual(msgs.length, 70);
    const m3 = msgs.find((m) => m.messageId === '<m3@example.org>');
    assert.deepStrictEqual({ seen: m3.flags.seen, flagged: m3.flags.flagged }, { seen: false, flagged: true });
    const parsed = await simpleParser(m3.raw);
    assert.strictEqual(parsed.subject, 'Nachricht 3 – Grüße');
    assert.strictEqual(parsed.from.value[0].name, 'Anna Ä');
    assert.match(parsed.text, /schöne Grüße/);
    const [att] = await read(byPath.get('Posteingang/Unterordner'));
    const pa = await simpleParser(att.raw);
    assert.strictEqual(pa.attachments.length, 1);
    assert.strictEqual(pa.attachments[0].filename, 'daten.bin');
    assert.ok(pa.attachments[0].content.equals(big));
    assert.match(pa.html, /<b>Anhang<\/b>/);
  } finally {
    pst.close(p);
  }
});

test('pst export: the file is created for the user only; abort closes it', async () => {
  const file = path.join(userData, 'aborted.pst');
  const out = new PstExport(file, { storeName: 'Test' });
  out.addFolder(null, 'A');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  out.abort();
  // Closed: removing it works everywhere (on Windows only once it is closed).
  fs.rmSync(file);
  assert.ok(!fs.existsSync(file));
});

/* ------------------------------------------------------------------ */
/* Two-way contact synchronisation                                     */
/* ------------------------------------------------------------------ */

test('contacts: merging into the server vCard keeps fields MailSpace does not know', () => {
  const card = 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:abc\r\nFN:Alt\r\nEMAIL:alt@example.org\r\nX-SOCIALPROFILE:x\r\nitem1.TEL:1\r\nitem1.X-ABLABEL:Werk\r\nEND:VCARD\r\n';
  const merged = remote.mergeVCard(card, { name: 'Neu', emails: [{ type: 'home', value: 'neu@example.org' }], phones: [] });
  assert.match(merged, /FN:Neu/);
  assert.match(merged, /neu@example\.org/);
  assert.match(merged, /X-SOCIALPROFILE:x/);
  assert.match(merged, /UID:abc/);
  assert.doesNotMatch(merged, /alt@example\.org/);
  // Fingerprints ignore order-independent noise but see real changes.
  const a = { name: 'A', emails: [{ type: 'home', value: 'a@x.org' }] };
  assert.strictEqual(remote.fingerprint(a), remote.fingerprint({ ...a }));
  assert.notStrictEqual(remote.fingerprint(a), remote.fingerprint({ ...a, title: 'Dr.' }));
});

/** Replace fetch by a handler for the duration of `fn`. */
async function withFetch(handler, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const r = await handler(new URL(url), opts.method || 'GET', opts.body ? JSON.parse(opts.body) : null);
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status || 200, headers: { 'Content-Type': 'application/json' } });
  };
  try { return await fn(); } finally { globalThis.fetch = orig; }
}

/** A fresh, empty address book in its own directory. */
function freshBook(name) {
  const d = path.join(userData, name);
  fs.mkdirSync(d, { recursive: true });
  contacts.setDirectory(d);
  remote.setDirectory(path.join(d, 'links'));
}

const byMail = (address) => contacts.all().find((c) => c.emails.some((e) => e.value === address));

/** An in-memory Google People API. */
function fakeGoogle() {
  const people = new Map();
  let n = 0;
  // Server times run a little ahead of the local clock (a change on the
  // phone made after the one in MailSpace).
  let clock = Date.now();
  const tick = () => new Date(clock += 60000).toISOString();
  const put = (id, body) => {
    const p = { ...body, resourceName: id, etag: `e${++n}`, metadata: { sources: [{ type: 'CONTACT', updateTime: tick() }] } };
    people.set(id, p);
    return p;
  };
  const handler = (url, method, body) => {
    const p = url.pathname.replace(/^\/v1\//, '');
    if (method === 'GET' && p === 'people/me/connections') return { body: { connections: [...people.values()] } };
    if (method === 'POST' && p === 'people:createContact') return { body: put(`people/c${++n}`, body) };
    let m = p.match(/^(people\/c\d+):updateContact$/);
    if (method === 'PATCH' && m) {
      const old = people.get(m[1]);
      if (!old) return { status: 404, body: {} };
      if (body.etag !== old.etag) return { status: 400, body: { error: { message: 'etag mismatch' } } };
      const { etag, ...rest } = body;
      return { body: put(m[1], rest) };
    }
    m = p.match(/^(people\/c\d+):deleteContact$/);
    if (method === 'DELETE' && m) { people.delete(m[1]); return { body: {} }; }
    return { status: 404, body: {} };
  };
  return { people, put, handler, tick };
}

test('contacts: two-way synchronisation with Google', async () => {
  freshBook('google');
  const g = fakeGoogle();
  contacts.saveContact({ name: 'Alice Local', first: 'Alice', last: 'Local', emails: [{ type: 'work', value: 'alice@example.org' }] });
  contacts.collect([{ name: 'Collected', address: 'collected@example.org' }]);
  g.put('people/c100', { names: [{ displayName: 'Bob Server', givenName: 'Bob', familyName: 'Server' }], emailAddresses: [{ value: 'bob@example.org', type: 'home' }] });
  // Same address on both sides: linked, not duplicated.
  g.put('people/c101', { names: [{ displayName: 'Carol', givenName: 'Carol' }], emailAddresses: [{ value: 'carol@example.org' }], phoneNumbers: [{ value: '+49 1', type: 'mobile' }] });
  contacts.saveContact({ name: 'Carol', first: 'Carol', emails: [{ type: 'other', value: 'carol@example.org' }] });

  const adapter = remote.google(() => 'token', 'https://people.example/v1/');
  await withFetch(g.handler, async () => {
    let s = await remote.syncLink('acc-g', adapter);
    assert.strictEqual(s.pushed, 1, 'Alice goes to the server');
    assert.ok(byMail('bob@example.org'), 'Bob comes to MailSpace');
    assert.strictEqual(contacts.all().filter((c) => c.emails.some((e) => e.value === 'carol@example.org')).length, 1);
    assert.ok(byMail('carol@example.org').phones.some((x) => x.value === '+49 1'), 'Carol gets the phone number from the server');
    assert.ok(![...g.people.values()].some((p) => p.emailAddresses?.some((e) => e.value === 'collected@example.org')), 'collected addresses stay local');
    const alice = [...g.people.values()].find((p) => p.emailAddresses?.[0]?.value === 'alice@example.org');
    assert.strictEqual(alice.names[0].givenName, 'Alice');

    // Nothing changed: nothing happens.
    s = await remote.syncLink('acc-g', adapter);
    assert.deepStrictEqual(s, { pulled: 0, pushed: 0, deleted: 0, conflicts: 0 });

    // Changed in MailSpace -> server.
    contacts.saveContact({ ...byMail('alice@example.org'), title: 'Ärztin' });
    s = await remote.syncLink('acc-g', adapter);
    assert.strictEqual(s.pushed, 1);
    assert.strictEqual(g.people.get(alice.resourceName).organizations[0].title, 'Ärztin');

    // Changed on the phone -> MailSpace.
    const bob = g.people.get('people/c100');
    g.put('people/c100', { ...bob, names: [{ displayName: 'Bob Neu', givenName: 'Bob', familyName: 'Neu' }] });
    s = await remote.syncLink('acc-g', adapter);
    assert.strictEqual(s.pulled, 1);
    assert.strictEqual(byMail('bob@example.org').last, 'Neu');

    // Deleted in MailSpace -> deleted on the server; deleted on the phone -> deleted here.
    contacts.deleteContacts([byMail('alice@example.org').uid]);
    g.people.delete('people/c100');
    s = await remote.syncLink('acc-g', adapter);
    assert.ok(!g.people.has(alice.resourceName));
    assert.ok(!byMail('bob@example.org'));
    assert.ok(byMail('carol@example.org'));
  });
});

test('contacts: Google conflicts - the newer change wins; mass deletions are refused', async () => {
  freshBook('google2');
  const g = fakeGoogle();
  for (let i = 0; i < 8; i++) g.put(`people/c${200 + i}`, { names: [{ displayName: `P${i}`, givenName: `P${i}` }], emailAddresses: [{ value: `p${i}@example.org` }] });
  const adapter = remote.google(() => 'token', 'https://people.example/v1/');
  await withFetch(g.handler, async () => {
    await remote.syncLink('acc-g2', adapter);
    assert.strictEqual(contacts.all().length, 8);
    // Both sides change P0; the server's change is the newer one.
    contacts.saveContact({ ...byMail('p0@example.org'), title: 'lokal' });
    g.tick(); g.tick();
    const p0 = g.people.get('people/c200');
    g.put('people/c200', { ...p0, organizations: [{ title: 'Server' }] });
    const s = await remote.syncLink('acc-g2', adapter);
    assert.strictEqual(s.conflicts, 1);
    assert.strictEqual(byMail('p0@example.org').title, 'Server');

    // The server suddenly lost almost everything: nothing is deleted here.
    for (let i = 1; i < 8; i++) g.people.delete(`people/c${200 + i}`);
    await assert.rejects(remote.syncLink('acc-g2', adapter), { code: 'CONTACTS_MASS_DELETE' });
    assert.strictEqual(contacts.all().length, 8);
  });
});

test('contacts: two-way synchronisation with Microsoft Graph', async () => {
  freshBook('graph');
  const items = new Map();
  let n = 0;
  let clock = Date.parse('2026-12-01T10:00:00Z');
  const put = (id, body) => {
    const c = { ...body, id, changeKey: `k${++n}`, lastModifiedDateTime: new Date(clock += 60000).toISOString() };
    items.set(id, c);
    return c;
  };
  const seenAuth = new Set();
  const handler = (url, method, body) => {
    const m = url.pathname.match(/^\/v1\.0\/me\/contacts(?:\/(.+))?$/);
    if (!m) return { status: 404, body: {} };
    if (method === 'GET') return { body: { value: [...items.values()] } };
    if (method === 'POST') return { status: 201, body: put(`id${++n}`, body) };
    const id = decodeURIComponent(m[1]);
    if (method === 'PATCH') return { body: put(id, { ...items.get(id), ...body }) };
    if (method === 'DELETE') { items.delete(id); return { status: 204 }; }
    return { status: 405, body: {} };
  };
  put('srv1', { displayName: 'Dora Server', givenName: 'Dora', surname: 'Server', emailAddresses: [{ address: 'dora@example.org' }], mobilePhone: '+49 2', homeAddress: { city: 'Berlin' } });
  contacts.saveContact({ name: 'Emil', first: 'Emil', emails: [{ type: 'work', value: 'emil@example.org' }], phones: [{ type: 'work', value: '+49 3' }] });

  const orig = globalThis.fetch;
  await withFetch(handler, async () => {
    const wrapped = globalThis.fetch;
    globalThis.fetch = (url, opts) => { seenAuth.add(opts.headers.Authorization); return wrapped(url, opts); };
    const adapter = remote.microsoft(() => 'abc', 'https://graph.example/v1.0/');
    let s = await remote.syncLink('acc-m', adapter);
    assert.deepStrictEqual([s.pulled, s.pushed], [1, 1]);
    const dora = byMail('dora@example.org');
    assert.strictEqual(dora.last, 'Server');
    assert.ok(dora.phones.some((p) => p.type === 'mobile' && p.value === '+49 2'));
    assert.strictEqual(dora.addresses[0].city, 'Berlin');
    const emil = [...items.values()].find((c) => c.emailAddresses?.[0]?.address === 'emil@example.org');
    assert.deepStrictEqual(emil.businessPhones, ['+49 3']);

    contacts.saveContact({ ...byMail('emil@example.org'), org: 'Firma' });
    s = await remote.syncLink('acc-m', adapter);
    assert.strictEqual(s.pushed, 1);
    assert.strictEqual(items.get(emil.id).companyName, 'Firma');
    assert.deepStrictEqual([...seenAuth], ['Bearer abc']);
  });
  assert.strictEqual(globalThis.fetch, orig);
});

test('contacts: only https addresses are used', async () => {
  await assert.rejects(remote.cardDav('http://example.org/book/', { user: 'a', pass: 'b' }).list(), { code: 'CARDDAV_HTTPS' });
});

/* ------------------------------------------------------------------ */
/* Menu and translations                                               */
/* ------------------------------------------------------------------ */

test('menu: entries end with exactly one ellipsis', () => {
  for (const lang of Object.keys(i18n.STRINGS)) {
    const t = i18n.translator(lang);
    const labels = [];
    const walk = (items) => {
      for (const i of items || []) {
        if (i.label) labels.push(i.label);
        walk(i.submenu);
      }
    };
    for (const mac of [true, false]) walk(menuTemplate(t, mac, { send: () => {}, edit: () => {}, quit: () => {}, checkUpdates: () => {} }));
    for (const l of labels) assert.ok(!/…\s*…|\.\.\.…|…\.\.\./.test(l), `${lang}: ${l}`);
    assert.ok(labels.some((l) => /…$/.test(l)), lang);
  }
});

test('i18n: the texts of 3.3.2 exist in every language', () => {
  const keys = ['exportAccount', 'exportFolderWhat', 'exportAccountWhat', 'exportPst', 'exportMbox', 'exportCancelled',
    'contactsLinkTwoWay', 'contactsLinkHint', 'contactsLinkAction', 'contactsBook', 'contactsChooseBook', 'contactsLinked',
    'contactsUnlink', 'contactsLinkDone', 'contactsLinkError', 'contactsLinkPending', 'contactsLinkLast', 'contactsLinksSynced',
    'errContactsAuth', 'errContactsMassDelete'];
  for (const [lang, strings] of Object.entries(i18n.STRINGS)) {
    for (const k of keys) assert.ok(typeof strings[k] === 'string' && strings[k], `${lang}.${k}`);
  }
  for (const code of ['CONTACTS_AUTH', 'CONTACTS_MASS_DELETE', 'CANCELLED']) assert.ok(i18n.ERROR_TEXTS[code], code);
});
