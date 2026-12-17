'use strict';
/**
 * Tests for version 3.2.0:
 *  - JMAP accounts (backends/jmap.js) against a small JMAP server written
 *    here (session, mailboxes, message lists, sources, flags, moving,
 *    importing, sending with EmailSubmission, change detection), plus the
 *    helpers (session URL, Bcc removal, summaries, dates)
 *  - the account presets and backend selection for JMAP (Fastmail, other)
 *  - the system search files (sysindex.js): writing, updating, removing
 *    only own files, and the way back to the message (X-MailSpace-Ref)
 *  - cache.indexIds / indexRow (the messages offered to the system search)
 *  - the new texts in all languages
 * Dragging messages out of the window and dropping files in are tested
 * end-to-end (they need the real window).
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-320-'));
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => userData }, safeStorage: { isEncryptionAvailable: () => false }, shell: {} };
  return origLoad.call(this, request, parent, isMain);
};
const jmap = require('../src/main/backends/jmap');
const { backendName, META } = require('../src/main/backends/names');
const { PROVIDERS, guessProvider } = require('../src/main/providers');
const vacation = require('../src/main/vacation');
const sysindex = require('../src/main/sysindex');
const cache = require('../src/main/cache');
Module._load = origLoad;
const i18n = require('../src/shared/i18n');

/* ------------------------------------------------------------------ */
/* A small JMAP server (just enough of RFC 8620/8621 for the backend)  */
/* ------------------------------------------------------------------ */

function jmapServer() {
  const st = {
    state: 1,
    mailboxes: [
      { id: 'mi', name: 'Inbox', role: 'inbox', parentId: null, sortOrder: 1, unreadEmails: 1, totalEmails: 2 },
      { id: 'md', name: 'Drafts', role: 'drafts', parentId: null, sortOrder: 2, unreadEmails: 0, totalEmails: 0 },
      { id: 'ms', name: 'Sent', role: 'sent', parentId: null, sortOrder: 3, unreadEmails: 0, totalEmails: 0 },
      { id: 'mp', name: 'Projects', role: null, parentId: null, sortOrder: 5, unreadEmails: 0, totalEmails: 0 },
      { id: 'mq', name: 'Sub', role: null, parentId: 'mp', sortOrder: 1, unreadEmails: 0, totalEmails: 0 }
    ],
    emails: new Map(),
    blobs: new Map(),
    submissions: [],
    auth: []
  };
  const add = (id, mailbox, subject, date, kw = {}) => {
    const raw = `From: Alice <alice@example.com>\r\nTo: me@example.com\r\nSubject: ${subject}\r\nMessage-ID: <${id}@example.com>\r\nDate: ${new Date(date).toUTCString()}\r\n\r\nHello ${subject}\r\n`;
    st.blobs.set(`b-${id}`, Buffer.from(raw));
    st.emails.set(id, {
      id, blobId: `b-${id}`, threadId: `t-${id}`, mailboxIds: { [mailbox]: true }, keywords: kw, size: raw.length, receivedAt: date,
      messageId: [`${id}@example.com`], inReplyTo: null, from: [{ name: 'Alice', email: 'alice@example.com' }], to: [{ name: '', email: 'me@example.com' }],
      subject, hasAttachment: false, 'header:X-Priority:asText': id === 'e2' ? '1 (Highest)' : null
    });
  };
  add('e1', 'mi', 'First', '2026-12-01T10:00:00Z', { $seen: true, project: true });
  add('e2', 'mi', 'Second', '2026-12-02T10:00:00Z');
  let nextId = 1;
  const methods = {
    'Mailbox/get': () => ({ list: st.mailboxes, state: String(st.state) }),
    'Email/query': (a) => {
      // A FilterCondition, or a FilterOperator (AND) of conditions (RFC 8621 4.4.1).
      const test = (e, f) => {
        if (!f) return true;
        if (f.operator === 'AND') return f.conditions.every((c) => test(e, c));
        if (f.inMailbox && !e.mailboxIds[f.inMailbox]) return false;
        if (f.text && !e.subject.includes(f.text)) return false;
        if (f.header && e.messageId[0] !== f.header[1]) return false;
        if (f.before && !(e.receivedAt < f.before)) return false;
        if (f.notKeyword && e.keywords[f.notKeyword]) return false;
        if (f.hasKeyword && !e.keywords[f.hasKeyword]) return false;
        return true;
      };
      let list = [...st.emails.values()].filter((e) => test(e, a.filter));
      list.sort((x, y) => y.receivedAt.localeCompare(x.receivedAt));
      const pos = a.position || 0;
      return { ids: list.slice(pos, pos + (a.limit || 100)).map((e) => e.id), total: list.length, position: pos };
    },
    'Email/get': (a, results) => {
      const ids = a['#ids'] ? results.get(a['#ids'].resultOf).ids : a.ids;
      return { list: ids.map((id) => st.emails.get(id)).filter(Boolean), state: String(st.state) };
    },
    'Email/set': (a) => {
      const out = { updated: {}, destroyed: [] };
      for (const [id, patch] of Object.entries(a.update || {})) {
        const e = st.emails.get(id);
        for (const [k, v] of Object.entries(patch)) {
          if (k.startsWith('keywords/')) { const kw = k.slice(9); if (v) e.keywords[kw] = true; else delete e.keywords[kw]; } else e[k] = v;
        }
        out.updated[id] = null;
      }
      for (const id of a.destroy || []) { st.emails.delete(id); out.destroyed.push(id); }
      st.state++;
      return out;
    },
    'Email/import': (a) => {
      const created = {};
      for (const [k, x] of Object.entries(a.emails)) {
        const id = `n${nextId++}`;
        const raw = st.blobs.get(x.blobId).toString();
        const subject = /Subject: (.*)/.exec(raw)?.[1] || '';
        st.emails.set(id, { id, blobId: x.blobId, mailboxIds: x.mailboxIds, keywords: x.keywords || {}, receivedAt: x.receivedAt || new Date().toISOString(),
          subject, messageId: [], from: [], to: [], size: raw.length });
        created[k] = { id };
      }
      st.state++;
      return { created };
    },
    'Identity/get': () => ({ list: [{ id: 'i1', name: 'Me', email: 'me@example.com' }] }),
    'EmailSubmission/set': (a, results, refs) => {
      const created = {};
      for (const [k, x] of Object.entries(a.create)) {
        const emailId = x.emailId.startsWith('#') ? refs[x.emailId.slice(1)] : x.emailId;
        st.submissions.push({ ...x, emailId, raw: st.blobs.get(st.emails.get(emailId).blobId).toString() });
        created[k] = { id: `s${st.submissions.length}` };
        if (a.onSuccessDestroyEmail?.includes(`#${k}`)) st.emails.delete(emailId);
      }
      return { created };
    },
    'VacationResponse/get': () => ({ list: [{ id: 'singleton', isEnabled: false }] })
  };
  const server = http.createServer((req, res) => {
    st.auth.push(req.headers.authorization);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type }); res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
      if (req.headers.authorization !== 'Bearer good-token' && req.headers.authorization !== `Basic ${Buffer.from('me@example.com:pw').toString('base64')}`) return send(401, { type: 'unauthorized' });
      const base = `http://127.0.0.1:${server.address().port}`;
      if (req.url === '/.well-known/jmap') {
        return send(200, {
          capabilities: { 'urn:ietf:params:jmap:core': { maxObjectsInGet: 500 }, 'urn:ietf:params:jmap:mail': {}, 'urn:ietf:params:jmap:submission': {} },
          accounts: { A1: { name: 'me', accountCapabilities: { 'urn:ietf:params:jmap:mail': {}, 'urn:ietf:params:jmap:submission': {} } } },
          primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A1' },
          apiUrl: '/api/', downloadUrl: `${base}/download/{accountId}/{blobId}/{name}?type={type}`, uploadUrl: `${base}/upload/{accountId}/`, state: 's1'
        });
      }
      if (req.url.startsWith('/upload/A1/')) {
        const id = `u${nextId++}`;
        st.blobs.set(id, Buffer.concat(chunks));
        return send(201, { accountId: 'A1', blobId: id, type: req.headers['content-type'], size: Buffer.concat(chunks).length });
      }
      const dl = /^\/download\/A1\/([^/]+)\//.exec(req.url);
      if (dl) return st.blobs.has(dl[1]) ? send(200, st.blobs.get(dl[1]), 'message/rfc822') : send(404, {});
      if (req.url === '/api/') {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const results = new Map();
        const refs = {};
        const out = [];
        for (const [name, args, id] of body.methodCalls) {
          assert.strictEqual(args.accountId, 'A1');
          const r = methods[name] ? methods[name](args, results, refs) : null;
          if (!r) { out.push(['error', { type: 'unknownMethod' }, id]); continue; }
          if (name === 'Email/import') for (const [k, v] of Object.entries(r.created)) refs[k] = v.id;
          results.set(id, r);
          out.push([name, { accountId: 'A1', ...r }, id]);
        }
        return send(200, { methodResponses: out, sessionState: 's1' });
      }
      return send(404, {});
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, st, port: server.address().port })));
}

let srv;
let account;
test.before(async () => {
  srv = await jmapServer();
  account = { id: 'jm', email: 'me@example.com', secret: 'good-token', authType: 'token', protocol: 'jmap', incoming: { host: '127.0.0.1', port: srv.port, secure: false } };
});
test.after(() => { srv.server.close(); cache.close(); });

test('JMAP: session URL from a server name, a port or a complete URL', () => {
  assert.strictEqual(jmap.sessionUrl({ incoming: { host: 'api.fastmail.com', port: 443, secure: true } }), 'https://api.fastmail.com/.well-known/jmap');
  assert.strictEqual(jmap.sessionUrl({ incoming: { host: 'mail.example.com', port: 8443, secure: true } }), 'https://mail.example.com:8443/.well-known/jmap');
  assert.strictEqual(jmap.sessionUrl({ incoming: { host: 'localhost', port: 8080, secure: false } }), 'http://localhost:8080/.well-known/jmap');
  assert.strictEqual(jmap.sessionUrl({ incoming: { host: 'https://api.example.com/jmap/session' } }), 'https://api.example.com/jmap/session');
});

test('JMAP: Bcc is removed for the recipients (folded lines too), dates of imports are kept', () => {
  const raw = 'From: a@example.com\r\nTo: b@example.com\r\nBcc: c@example.com,\r\n d@example.com\r\nSubject: Hi\r\n\r\nBcc: stays in the body\r\n';
  const out = jmap.withoutBcc(Buffer.from(raw)).toString();
  assert.ok(!/^Bcc:.*c@example/m.test(out) && !out.includes('d@example.com'));
  assert.ok(out.includes('Subject: Hi') && out.includes('Bcc: stays in the body'));
  assert.strictEqual(jmap.dateOf(Buffer.from('Subject: x\r\nDate: Mon, 14 Dec 2026 10:00:00 +0100\r\n\r\nx')), '2026-12-14T09:00:00Z');
  assert.strictEqual(jmap.dateOf(Buffer.from('Subject: x\r\n\r\nDate: no')), null);
});

test('JMAP: wrong token fails as a sign-in problem', async () => {
  await assert.rejects(jmap.test({ ...account, id: 'bad', secret: 'nope' }), (err) => err.authenticationFailed === true);
});

test('JMAP: folders as a tree with roles, messages page by page with flags, tags and priority', async () => {
  const folders = await jmap.listFolders(account);
  assert.deepStrictEqual(folders.map((f) => [f.path, f.role, f.depth]),
    [['mi', 'inbox', 0], ['md', 'drafts', 0], ['ms', 'sent', 0], ['mp', 'folder', 0], ['mq', 'folder', 1]]);
  const page = await jmap.listMessages(account, 'mi', 0, '', { pageSize: 1 });
  assert.strictEqual(page.total, 2);
  assert.deepStrictEqual(page.messages.map((m) => [m.uid, m.subject, m.priority, m.seen]), [['e2', 'Second', 'high', false]]);
  const all = await jmap.listMessages(account, 'mi', 0, '', { pageSize: 'all' });
  const first = all.messages.find((m) => m.uid === 'e1');
  assert.ok(first.seen && first.tags.includes('project') && !first.tags.includes('$seen'));
  assert.strictEqual(first.messageId, '<e1@example.com>');
  const found = await jmap.listMessages(account, 'mi', 0, 'Sec', {});
  assert.deepStrictEqual(found.messages.map((m) => m.uid), ['e2']);
  // Basic sign-in sends user name and password.
  const basic = { ...account, id: 'jb', authType: 'password', secret: 'pw' };
  assert.strictEqual((await jmap.listFolders(basic)).length, 5);
});

test('JMAP: source, flags, tags, moving, importing, finding by Message-ID, deleting', async () => {
  assert.match((await jmap.rawMessage(account, 'mi', 'e2')).toString(), /Subject: Second/);
  await jmap.setFlags(account, 'mi', 'e2', { seen: true, flagged: true });
  assert.ok(srv.st.emails.get('e2').keywords.$seen && srv.st.emails.get('e2').keywords.$flagged);
  await jmap.setFlags(account, 'mi', 'e2', { junk: true });
  assert.ok(srv.st.emails.get('e2').keywords.$junk && !srv.st.emails.get('e2').keywords.$notjunk);
  const tags = await jmap.setTags(account, 'mi', 'e2', [{ keyword: '$label1', name: 'Important' }], []);
  assert.deepStrictEqual(tags, ['$label1']);
  assert.strictEqual(await jmap.moveMessage(account, 'mi', 'e2', 'mp'), 'e2');
  assert.deepStrictEqual(srv.st.emails.get('e2').mailboxIds, { mp: true });
  assert.strictEqual(await jmap.findByMessageId(account, 'mp', '<e2@example.com>'), 'e2');
  const { uid } = await jmap.append(account, 'mq', Buffer.from('Subject: Old\r\nDate: Mon, 14 Dec 2026 10:00:00 +0000\r\n\r\nx'), { seen: false });
  assert.strictEqual(srv.st.emails.get(uid).receivedAt, '2026-12-14T10:00:00Z');
  assert.ok(!srv.st.emails.get(uid).keywords.$seen);
  await jmap.expunge(account, 'mq', uid);
  assert.ok(!srv.st.emails.has(uid));
});

test('JMAP: sending submits the message without Bcc and files the full copy in Sent', async () => {
  const raw = Buffer.from('From: Me <me@example.com>\r\nTo: bob@example.com\r\nBcc: carol@example.com\r\nSubject: Out\r\n\r\nHi\r\n');
  await jmap.send(account, { from: 'Me <me@example.com>', to: 'bob@example.com', bcc: ['carol@example.com'] }, raw, 'ms');
  const sub = srv.st.submissions.at(-1);
  assert.strictEqual(sub.identityId, 'i1');
  assert.deepStrictEqual(sub.envelope.rcptTo.map((r) => r.email).sort(), ['bob@example.com', 'carol@example.com']);
  assert.ok(!/Bcc:/i.test(sub.raw));
  // The submitted copy is gone from Drafts, the full copy is in Sent.
  assert.ok(![...srv.st.emails.values()].some((e) => e.mailboxIds.md));
  const sentCopy = [...srv.st.emails.values()].find((e) => e.mailboxIds.ms);
  assert.match(srv.st.blobs.get(sentCopy.blobId).toString(), /Bcc: carol@example.com/);
});

test('JMAP: change detection follows the state of the Emails', async () => {
  const a = await jmap.changes(account, null);
  assert.strictEqual(a.changed, false);
  assert.strictEqual((await jmap.changes(account, a.cursor)).changed, false);
  await jmap.setFlags(account, 'mi', 'e1', { flagged: true });
  assert.strictEqual((await jmap.changes(account, a.cursor)).changed, true);
});

test('JMAP accounts: presets, backend choice, out-of-office reply through JMAP', () => {
  assert.strictEqual(PROVIDERS.fastmail.protocol, 'jmap');
  assert.deepStrictEqual(PROVIDERS.fastmail.auth, ['token']);
  assert.strictEqual(PROVIDERS.fastmail.incoming.host, 'api.fastmail.com');
  assert.ok(PROVIDERS.jmap.custom && PROVIDERS.jmap.auth.includes('password'));
  assert.strictEqual(guessProvider('someone@fastmail.com'), 'fastmail');
  assert.strictEqual(backendName({ protocol: 'jmap' }), 'jmap');
  assert.strictEqual(backendName({ protocol: 'imap' }), 'imap');
  assert.strictEqual(META.jmap.name, jmap.name);
  assert.strictEqual(META.jmap.TRASH, jmap.TRASH);
  assert.strictEqual(vacation.methodOf({ protocol: 'jmap', provider: 'fastmail' }), 'jmap');
});

test('System search: files with sender, subject and text; updated, and only own files removed', async () => {
  const dir = path.join(userData, 'syssearch');
  const rows = new Map([
    [1, { account: 'a1', folder: 'INBOX', uid: '7', summary: JSON.stringify({ subject: 'Rechnung Dezember', from: { name: 'Shop', address: 'shop@example.com' }, to: [{ address: 'me@example.com' }], date: '2026-12-10T08:00:00Z', messageId: '<r1@example.com>' }), body: 'Betrag 42 Euro' }],
    [2, { account: 'a1', folder: 'Archiv/2026', uid: '"x1"', summary: JSON.stringify({ subject: 'Reise: Plan / Hotel', from: { address: 'travel@example.com' }, to: [], date: '2026-12-11T08:00:00Z' }), body: '' }]
  ]);
  const res = await sysindex.sync(dir, [1, 2], (id) => rows.get(id));
  assert.deepStrictEqual([res.written, res.total], [2, 2]);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.eml'));
  assert.strictEqual(files.length, 2);
  const bill = files.find((f) => f.startsWith('Rechnung Dezember'));
  assert.ok(bill && !files.some((f) => f.includes('/')));
  const text = fs.readFileSync(path.join(dir, bill), 'utf8');
  assert.match(text, /Subject: Rechnung Dezember/);
  assert.match(text, /Betrag 42 Euro/);
  assert.match(text, /shop@example\.com/);
  assert.deepStrictEqual(sysindex.refOf(Buffer.from(text)), { accountId: 'a1', folder: 'INBOX', uid: 7 });
  assert.deepStrictEqual(sysindex.decodeRef(sysindex.encodeRef('a1', 'Archiv/2026', 'x1')), { accountId: 'a1', folder: 'Archiv/2026', uid: 'x1' });
  // Real account ids are long: the header stays on one line, and a value
  // folded by another program is still read.
  const longRow = { account: 'c5b917c8-2ca9-4c69-afdc-d400d909ac17', folder: 'Projekte/Kunden/2026', uid: 'M1234567890abcdef', summary: { subject: 'x', date: '2026-12-01T00:00:00Z' }, body: '' };
  const longFile = (await sysindex.buildFile(longRow)).toString();
  assert.deepStrictEqual(sysindex.refOf(Buffer.from(longFile)), { accountId: longRow.account, folder: longRow.folder, uid: longRow.uid });
  const value = sysindex.encodeRef('a', 'b', 1);
  assert.deepStrictEqual(sysindex.refOf(Buffer.from(`Subject: y\r\nX-MailSpace-Ref:\r\n ${value}\r\n\r\nbody`)), { accountId: 'a', folder: 'b', uid: 1 });
  assert.ok(fs.existsSync(path.join(dir, 'README.txt')));

  // Unchanged: nothing written again. A foreign file is never touched.
  fs.writeFileSync(path.join(dir, 'mine.eml'), 'not from MailSpace');
  assert.strictEqual((await sysindex.sync(dir, [1, 2], (id) => rows.get(id))).written, 0);
  // Message 2 left the cache, message 1 got its text: 1 written, 1 removed.
  rows.get(1).body = 'Betrag 43 Euro';
  const res2 = await sysindex.sync(dir, [1], (id) => rows.get(id));
  assert.deepStrictEqual([res2.written, res2.removed, res2.total], [1, 1, 1]);
  assert.match(fs.readFileSync(path.join(dir, bill), 'utf8'), /43 Euro/);
  assert.ok(fs.existsSync(path.join(dir, 'mine.eml')));
  // Switching off removes the own files and keeps the foreign one (and the folder).
  assert.strictEqual(sysindex.clear(dir), 1);
  assert.deepStrictEqual(fs.readdirSync(dir), ['mine.eml']);
  fs.rmSync(path.join(dir, 'mine.eml'));
  sysindex.clear(dir);
  assert.ok(!fs.existsSync(dir));
});

test('System search: the cache offers its messages newest first, without trash and junk', () => {
  cache.setDirectory(path.join(userData, 'cache'));
  const m = (uid, date, extra = {}) => ({ uid, subject: `S${uid}`, from: { address: 'a@example.com' }, to: [], date, seen: true, ...extra });
  cache.saveList('acc', 'INBOX', 0, { total: 2, messages: [m(1, '2026-12-01T00:00:00Z'), m(2, '2026-12-03T00:00:00Z')] });
  cache.saveList('acc', 'Trash', 0, { total: 1, messages: [m(3, '2026-12-04T00:00:00Z')] });
  const ids = cache.indexIds([{ id: 'acc', exclude: ['Trash'] }], 10);
  const rows = ids.map((id) => cache.indexRow(id));
  assert.deepStrictEqual(rows.map((r) => JSON.parse(r.uid)), [2, 1]);
  assert.strictEqual(JSON.parse(rows[0].summary).subject, 'S2');
  assert.deepStrictEqual(cache.indexIds([], 10), []);
  assert.strictEqual(cache.indexRow(999999), null);
});

test('3.2.0 texts exist in all 15 languages with their placeholders', () => {
  const keys = ['jmapOther', 'apiToken', 'fastmailHint', 'jmapHint', 'jmapHostPh', 'vacationHintJmap', 'fileViewNote', 'noMessagesInFiles',
    'systemSearchSetting', 'systemSearchHint', 'systemSearchFolder', 'showFolder', 'systemSearchNotYet', 'errNoSubmission'];
  for (const lang of Object.keys(i18n.STRINGS)) {
    for (const k of keys) assert.ok(i18n.STRINGS[lang][k], `${lang}.${k}`);
    assert.ok(i18n.STRINGS[lang].systemSearchFolder.includes('{dir}'), lang);
  }
  assert.strictEqual(i18n.ERROR_TEXTS.NO_SUBMISSION, 'errNoSubmission');
});
