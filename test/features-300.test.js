'use strict';
/**
 * Tests for the features of version 3.0.0:
 *  - translated menu entries in every language (menu.js)
 *  - attachment and importance marks (backends/msginfo.js)
 *  - the address book: storage, completion, collecting, merging, vCard,
 *    CSV, taking over contacts from accounts, synchronisation
 *  - rules and blocked senders (rules.js)
 *  - read receipts (mdn.js)
 *  - settings and account fields of the new features (store.js)
 *  - smart mailboxes (cache.js)
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-300-'));
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') {
    return {
      app: { getPath: () => userData },
      safeStorage: { isEncryptionAvailable: () => false }
    };
  }
  return origLoad.call(this, request, parent, isMain);
};
const i18n = require('../src/shared/i18n');
const { menuTemplate } = require('../src/main/menu');
const msginfo = require('../src/main/backends/msginfo');
const contacts = require('../src/main/contacts');
const vcard = require('../src/main/vcard');
const csv = require('../src/main/contacts-csv');
const sources = require('../src/main/contacts-sources');
const contactsSync = require('../src/main/contacts-sync');
const rules = require('../src/main/rules');
const mdn = require('../src/main/mdn');
const store = require('../src/main/store');
const cache = require('../src/main/cache');
Module._load = origLoad;

test.after(() => {
  cache.close();
  fs.rmSync(userData, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* Menu                                                                */
/* ------------------------------------------------------------------ */

test('menu: every entry has a translated label in every language', () => {
  const noop = () => () => {};
  const actions = { send: noop, edit: noop, quit: () => {}, checkUpdates: () => {} };
  const en = i18n.STRINGS.en;
  for (const lang of Object.keys(i18n.LANGUAGES)) {
    const t = i18n.translator(lang);
    for (const isMac of [true, false]) {
      const walk = (items) => {
        for (const it of items) {
          if (it.type === 'separator') continue;
          assert.ok(typeof it.label === 'string' && it.label.trim(), `${lang}: entry without label (${it.role || '?'})`);
          // A key name as label means that the translation is missing.
          assert.ok(!(it.label in en), `${lang}: untranslated key ${it.label}`);
          if (it.submenu) walk(it.submenu);
        }
      };
      walk(menuTemplate(t, isMac, actions));
    }
    // The menu keys exist in this language (not only the English fallback).
    for (const k of ['menuEdit', 'menuUndo', 'menuWindow', 'menuHelp', 'addressBook', 'rules', 'blockSender']) {
      assert.ok(i18n.STRINGS[lang][k], `${lang}: ${k}`);
    }
  }
  // German shows German entries.
  const de = menuTemplate(i18n.translator('de'), false, actions);
  assert.deepStrictEqual(de.map((m) => m.label).slice(0, 2), ['Datei', 'Bearbeiten']);
});

/* ------------------------------------------------------------------ */
/* Attachments and importance in the list                              */
/* ------------------------------------------------------------------ */

test('msginfo: importance from the headers and attachments from the structure', () => {
  const get = (h) => msginfo.headerLookup(h);
  assert.strictEqual(msginfo.priorityOf(get('X-Priority: 1 (Highest)\r\n')), 'high');
  assert.strictEqual(msginfo.priorityOf(get('Importance: low\r\n')), 'low');
  assert.strictEqual(msginfo.priorityOf(get('X-Priority: 3\r\n')), '');
  assert.strictEqual(msginfo.priorityOf(get('Subject: x\r\n')), '');

  const text = { type: 'text/plain' };
  const pdf = { type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: 'a.pdf' } };
  const inlineImg = { type: 'image/png', disposition: 'inline', id: '<x>' };
  assert.strictEqual(msginfo.structureHasAttachments(text), false);
  assert.strictEqual(msginfo.structureHasAttachments({ type: 'multipart/mixed', childNodes: [text, pdf] }), true);
  // Images that are part of an HTML body are no attachments.
  assert.strictEqual(msginfo.structureHasAttachments({ type: 'multipart/related', childNodes: [{ type: 'text/html' }, inlineImg] }), false);
  assert.strictEqual(msginfo.structureHasAttachments({ type: 'multipart/alternative', childNodes: [text, { type: 'text/html' }] }), false);
});

/* ------------------------------------------------------------------ */
/* Address book                                                        */
/* ------------------------------------------------------------------ */

test('contacts: save, completion, collecting and merging imports', () => {
  contacts.setDirectory(userData);
  const ada = contacts.saveContact({ first: 'Ada', last: 'Lovelace', emails: [{ type: 'work', value: 'ada@example.invalid' }], org: 'Analytical' });
  assert.strictEqual(ada.name, 'Ada Lovelace');
  assert.throws(() => contacts.saveContact({}), (e) => e.code === 'CONTACT_EMPTY');
  // The file is private to the user.
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(path.join(userData, 'contacts.json')).mode & 0o777, 0o600);

  // Collected addresses: new ones only.
  assert.strictEqual(contacts.collect([{ name: 'Bob', address: 'bob@example.invalid' }, { address: 'ADA@example.invalid' }, { address: 'nonsense' }]), 1);
  // Completion: by word beginnings of name, organisation and address; own contacts first.
  assert.deepStrictEqual(contacts.suggest('love').map((s) => s.address), ['ada@example.invalid']);
  assert.deepStrictEqual(contacts.suggest('ana').map((s) => s.address), ['ada@example.invalid']);
  assert.deepStrictEqual(contacts.suggest('b').map((s) => s.address), ['bob@example.invalid']);

  // Import: same address = same person, missing fields are filled in.
  const res = contacts.importContacts([
    { name: 'Robert', emails: [{ value: 'bob@example.invalid' }], phones: [{ type: 'mobile', value: '+49 1' }] },
    { name: 'Carol', emails: [{ value: 'carol@example.invalid' }] }
  ]);
  assert.deepStrictEqual(res, { added: 1, updated: 1 });
  const bob = contacts.byEmail('BOB@example.invalid');
  assert.strictEqual(bob.name, 'Bob'); // the existing name is kept
  assert.strictEqual(bob.phones[0].value, '+49 1');
  assert.strictEqual(bob.collected, false);

  // Deleting keeps a tombstone (for the synchronisation) but hides the contact.
  contacts.deleteContacts([bob.uid]);
  assert.strictEqual(contacts.byEmail('bob@example.invalid'), null);
  assert.ok(contacts.all().some((c) => c.uid === bob.uid && c.deleted));
  assert.ok(!contacts.list().some((c) => c.uid === bob.uid));
});

test('contacts: merging another installation - the newer change wins', () => {
  contacts.setDirectory(fs.mkdtempSync(path.join(userData, 'm-')));
  const a = contacts.saveContact({ name: 'Old name', emails: [{ value: 'x@example.invalid' }] });
  const later = new Date(Date.now() + 60000).toISOString();
  const earlier = new Date(Date.now() - 60000).toISOString();
  contacts.mergeRemote([
    { ...a, name: 'New name', rev: later },
    { uid: 'remote-1', name: 'Remote', emails: [{ value: 'r@example.invalid' }], rev: earlier },
    { uid: '../bad', name: 'Bad' }
  ]);
  assert.strictEqual(contacts.byEmail('x@example.invalid').name, 'New name');
  assert.ok(contacts.byEmail('r@example.invalid'));
  assert.ok(!contacts.list().some((c) => c.name === 'Bad'));
  // An older remote version does not overwrite a newer local one; a newer deletion removes.
  contacts.mergeRemote([{ uid: 'remote-1', name: 'Stale', rev: earlier }]);
  assert.strictEqual(contacts.byEmail('r@example.invalid').name, 'Remote');
  contacts.mergeRemote([{ uid: 'remote-1', deleted: true, rev: later }]);
  assert.strictEqual(contacts.byEmail('r@example.invalid'), null);
});

test('vCard: export and import round trip, 2.1 and 4.0 files', () => {
  const c = contacts.normalize({
    uid: 'u-1', name: 'Zoë Müller; Jr.', first: 'Zoë', last: 'Müller', org: 'ACME, Inc.',
    emails: [{ type: 'work', value: 'zoe@example.invalid' }, { type: 'home', value: 'z@example.invalid' }],
    phones: [{ type: 'mobile', value: '+49 170 1234567' }],
    addresses: [{ type: 'home', street: 'Hauptstraße 1', city: 'Köln', zip: '50667', country: 'Deutschland' }],
    birthday: '1990-02-03', notes: 'Line 1\nLine 2 – with a long text that has to be folded because it is longer than seventy-five octets',
    categories: ['Friends', 'Work']
  });
  const text = vcard.exportVCards([c]);
  assert.ok(text.split('\r\n').every((l) => Buffer.byteLength(l) <= 75), 'lines are folded');
  const [back] = vcard.parseVCards(text);
  for (const k of ['uid', 'name', 'first', 'last', 'org', 'birthday', 'notes']) assert.strictEqual(back[k], c[k], k);
  assert.deepStrictEqual(back.emails, c.emails);
  assert.deepStrictEqual(back.phones, c.phones);
  assert.strictEqual(back.addresses[0].city, 'Köln');
  assert.deepStrictEqual(back.categories, ['Friends', 'Work']);

  const v21 = 'BEGIN:VCARD\r\nVERSION:2.1\r\nN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:M=C3=BCller;J=C3=BCrgen\r\nTEL;CELL;VOICE:0170 1\r\nEMAIL;PREF;INTERNET:j@example.invalid\r\nEND:VCARD\r\n';
  const [j] = vcard.parseVCards(v21);
  assert.strictEqual(j.last, 'Müller');
  assert.strictEqual(j.first, 'Jürgen');
  assert.strictEqual(j.phones[0].type, 'mobile');
  const v40 = 'BEGIN:VCARD\nVERSION:4.0\nFN:Ann\nitem1.EMAIL;TYPE=work,pref:ann@example.invalid\nBDAY:--0517\nEND:VCARD\n';
  const [ann] = vcard.parseVCards(v40);
  assert.strictEqual(ann.emails[0].type, 'work');
  assert.strictEqual(ann.birthday, '');
});

test('CSV: German Outlook export and protected export', () => {
  const file = 'Vorname;Nachname;E-Mail-Adresse;Mobiltelefon;Firma;Geburtstag;Ort\r\n' +
    'Max;Mustermann;max@example.invalid;0170 2;"Firma; GmbH";17.05.1980;Berlin\r\n';
  const [m] = csv.parseContactsCsv(file);
  assert.strictEqual(m.first, 'Max');
  assert.strictEqual(m.emails[0].value, 'max@example.invalid');
  assert.strictEqual(m.phones[0].type, 'mobile');
  assert.strictEqual(m.org, 'Firma; GmbH');
  assert.strictEqual(m.birthday, '1980-05-17');
  assert.strictEqual(m.addresses[0].city, 'Berlin');
  const google = 'Name,Given Name,E-mail 1 - Value\nAnn B,Ann,a@example.invalid ::: b@example.invalid\n';
  assert.deepStrictEqual(csv.parseContactsCsv(google)[0].emails.map((e) => e.value), ['a@example.invalid', 'b@example.invalid']);

  const out = csv.exportContactsCsv([contacts.normalize({ name: '=HYPERLINK("x")', notes: 'a,b', emails: [{ value: 'q@example.invalid' }] })]);
  assert.ok(out.startsWith('﻿Name,'));
  // Formulas are not executed by spreadsheet programs; separators are quoted.
  assert.match(out, /"'=HYPERLINK\(""x""\)"/);
  assert.match(out, /"a,b"/);
  const [again] = csv.parseContactsCsv(out);
  assert.strictEqual(again.emails[0].value, 'q@example.invalid');
});

test('contacts from accounts: Google People, Microsoft Graph and CardDAV', async (t) => {
  const g = sources.fromGooglePerson({
    names: [{ displayName: 'G P', givenName: 'G', familyName: 'P' }],
    emailAddresses: [{ value: 'g@example.invalid', type: 'work' }],
    phoneNumbers: [{ value: '1', type: 'mobile' }],
    birthdays: [{ date: { year: 1999, month: 4, day: 5 } }]
  });
  assert.deepStrictEqual([g.name, g.emails[0].type, g.phones[0].type, g.birthday], ['G P', 'work', 'mobile', '1999-04-05']);
  const m = sources.fromGraphContact({ displayName: 'M S', emailAddresses: [{ address: 'm@example.invalid' }], mobilePhone: '2', businessPhones: ['3'], homeAddress: { city: 'Rom' } });
  assert.deepStrictEqual([m.name, m.phones.map((p) => p.type), m.addresses[0].city], ['M S', ['mobile', 'work'], 'Rom']);

  // CardDAV: principal -> address book home -> address books -> vCards.
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    seen.push([init.method, url, init.headers.Depth]);
    assert.match(init.headers.Authorization, /^Basic /);
    const xml = (body) => ({ ok: false, status: 207, url, text: async () => `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav">${body}</d:multistatus>` });
    if (url.endsWith('/.well-known/carddav')) return xml('<d:response><d:propstat><d:prop><d:current-user-principal><d:href>/p/1/</d:href></d:current-user-principal></d:prop></d:propstat></d:response>');
    if (url.endsWith('/p/1/')) return xml('<d:response><d:propstat><d:prop><c:addressbook-home-set><d:href>/ab/</d:href></c:addressbook-home-set></d:prop></d:propstat></d:response>');
    if (init.method === 'PROPFIND' && url.endsWith('/ab/')) {
      return xml('<d:response><d:href>/ab/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>' +
        '<d:response><d:href>/ab/card/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><c:addressbook/></d:resourcetype></d:prop></d:propstat></d:response>');
    }
    if (init.method === 'REPORT') return xml('<d:response><d:href>/ab/card/1.vcf</d:href><d:propstat><d:prop><c:address-data>BEGIN:VCARD&#13;\nVERSION:3.0&#13;\nFN:Dav &amp; Co&#13;\nEMAIL:d@example.invalid&#13;\nEND:VCARD</c:address-data></d:prop></d:propstat></d:response>');
    return { ok: false, status: 404, url, text: async () => '' };
  });
  const found = await sources.cardDavContacts('https://dav.example.invalid/', { user: 'u', pass: 'p' });
  assert.deepStrictEqual(found.map((c) => [c.name, c.emails[0].value]), [['Dav & Co', 'd@example.invalid']]);
  assert.deepStrictEqual(seen.map((s) => s[0]), ['PROPFIND', 'PROPFIND', 'PROPFIND', 'REPORT']);
  // Passwords never travel unencrypted.
  await assert.rejects(sources.cardDavContacts('http://dav.example.invalid/', { user: 'u', pass: 'p' }), (e) => e.code === 'CARDDAV_HTTPS');
});

test('address book synchronisation through a mailbox', async () => {
  contacts.setDirectory(fs.mkdtempSync(path.join(userData, 's-')));
  contacts.saveContact({ name: 'Local', emails: [{ value: 'l@example.invalid' }] });
  // Another installation stored its address book in the folder before.
  const remoteRaw = await contactsSync.buildMessage('me@example.invalid', [
    contacts.normalize({ uid: 'r-1', name: 'From elsewhere', emails: [{ value: 'e@example.invalid' }] })
  ]);
  const box = [{ uid: 1, subject: contactsSync.SUBJECT, date: '2024-01-01T00:00:00Z', raw: remoteRaw }];
  let next = 2;
  const fake = {
    ensureFolder: async (id, name) => { assert.strictEqual(name, 'MailSpace'); return 'MailSpace'; },
    listMessages: async () => ({ total: box.length, messages: box.map(({ raw, ...m }) => m) }),
    getRaw: async (id, folder, uid) => box.find((m) => m.uid === uid).raw,
    append: async (id, folder, raw) => { box.push({ uid: next++, subject: contactsSync.SUBJECT, date: new Date().toISOString(), raw }); return { uid: next - 1 }; },
    expunge: async (id, folder, uid) => { box.splice(box.findIndex((m) => m.uid === uid), 1); }
  };
  const res = await contactsSync.sync('acc', fake, 'me@example.invalid');
  assert.deepStrictEqual(res, { contacts: 2, received: true });
  // One message remains: the merged address book.
  assert.strictEqual(box.length, 1);
  const stored = await contactsSync.readMessage(box[0].raw);
  assert.deepStrictEqual(stored.map((c) => c.name).sort(), ['From elsewhere', 'Local']);
});

/* ------------------------------------------------------------------ */
/* Rules and blocked senders                                           */
/* ------------------------------------------------------------------ */

test('rules: conditions, actions, first check and blocked senders', async () => {
  const msg = (uid, from, subject, extra = {}) => ({ uid, subject, from: { name: '', address: from }, to: [{ address: 'me@example.invalid' }], messageId: `<${uid}@x>`, ...extra });
  const config = {
    rules: store.cleanRules([
      { name: 'News', accountId: 'a', conditions: [{ field: 'from', op: 'endsWith', value: '@news.example.invalid' }], actions: [{ type: 'read' }, { type: 'move', folder: 'News' }], stop: true },
      { name: 'Invoice', accountId: '', match: 'any', conditions: [{ field: 'subject', op: 'contains', value: 'invoice' }, { field: 'hasAttachments', value: 'yes' }], actions: [{ type: 'flag' }, { type: 'move', folder: 'X' }] },
      { name: 'Off', enabled: false, conditions: [{ field: 'any', op: 'contains', value: 'a' }], actions: [{ type: 'delete' }] }
    ]),
    blocked: store.cleanBlocked(['SPAM@bad.example.invalid', '@evil.example.invalid', 'nonsense'])
  };
  assert.deepStrictEqual(config.blocked, ['spam@bad.example.invalid', '@evil.example.invalid']);
  // A rule for all accounts cannot move (folders belong to one account).
  assert.deepStrictEqual(rules.plan(msg(1, 'x@example.invalid', 'Your Invoice'), config, 'a'), [{ type: 'flag' }]);
  assert.deepStrictEqual(rules.plan(msg(2, 'n@news.example.invalid', 'Invoice'), config, 'a').map((a) => a.type), ['read', 'move']);
  assert.deepStrictEqual(rules.plan(msg(3, 'x@mail.evil.example.invalid', 'hi'), config, 'a'), [{ type: 'delete', blocked: true }]);
  assert.deepStrictEqual(rules.plan(msg(4, 'x@example.invalid', 'hello', { hasAttachments: true }), config, 'b'), [{ type: 'flag' }]);
  assert.ok(rules.ruleMatches({ conditions: [{ field: 'priority', value: 'high' }] }, { priority: 'high' }));
  assert.ok(rules.ruleMatches({ conditions: [{ field: 'from', op: 'is', value: 'boss@example.invalid' }] }, msg(5, 'boss@example.invalid', '')));
  assert.ok(rules.ruleMatches({ conditions: [{ field: 'subject', op: 'notContains', value: 'x' }] }, msg(6, 'a@b.c', 'hello')));

  const done = [];
  const ops = {
    move: async (uid, target) => done.push(['move', uid, target]),
    flags: async (uid, flags) => done.push(['flags', uid, flags]),
    trash: async (uid) => done.push(['trash', uid]),
    junk: async (uid) => done.push(['junk', uid])
  };
  const list = [msg(10, 'n@news.example.invalid', 'a'), msg(11, 'spam@bad.example.invalid', 'b'), msg(12, 'f@example.invalid', 'c')];
  // First check of an account: only remembered, nothing changed.
  let res = await rules.apply('a', 'INBOX', list, config, ops, { seen: null });
  assert.strictEqual(done.length, 0);
  assert.strictEqual(res.checked.length, 3);
  // New messages afterwards are handled, the known ones are not.
  const seen = new Set(res.checked);
  const fresh = msg(13, 'x@evil.example.invalid', 'd');
  res = await rules.apply('a', 'INBOX', [...list, fresh], config, ops, { seen });
  assert.deepStrictEqual(done, [['trash', 13]]);
  assert.deepStrictEqual([...res.removed], ['13']);
  // "Apply now" handles all of them.
  done.length = 0;
  res = await rules.apply('a', 'INBOX', list, config, ops, { seen, all: true });
  assert.deepStrictEqual(done, [['flags', 10, { seen: true }], ['move', 10, 'News'], ['trash', 11]]);
  assert.deepStrictEqual([...res.removed].sort(), ['10', '11']);
});

/* ------------------------------------------------------------------ */
/* Read receipts                                                       */
/* ------------------------------------------------------------------ */

test('read receipts: address of the request and the report message', () => {
  assert.strictEqual(mdn.receiptAddress('Ann <ann@example.invalid>'), 'ann@example.invalid');
  assert.strictEqual(mdn.receiptAddress({ text: 'b@example.invalid' }), 'b@example.invalid');
  assert.strictEqual(mdn.receiptAddress(''), '');
  const r = mdn.buildReceipt({
    from: { name: 'Jörg', address: 'me@example.invalid' }, to: 'ann@example.invalid',
    original: { subject: 'Hello\r\nBcc: evil@example.invalid', messageId: '<o@x>', headerText: 'Subject: Hello\nMessage-ID: <o@x>' },
    text: 'The message was displayed.', subjectPrefix: 'Read:'
  });
  const raw = r.raw.toString();
  assert.deepStrictEqual(r.envelope, { from: 'me@example.invalid', to: ['ann@example.invalid'] });
  assert.match(raw, /Content-Type: multipart\/report; report-type=disposition-notification/);
  assert.match(raw, /Disposition: manual-action\/MDN-sent-manually; displayed/);
  assert.match(raw, /Original-Message-ID: <o@x>/);
  assert.match(raw, /In-Reply-To: <o@x>/);
  assert.match(raw, /From: =\?UTF-8\?B\?/);
  // No header can be smuggled in through the subject.
  assert.ok(!/^Bcc:/m.test(raw));
  assert.strictEqual(mdn.headerBlock(Buffer.from('A: 1\r\nB: 2\r\n\r\nbody')), 'A: 1\r\nB: 2');
});

/* ------------------------------------------------------------------ */
/* Settings and account fields                                         */
/* ------------------------------------------------------------------ */

test('store: new settings and account fields are cleaned', () => {
  const s = store.saveSettings({
    mdnPolicy: 'sometimes', smartMailboxes: false, savedSearches: [{ name: 'A', query: 'x' }, { query: '  ' }],
    rules: [{ conditions: [], actions: [{ type: 'read' }] }, { conditions: [{ field: 'from', op: 'regex', value: 'a' }], actions: [{ type: 'evil' }, { type: 'flag' }] }],
    blockedSenders: ['a@b.example.invalid', 'a@b.example.invalid', 'no']
  });
  assert.strictEqual(s.mdnPolicy, 'ask');
  assert.strictEqual(s.smartMailboxes, false);
  assert.deepStrictEqual(s.savedSearches.map((x) => x.query), ['x']);
  assert.strictEqual(s.rules.length, 1);
  assert.deepStrictEqual(s.rules[0].conditions[0], { field: 'from', op: 'contains', value: 'a' });
  assert.deepStrictEqual(s.rules[0].actions, [{ type: 'flag' }]);
  assert.deepStrictEqual(s.blockedSenders, ['a@b.example.invalid']);

  const id = store.saveAccount({
    email: 'me@example.invalid', incoming: { host: 'imap.example.invalid' }, signature: 'Regards',
    identities: [{ name: 'Alias', email: 'alias@example.invalid', signature: 'A' }, { email: 'broken' }],
    cleanup: { trash: '30', junk: -4 }
  });
  const acc = store.listAccounts().find((a) => a.id === id);
  assert.strictEqual(acc.signature, 'Regards');
  assert.deepStrictEqual(acc.identities.map((i) => i.email), ['alias@example.invalid']);
  assert.deepStrictEqual(acc.cleanup, { trash: 30, junk: 0 });

  // Messages checked by the rules and answered read receipts are remembered.
  assert.strictEqual(store.getRuleSeen(id), null);
  store.addRuleSeen(id, ['m:<1@x>']);
  assert.ok(store.getRuleSeen(id).has('m:<1@x>'));
  assert.strictEqual(store.mdnHandled(id, '<1@x>'), false);
  store.setMdnHandled(id, '<1@x>');
  assert.strictEqual(store.mdnHandled(id, '<1@x>'), true);
  store.deleteAccount(id);
  assert.strictEqual(store.getRuleSeen(id), null);
});

/* ------------------------------------------------------------------ */
/* Smart mailboxes                                                     */
/* ------------------------------------------------------------------ */

test('smart mailboxes: unread, flagged, today and attachments across accounts', () => {
  cache.setDirectory(path.join(userData, 'cache'));
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const now = new Date().toISOString();
  const old = '2020-01-01T00:00:00.000Z';
  const m = (uid, extra) => ({ uid, subject: `S${uid}`, from: { address: 'f@example.invalid' }, to: [], date: old, seen: true, flagged: false, ...extra });
  cache.saveList('a', 'INBOX', 0, { total: 3, messages: [m(1, { seen: false }), m(2, { flagged: true, date: now }), m(3, { hasAttachments: true })] });
  cache.saveList('a', 'Trash', 0, { total: 1, messages: [m(4, { seen: false })] });
  cache.saveList('b', 'INBOX', 0, { total: 1, messages: [m(5, { seen: false, hasAttachments: true })] });
  const ids = (list) => list.map((x) => `${x.accountId}:${x.uid}`).sort();
  const accounts = [{ id: 'a', exclude: ['Trash'] }, { id: 'b' }];
  assert.deepStrictEqual(ids(cache.smartList(accounts, 'unread')), ['a:1', 'b:5']);
  assert.deepStrictEqual(ids(cache.smartList(accounts, 'flagged')), ['a:2']);
  assert.deepStrictEqual(ids(cache.smartList(accounts, 'today', { since: today.toISOString() })), ['a:2']);
  assert.deepStrictEqual(ids(cache.smartList(accounts, 'attachments')), ['a:3', 'b:5']);
  assert.deepStrictEqual(cache.smartList(accounts, 'unknown'), []);
  assert.deepStrictEqual(ids(cache.smartList([{ id: 'a' }], 'unread')), ['a:1', 'a:4']);
});

/* ------------------------------------------------------------------ */
/* Importance of a parsed message                                      */
/* ------------------------------------------------------------------ */

test('importance of a parsed message (mailparser folds X-Priority into "priority")', async () => {
  const { simpleParser } = require('mailparser');
  const { parsedPriority } = require('../src/main/backends/msginfo');
  const parse = (headers) => simpleParser(Buffer.from(`${headers}Subject: x\r\nContent-Type: text/plain\r\n\r\nbody\r\n`));
  assert.strictEqual(parsedPriority(await parse('X-Priority: 1 (Highest)\r\n')), 'high');
  assert.strictEqual(parsedPriority(await parse('Importance: low\r\n')), 'low');
  assert.strictEqual(parsedPriority(await parse('X-MSMail-Priority: High\r\n')), 'high');
  assert.strictEqual(parsedPriority(await parse('')), '');
  assert.strictEqual(parsedPriority({}), '');
});
