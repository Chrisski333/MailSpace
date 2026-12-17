'use strict';
/**
 * Tests for version 3.2.1:
 *  - advanced search (shared/search-query.js): parsing the operators,
 *    checking a summary, and the translations for IMAP (compiled by
 *    ImapFlow), Gmail, JMAP and Microsoft Graph; the local cache answers
 *    the same operators (cache.searchIn)
 *  - templates and text snippets: stored settings are normalised (store.js)
 *  - contact photos: kept small and valid, read from and written to vCards,
 *    listed by address
 *  - duplicate contacts: found by address, phone number and (almost) equal
 *    names, merged field by field, "not duplicates" remembered
 *  - automatic account setup (autoconfig.js): Mozilla autoconfig files,
 *    Microsoft Autodiscover answers, the order of the sources, SRV records
 *    and probing, and https only
 *  - the new texts exist in all languages with their placeholders
 * The dialogs themselves are tested end-to-end.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-321-'));
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => userData }, safeStorage: { isEncryptionAvailable: () => false }, shell: {} };
  return origLoad.call(this, request, parent, isMain);
};
const store = require('../src/main/store');
const cache = require('../src/main/cache');
const contacts = require('../src/main/contacts');
const vcard = require('../src/main/vcard');
const autoconfig = require('../src/main/autoconfig');
Module._load = origLoad;
const SearchQuery = require('../src/shared/search-query');
const { searchCompiler } = require(path.join(path.dirname(require.resolve('imapflow')), 'search-compiler.js'));
const i18n = require('../src/shared/i18n');

test.after(() => { cache.close(); fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

const NOW = new Date(2026, 11, 17, 12, 0, 0);

/* ------------------------------------------------------------------ */
/* Search operators                                                    */
/* ------------------------------------------------------------------ */

test('search: operators are parsed, unknown "word:word" stays text, and the text can be rebuilt', () => {
  const q = SearchQuery.parse('from:anna to:"Team Nord" subject:"monthly report" body:budget rechnung "genau so" has:attachment is:unread is:flagged ' +
    'after:01.12.2026 before:7d larger:2M smaller:500K http://example.org 10:30', NOW);
  assert.deepStrictEqual(q.from, ['anna']);
  assert.deepStrictEqual(q.to, ['Team Nord']);
  assert.deepStrictEqual(q.subject, ['monthly report']);
  assert.deepStrictEqual(q.body, ['budget']);
  assert.deepStrictEqual(q.text, ['rechnung', 'genau so', 'http://example.org', '10:30']);
  assert.strictEqual(q.attachment, true);
  assert.deepStrictEqual(q.is, { seen: false, flagged: true });
  assert.strictEqual(q.after, '2026-12-01');
  assert.strictEqual(q.before, '2026-12-10');
  assert.strictEqual(q.larger, 2 * 1024 * 1024);
  assert.strictEqual(q.smaller, 500 * 1024);
  // format() writes what parse() reads.
  assert.deepStrictEqual(SearchQuery.parse(SearchQuery.format(q), NOW), q);
  // Plain words only: no operators; an impossible date is text.
  assert.strictEqual(SearchQuery.hasOperators(SearchQuery.parse('meeting tomorrow')), false);
  assert.deepStrictEqual(SearchQuery.parse('after:31.02.2026').text, ['after:31.02.2026']);
  assert.strictEqual(SearchQuery.parseDate('2026/1/5'), '2026-01-05');
  assert.strictEqual(SearchQuery.parseDate('1y', NOW), '2025-12-17');
  assert.strictEqual(SearchQuery.parseSize('1,5k'), 1536);
  assert.ok(SearchQuery.isEmpty(SearchQuery.parse('  ')));
});

test('search: a summary is checked against every condition', () => {
  const m = { subject: 'Rechnung Dezember', from: { name: 'Anna Berg', address: 'anna@example.org' }, to: [{ name: 'Team', address: 'team@example.org' }],
    date: new Date(2026, 11, 5, 9).toISOString(), seen: false, flagged: true, answered: false, size: 3000000, hasAttachments: true };
  const ok = (s) => SearchQuery.matches(m, SearchQuery.parse(s, NOW));
  assert.ok(ok('rechnung'));
  assert.ok(ok('from:anna to:team is:unread is:flagged has:attachment larger:2M after:2026-12-05 before:2026-12-06'));
  assert.ok(!ok('from:bob'));
  assert.ok(!ok('is:read'));
  assert.ok(!ok('before:2026-12-05'));
  assert.ok(!ok('smaller:1M'));
  assert.ok(!ok('is:answered'));
  // body: needs the text; with it, it is checked.
  assert.ok(ok('body:anything'));
  assert.ok(!SearchQuery.matches(m, SearchQuery.parse('body:anything'), 'other words'));
});

test('search: IMAP criteria compile to a valid SEARCH, also with repeated keys', () => {
  const imap = SearchQuery.toImap(SearchQuery.parse('from:anna from:bob rechnung "genau so" is:unread has:attachment after:2026-12-01 larger:1K', NOW));
  const attrs = searchCompiler({ capabilities: new Map(), enabled: new Set() }, imap);
  const flat = JSON.stringify(attrs);
  for (const part of ['FROM', 'anna', 'bob', 'UNSEEN', 'HEADER', 'multipart/mixed', 'SINCE', 'LARGER', '1024', 'OR', 'genau so']) {
    assert.ok(flat.includes(part), `${part} in ${flat}`);
  }
  // Both senders are required (AND), not one of them: the second one is
  // added as "NOT NOT FROM bob" (the same condition) next to the first.
  const ser = (x) => (Array.isArray(x) ? `(${x.map(ser).join(' ')})` : x.value instanceof Date ? 'DATE' : String(x.value));
  const two = searchCompiler({ capabilities: new Map(), enabled: new Set() }, SearchQuery.toImap(SearchQuery.parse('from:anna from:bob rechnung')));
  assert.strictEqual(two.map(ser).join(' '), 'OR OR SUBJECT rechnung FROM rechnung OR TO rechnung BODY rechnung FROM anna NOT NOT FROM bob');
  assert.deepStrictEqual(SearchQuery.toImap(SearchQuery.parse('')), { all: true });
});

test('search: Gmail, JMAP and Graph get their own forms of the same search', () => {
  const q = SearchQuery.parse('from:"Anna Berg" subject:report is:unread is:flagged has:attachment after:2026-12-01 before:2026-12-10 larger:2M offer', NOW);
  assert.strictEqual(SearchQuery.toGmail(q),
    'from:("Anna Berg") subject:(report) has:attachment is:unread is:starred after:2026/12/01 before:2026/12/10 larger:2097152 offer');
  const j = SearchQuery.toJmap(q, 'box1');
  assert.strictEqual(j.operator, 'AND');
  assert.deepStrictEqual(j.conditions[0], { inMailbox: 'box1' });
  for (const c of [{ text: 'offer' }, { from: 'Anna Berg' }, { subject: 'report' }, { hasAttachment: true }, { notKeyword: '$seen' },
    { hasKeyword: '$flagged' }, { minSize: 2097153 }]) {
    assert.ok(j.conditions.some((x) => JSON.stringify(x) === JSON.stringify(c)), JSON.stringify(c));
  }
  assert.deepStrictEqual(SearchQuery.toJmap(SearchQuery.parse(''), 'box1'), { inMailbox: 'box1' });
  // Graph: words need $search (flags then checked on the results) ...
  const g = SearchQuery.toGraph(q);
  assert.match(g.search, /^offer from:Anna from:Berg subject:report hasattachments:true received>=2026-12-01 received<2026-12-10$/);
  assert.deepStrictEqual(g.post.is, { seen: false, flagged: true });
  assert.strictEqual(g.post.larger, 2097152);
  // ... flags and dates alone can use $filter (sortable and pageable).
  const f = SearchQuery.toGraph(SearchQuery.parse('is:unread has:attachment before:2026-12-10', NOW));
  assert.match(f.filter, /^receivedDateTime ge 1900-01-01T00:00:00Z and receivedDateTime lt \S+ and isRead eq false and hasAttachments eq true$/);
  assert.strictEqual(f.post, null);
});

test('search: the local cache answers the operators (also without words)', () => {
  cache.setDirectory(path.join(userData, 'cache'));
  const mk = (uid, o) => ({ uid, subject: '', from: {}, to: [], date: new Date(2026, 11, 1, 10).toISOString(), seen: true, flagged: false, answered: false, size: 1000, hasAttachments: false, ...o });
  cache.saveList('a1', 'INBOX', 0, { total: 3, messages: [
    mk(1, { subject: 'Rechnung Dezember', from: { name: 'Anna Berg', address: 'anna@example.org' }, to: [{ address: 'me@example.org' }], seen: false, hasAttachments: true, size: 3000000 }),
    mk(2, { subject: 'Protokoll', from: { name: 'Bob', address: 'bob@example.org' }, to: [{ name: 'Team', address: 'team@example.org' }], date: new Date(2026, 10, 1, 10).toISOString(), flagged: true }),
    mk(3, { subject: 'Rechnung November 100%', from: { name: 'Bob', address: 'bob@example.org' }, date: new Date(2026, 10, 5, 10).toISOString() })
  ] });
  const { DatabaseSync } = cache.loadSqlite();
  const db = new DatabaseSync(path.join(userData, 'cache', 'mailcache.db'));
  const uids = (s) => cache.searchIn(db, ['a1'], s).map((m) => m.uid).sort().join(',');
  try {
    assert.strictEqual(uids('rechnung'), '1,3');
    assert.strictEqual(uids('from:bob rechnung'), '3');
    assert.strictEqual(uids('is:unread'), '1');
    assert.strictEqual(uids('has:attachment larger:1M'), '1');
    assert.strictEqual(uids('before:2026-11-15'), '2,3');
    assert.strictEqual(uids('to:team'), '2');
    assert.strictEqual(uids('subject:protokoll is:flagged'), '2');
    assert.strictEqual(uids('"rechnung dezember"'), '1');
    // LIKE wildcards in the input are taken literally.
    assert.strictEqual(uids('from:%'), '');
    assert.strictEqual(uids(''), '');
  } finally {
    db.close();
  }
});

/* ------------------------------------------------------------------ */
/* Templates                                                           */
/* ------------------------------------------------------------------ */

test('templates: kinds, names, shortcuts and sizes are normalised when stored', () => {
  const s = store.saveSettings({ templates: [
    { id: 'not a uuid', kind: 'template', name: '  Angebot ', subject: 'Ihr Angebot', html: '<p>Hallo {name}</p>', shortcut: 'x' },
    { kind: 'snippet', name: 'Gruß', html: '<p>Viele Grüße</p>', shortcut: ' m f g ', subject: 'ignored' },
    { kind: 'other', name: 'Fallback', html: 'x' },
    { kind: 'snippet', name: '   ' },
    'nonsense'
  ] });
  assert.strictEqual(s.templates.length, 3);
  const [a, b, c] = s.templates;
  assert.match(a.id, /^[0-9a-f-]{36}$/);
  assert.deepStrictEqual([a.kind, a.name, a.subject, a.shortcut], ['template', 'Angebot', 'Ihr Angebot', '']);
  assert.deepStrictEqual([b.kind, b.shortcut, b.subject], ['snippet', 'mfg', '']);
  assert.strictEqual(c.kind, 'template');
  assert.deepStrictEqual(store.saveSettings({ templates: 'x' }).templates, []);
  assert.strictEqual(store.saveSettings({}).listPhotos, true);
});

/* ------------------------------------------------------------------ */
/* Contact photos                                                      */
/* ------------------------------------------------------------------ */

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('contact photos: only small pictures as data URLs are kept; larger ones go through the shrinker', () => {
  contacts.setDirectory(path.join(userData, 'c1'));
  assert.strictEqual(contacts.normalize({ name: 'A', photo: PNG }).photo, PNG);
  assert.strictEqual(contacts.normalize({ name: 'A', photo: 'https://example.org/a.png' }).photo, '');
  assert.strictEqual(contacts.normalize({ name: 'A', photo: 'data:text/html;base64,PGI+' }).photo, '');
  assert.strictEqual(contacts.normalize({ name: 'A', photo: 'data:image/svg+xml;base64,PHN2Zz4=' }).photo, '');
  const big = `data:image/jpeg;base64,${'A'.repeat(contacts.MAX_PHOTO + 10)}`;
  contacts.setPhotoShrinker(null);
  assert.strictEqual(contacts.normalize({ name: 'A', photo: big }).photo, '');
  contacts.setPhotoShrinker(() => PNG);
  assert.strictEqual(contacts.normalize({ name: 'A', photo: big }).photo, PNG);
  contacts.setPhotoShrinker(() => big);
  assert.strictEqual(contacts.normalize({ name: 'A', photo: big }).photo, '');
  contacts.setPhotoShrinker(null);
  const saved = contacts.saveContact({ name: 'Anna', emails: [{ value: 'Anna@Example.org' }], photo: PNG });
  contacts.saveContact({ name: 'Bob', emails: [{ value: 'bob@example.org' }] });
  assert.deepStrictEqual(contacts.photos(), { 'anna@example.org': PNG });
  contacts.deleteContacts([saved.uid]);
  assert.deepStrictEqual(contacts.photos(), {});
});

test('contact photos: vCard 2.1, 3.0 and 4.0 pictures are read, links are not followed, export writes them', () => {
  const b64 = PNG.split(',')[1];
  const text = [
    'BEGIN:VCARD', 'VERSION:3.0', 'FN:Anna', `PHOTO;ENCODING=b;TYPE=PNG:${b64.slice(0, 40)}`, ` ${b64.slice(40)}`, 'END:VCARD',
    'BEGIN:VCARD', 'VERSION:4.0', 'FN:Bob', `PHOTO:${PNG}`, 'END:VCARD',
    'BEGIN:VCARD', 'VERSION:2.1', 'FN:Carl', `PHOTO;JPEG;ENCODING=BASE64:${b64}`, 'END:VCARD',
    'BEGIN:VCARD', 'VERSION:3.0', 'FN:Dora', 'PHOTO;VALUE=uri:https://example.org/dora.jpg', 'END:VCARD'
  ].join('\r\n');
  const [a, b, c, d] = vcard.parseVCards(text);
  assert.strictEqual(a.photo, PNG);
  assert.strictEqual(b.photo, PNG);
  assert.strictEqual(c.photo, `data:image/jpeg;base64,${b64}`);
  assert.strictEqual(d.photo, undefined);
  const out = vcard.toVCard(contacts.normalize({ name: 'Anna', photo: PNG }));
  assert.match(out, /PHOTO;ENCODING=b;TYPE=PNG:/);
  assert.strictEqual(vcard.parseVCards(out)[0].photo, PNG);
});

/* ------------------------------------------------------------------ */
/* Duplicates                                                          */
/* ------------------------------------------------------------------ */

test('duplicates: same address, same phone number and almost equal names are found; others are not', () => {
  contacts.setDirectory(path.join(userData, 'c2'));
  const add = (c) => contacts.saveContact(c).uid;
  const anna1 = add({ name: 'Anna Berg', emails: [{ value: 'anna@example.org' }], org: 'Nord GmbH' });
  const anna2 = add({ name: 'A. Berg', emails: [{ value: 'ANNA@example.org' }, { value: 'anna.berg@example.net' }], phones: [{ value: '+49 171 1234567' }] });
  const anna3 = add({ name: 'Anna B.', phones: [{ value: '0171/1234567' }] });
  const meier = add({ name: 'Thomas Meier', emails: [{ value: 'tm@example.org' }] });
  const meyer = add({ name: 'Thomas Meyer', emails: [{ value: 'thomas@example.net' }] });
  add({ name: 'Carla Schmidt', emails: [{ value: 'carla@example.org' }], phones: [{ value: '112' }] });
  add({ name: 'Doris Schmidt', phones: [{ value: '112' }] });
  const groups = contacts.findDuplicates();
  const find = (uid) => groups.find((g) => g.uids.includes(uid));
  assert.strictEqual(groups.length, 2, JSON.stringify(groups));
  assert.deepStrictEqual(find(anna1).uids.sort(), [anna1, anna2, anna3].sort());
  assert.deepStrictEqual(find(anna1).reasons, ['email', 'phone']);
  assert.deepStrictEqual(find(meier).uids.sort(), [meier, meyer].sort());
  assert.deepStrictEqual(find(meier).reasons, ['name']);
  assert.strictEqual(contacts.phoneKey('+49 171 1234567'), contacts.phoneKey('0171 1234567'));
  // "Not duplicates" is remembered.
  contacts.markDistinct([meier, meyer]);
  assert.ok(!contacts.findDuplicates().some((g) => g.uids.includes(meier)));
});

test('duplicates: merging keeps the chosen values and all addresses, removes the others as tombstones', () => {
  contacts.setDirectory(path.join(userData, 'c3'));
  const a = contacts.saveContact({ name: 'Anna Berg', emails: [{ value: 'anna@example.org' }], org: 'Nord GmbH', notes: 'Kundin', categories: ['Arbeit'] });
  const b = contacts.saveContact({ name: 'Anna Berg-Lund', emails: [{ value: 'anna@example.org' }, { value: 'anna@example.net' }],
    phones: [{ type: 'mobile', value: '+49 171 1234567' }], org: 'Süd AG', photo: PNG, notes: 'Kundin', categories: ['arbeit', 'Verein'] });
  const merged = contacts.mergeContacts([a.uid, b.uid], { name: b.uid, org: a.uid });
  assert.strictEqual(merged.uid, a.uid);
  assert.strictEqual(merged.name, 'Anna Berg-Lund');
  assert.strictEqual(merged.org, 'Nord GmbH');
  assert.strictEqual(merged.photo, PNG);
  assert.deepStrictEqual(merged.emails.map((e) => e.value), ['anna@example.org', 'anna@example.net']);
  assert.strictEqual(merged.phones.length, 1);
  assert.deepStrictEqual(merged.categories, ['Arbeit', 'Verein']);
  assert.strictEqual(merged.notes, 'Kundin');
  assert.deepStrictEqual(contacts.list().map((c) => c.uid), [a.uid]);
  const tomb = contacts.all().find((c) => c.uid === b.uid);
  assert.ok(tomb.deleted && !tomb.emails.length && !tomb.photo);
  assert.throws(() => contacts.mergeContacts([a.uid]), { code: 'NOTHING_TO_MERGE' });
});

/* ------------------------------------------------------------------ */
/* Automatic account setup                                             */
/* ------------------------------------------------------------------ */

const AUTOCONFIG = (domain) => `<?xml version="1.0"?><clientConfig version="1.1"><emailProvider id="${domain}"><domain>${domain}</domain>
<incomingServer type="pop3"><hostname>pop.${domain}</hostname><port>995</port><socketType>SSL</socketType><username>%EMAILADDRESS%</username><authentication>password-cleartext</authentication></incomingServer>
<incomingServer type="imap"><hostname>imap.${domain}</hostname><port>143</port><socketType>plain</socketType><username>%EMAILADDRESS%</username></incomingServer>
<incomingServer type="imap"><hostname>imap.${domain}</hostname><port>993</port><socketType>SSL</socketType><username>%EMAILLOCALPART%</username><authentication>password-cleartext</authentication></incomingServer>
<outgoingServer type="smtp"><hostname>smtp.${domain}</hostname><port>587</port><socketType>STARTTLS</socketType><username>%EMAILADDRESS%</username></outgoingServer>
</emailProvider></clientConfig>`;

const AUTODISCOVER = `<?xml version="1.0" encoding="utf-8"?><Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006">
<Response xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a"><Account><AccountType>email</AccountType><Action>settings</Action>
<Protocol><Type>POP3</Type><Server>pop.hoster.example</Server><Port>995</Port><SSL>on</SSL></Protocol>
<Protocol><Type>IMAP</Type><Server>imap.hoster.example</Server><Port>993</Port><LoginName>anna@firma.example</LoginName><SSL>on</SSL></Protocol>
<Protocol><Type>SMTP</Type><Server>smtp.hoster.example</Server><Port>587</Port><SSL>on</SSL><Encryption>TLS</Encryption></Protocol>
</Account></Response></Autodiscover>`;

test('autoconfig: config-v1.1.xml and Autodiscover answers are read (encrypted servers only, IMAP before POP3)', () => {
  assert.deepStrictEqual(autoconfig.parseAutoconfig(AUTOCONFIG('example.org'), 'anna@example.org'), {
    protocol: 'imap', incoming: { host: 'imap.example.org', port: 993, secure: true }, smtp: { host: 'smtp.example.org', port: 587, secure: false },
    username: 'anna', oauth: false
  });
  assert.strictEqual(autoconfig.parseAutoconfig('<html>not found</html>', 'a@example.org'), null);
  assert.strictEqual(autoconfig.parseAutoconfig(AUTOCONFIG('example.org').replace(/<hostname>smtp\.example\.org/, '<hostname>bad host'), 'a@example.org'), null);
  assert.deepStrictEqual(autoconfig.parseAutodiscover(AUTODISCOVER, 'anna@firma.example'), {
    protocol: 'imap', incoming: { host: 'imap.hoster.example', port: 993, secure: true }, smtp: { host: 'smtp.hoster.example', port: 587, secure: false },
    username: 'anna@firma.example'
  });
  const exch = '<Autodiscover><Response><Account><Protocol><Type>EXCH</Type><Server>ex.firma.example</Server></Protocol></Account></Response></Autodiscover>';
  assert.deepStrictEqual(autoconfig.parseAutodiscover(exch, 'a@firma.example'), { provider: 'exchangeServer' });
  assert.deepStrictEqual(autoconfig.parseAutodiscover('<Autodiscover><Response><Account><Action>redirectAddr</Action><RedirectAddr>a@other.example</RedirectAddr></Account></Response></Autodiscover>', 'a@x.example'),
    { redirect: 'a@other.example' });
  assert.strictEqual(autoconfig.domainOf('Anna@Example.ORG'), 'example.org');
  assert.strictEqual(autoconfig.domainOf('no address'), '');
  assert.strictEqual(autoconfig.baseDomain('mx1.mail.example.co.uk'), 'example.co.uk');
});

test('autoconfig: the sources are asked in order; hosted domains get their provider; only https counts', async () => {
  const asked = [];
  const answer = (ok, url, text) => ({ ok, url, text: async () => text });
  autoconfig.setNetwork({
    fetch: async (url, opts) => {
      asked.push(url);
      if (url.startsWith('https://autoconfig.own.example/')) return answer(true, url, AUTOCONFIG('own.example'));
      // A redirect to http must not count.
      if (url.startsWith('https://autoconfig.downgrade.example/')) return answer(true, 'http://evil.example/config.xml', AUTOCONFIG('evil.example'));
      if (url === 'https://autoconfig.thunderbird.net/v1.1/ionos.example') return answer(true, url, AUTOCONFIG('ionos.example'));
      if (url === 'https://autodiscover.firma.example/autodiscover/autodiscover.xml' && opts.method === 'POST') {
        assert.match(opts.body, /<EMailAddress>anna@firma\.example<\/EMailAddress>/);
        return answer(true, url, AUTODISCOVER);
      }
      return answer(false, url, '');
    },
    resolveMx: async (d) => ({
      'hosted.example': [{ exchange: 'hosted-example.mail.protection.outlook.com', priority: 0 }],
      'workspace.example': [{ exchange: 'aspmx.l.google.com', priority: 1 }, { exchange: 'alt1.aspmx.l.google.com', priority: 5 }],
      'shop.example': [{ exchange: 'mx00.ionos.example', priority: 10 }]
    })[d] || [],
    resolveSrv: async (n) => ({
      '_imaps._tcp.srv.example': [{ name: 'imap.srv.example', port: 993, priority: 0, weight: 0 }],
      '_submissions._tcp.srv.example': [{ name: 'smtp.srv.example', port: 465, priority: 0, weight: 0 }],
      '_jmap._tcp.jmap.example': [{ name: 'mail.jmap.example', port: 443, priority: 0, weight: 0 }]
    })[n] || [],
    probe: async (host, port) => (host === 'mail.guess.example' && port === 993) || (host === 'smtp.guess.example' && port === 587)
  });
  const r = (email) => autoconfig.discover(email);
  assert.deepStrictEqual(await r('anna@own.example'), {
    protocol: 'imap', incoming: { host: 'imap.own.example', port: 993, secure: true }, smtp: { host: 'smtp.own.example', port: 587, secure: false },
    username: 'anna', oauth: false, source: 'autoconfig'
  });
  assert.deepStrictEqual(await r('a@hosted.example'), { provider: 'exchange', source: 'mx', mx: 'hosted-example.mail.protection.outlook.com' });
  assert.strictEqual((await r('a@workspace.example')).provider, 'gmail');
  const viaMx = await r('a@shop.example');
  assert.deepStrictEqual([viaMx.source, viaMx.incoming.host], ['mx', 'imap.ionos.example']);
  const ad = await r('anna@firma.example');
  assert.deepStrictEqual([ad.source, ad.incoming.host, ad.smtp.port], ['autodiscover', 'imap.hoster.example', 587]);
  const srv = await r('a@srv.example');
  assert.deepStrictEqual([srv.source, srv.incoming, srv.smtp], ['srv', { host: 'imap.srv.example', port: 993, secure: true }, { host: 'smtp.srv.example', port: 465, secure: true }]);
  const jm = await r('a@jmap.example');
  assert.deepStrictEqual([jm.protocol, jm.incoming.host], ['jmap', 'mail.jmap.example']);
  const guess = await r('a@guess.example');
  assert.deepStrictEqual([guess.source, guess.incoming.host, guess.smtp], ['guess', 'mail.guess.example', { host: 'smtp.guess.example', port: 587, secure: false }]);
  assert.strictEqual(await r('a@downgrade.example'), null);
  assert.strictEqual(await r('a@nothing.example'), null);
  assert.strictEqual(await r('not an address'), null);
  // The ISPDB only learns the domain, never the address.
  assert.ok(asked.filter((u) => u.includes('thunderbird.net')).every((u) => !u.includes('@') && !u.includes('%40')));
  assert.ok(asked.every((u) => u.startsWith('https://')));
});

/* ------------------------------------------------------------------ */
/* Translations                                                        */
/* ------------------------------------------------------------------ */

test('i18n: the new texts exist in every language with the same placeholders', () => {
  const keys = ['advancedSearch', 'searchOperatorsHint', 'templatesSnippets', 'templateSaved', 'snippetShortcut', 'templatePlaceholders',
    'listPhotos', 'choosePhoto', 'errNotImage', 'findDuplicates', 'duplicatesTitle', 'contactsMerged', 'errNothingToMerge',
    'autoDetect', 'autoFound', 'autoSearching', 'autoNotFound', 'srcIspdb', 'srcGuess'];
  const holders = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
  for (const lang of Object.keys(i18n.STRINGS)) {
    for (const k of keys) {
      const v = i18n.STRINGS[lang][k];
      assert.ok(typeof v === 'string' && v.trim(), `${lang}.${k}`);
      assert.strictEqual(holders(v), holders(i18n.STRINGS.en[k]), `${lang}.${k}`);
    }
  }
  assert.strictEqual(i18n.ERROR_TEXTS.NOT_IMAGE, 'errNotImage');
  assert.strictEqual(i18n.ERROR_TEXTS.NOTHING_TO_MERGE, 'errNothingToMerge');
});
