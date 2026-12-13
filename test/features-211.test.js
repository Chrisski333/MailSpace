'use strict';
/**
 * Tests for the features of 2.1.1:
 *  - cache.js: storing listings, UIDVALIDITY, removed messages, sources,
 *    full-text search (accents, word beginnings, hostile input), flags,
 *    moving and purging;
 *  - mail.js with the cache: offline fallback (folders, lists, sources,
 *    search), background download and the "offline" event;
 *  - spam: "Mark as spam" moves to the spam folder, "Not spam" moves back
 *    to the folder the message came from;
 *  - main.js registers every IPC channel exactly once (a duplicate
 *    registration aborts the start-up of the background services).
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-211-'));
const accounts = {
  pop: { id: 'pop', email: 'me@example.invalid', name: 'Me', protocol: 'pop3', authType: 'password', secret: 'x' },
  ms: { id: 'ms', email: 'me@example.invalid', protocol: 'imap', api: 'graph', authType: 'oauth2', oauthProvider: 'microsoft' }
};
const settings = { oauth: {} };
const spamOrigins = {};
const storeMock = {
  getAccount: (id) => accounts[id],
  getSettings: () => settings,
  getRuleSeen: () => null, addRuleSeen: () => {}, mdnHandled: () => false, setMdnHandled: () => {},
  rememberSpamOrigin: (id, messageId, folder) => { if (messageId) spamOrigins[`${id}|${messageId}`] = folder; },
  takeSpamOrigin: (id, messageId) => { const f = spamOrigins[`${id}|${messageId}`] || null; delete spamOrigins[`${id}|${messageId}`]; return f; }
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => userData }, safeStorage: {}, shell: {} };
  if (request === './store' || request === '../store') return storeMock;
  if (request === './oauth' || request === '../oauth') return { getAccessToken: async () => 'TOKEN', invalidate: () => {} };
  return origLoad.call(this, request, parent, isMain);
};
const mail = require('../src/main/mail');
const cache = require('../src/main/cache');
Module._load = origLoad;

// Wait for background downloads, then close the cache database: Windows
// cannot delete files that are still open.
test.after(async () => {
  await Promise.all(Object.keys(accounts).map((id) => mail.prefetchDone(id)));
  // End the services (in-process here): they close their database connections.
  require('../src/main/workers/host').stopAll();
  cache.close();
  fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const raw = (n, body = `Body ${n}`) => `From: Friend <f@example.invalid>\r\nTo: me@example.invalid\r\nSubject: Hi ${n}\r\n` +
  `Message-ID: <n${n}@example.invalid>\r\nDate: Mon, 1 Jan 2024 10:0${n}:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n`;
const summary = (uid, day, extra = {}) => ({
  uid, subject: `Subject ${uid}`, from: { name: 'Friend', address: 'f@example.invalid' }, to: [],
  date: `2024-01-${String(day).padStart(2, '0')}T10:00:00.000Z`, seen: false, flagged: false, answered: false, size: 100,
  messageId: `<m${uid}@example.invalid>`, inReplyTo: '', threadId: '', ...extra
});

test('cache: listings, UIDVALIDITY, removed messages, flags, move and purge', () => {
  cache.saveList('a', 'INBOX', 0, { total: 3, validity: '7', messages: [summary(3, 3), summary(2, 2), summary(1, 1)] });
  let page = cache.getList('a', 'INBOX');
  assert.deepStrictEqual(page.messages.map((m) => m.uid), [3, 2, 1]);
  assert.strictEqual(page.total, 3);
  assert.ok(cache.hasList('a', 'INBOX'));

  // Message 2 was deleted on the server: the complete listing no longer has it.
  cache.saveList('a', 'INBOX', 0, { total: 2, validity: '7', messages: [summary(3, 3), summary(1, 1)] });
  assert.deepStrictEqual(cache.getList('a', 'INBOX').messages.map((m) => m.uid), [3, 1]);

  // Only the newest page is known: older cached messages are kept.
  cache.saveList('a', 'INBOX', 0, { total: 10, validity: '7', messages: [summary(4, 4)] });
  assert.deepStrictEqual(cache.getList('a', 'INBOX').messages.map((m) => m.uid), [4, 3, 1]);

  cache.setFlags('a', 'INBOX', 4, { seen: true, flagged: true });
  assert.deepStrictEqual([cache.getList('a', 'INBOX').messages[0].seen, cache.getList('a', 'INBOX').messages[0].flagged], [true, true]);

  // Moving keeps the entry when the new uid is known, drops it otherwise.
  cache.moveMessage('a', 'INBOX', 4, 'Archive', 40);
  assert.deepStrictEqual(cache.getList('a', 'Archive').messages.map((m) => m.uid), [40]);
  cache.moveMessage('a', 'INBOX', 3, 'Archive', null);
  assert.deepStrictEqual(cache.getList('a', 'INBOX').messages.map((m) => m.uid), [1]);

  // UIDVALIDITY changed: the uids mean other messages now.
  cache.saveList('a', 'INBOX', 0, { total: 1, validity: '8', messages: [summary(1, 5, { subject: 'New one' })] });
  page = cache.getList('a', 'INBOX');
  assert.deepStrictEqual(page.messages.map((m) => m.subject), ['New one']);

  cache.saveFolders('a', [{ path: 'INBOX', role: 'inbox' }]);
  assert.deepStrictEqual(cache.getFolders('a'), [{ path: 'INBOX', role: 'inbox' }]);
  cache.pruneFolders('a', ['INBOX']);
  assert.strictEqual(cache.getList('a', 'Archive').total, 0);
  cache.purge('a');
  assert.strictEqual(cache.getFolders('a'), null);
  assert.strictEqual(cache.getList('a', 'INBOX').total, 0);
});

test('cache: sources and full-text search', async () => {
  const { simpleParser } = require('mailparser');
  cache.saveList('s', 'INBOX', 0, { total: 2, messages: [summary('x1', 2), summary('x2', 1, { subject: 'Invoice December' })] });
  const body = 'Die Größe der Lieferung ist "fragil" – Treffen im Café.';
  const source = Buffer.from(raw(1, body));
  cache.saveRaw('s', 'INBOX', 'x1', source, await simpleParser(source));
  assert.ok(cache.getRaw('s', 'INBOX', 'x1').equals(source));
  assert.deepStrictEqual(cache.missingRaw('s', 'INBOX', ['x1', 'x2']), ['x2']);

  // The search runs in the search process, on a connection of its own.
  const searcher = require('../src/main/workers/search-service').create({ inUtility: false });
  const search = (ids, q, opts) => searcher.search(ids, q, opts);
  const uids = (q, opts) => search(['s'], q, opts).map((m) => m.uid);
  assert.deepStrictEqual(uids('Größe liefer'), ['x1'], 'word beginnings match');
  assert.deepStrictEqual(uids('cafe'), ['x1'], 'accents are ignored');
  assert.deepStrictEqual(uids('invoice'), ['x2'], 'subjects of messages without cached source');
  assert.deepStrictEqual(uids('friend'), ['x1', 'x2'], 'sender names');
  assert.deepStrictEqual(uids('fragil', { folder: 'Other' }), [], 'folder filter');
  assert.deepStrictEqual(search(['s'], 'fragil')[0].accountId, 's');
  // FTS5 syntax in the input is treated as text, never as a query.
  assert.deepStrictEqual(uids('"fragil"'), ['x1'], 'quotes are only text');
  for (const q of ['"', 'a OR b', 'NEAR(x y)', 'x*', '-x', 'col:x', '^x', '( ) "']) assert.doesNotThrow(() => search(['s'], q), q);
  assert.strictEqual(cache.ftsQuery('a "b" c'), '"a"* "b"* "c"*');
  searcher.close();

  const st = cache.stats();
  assert.ok(st.messages >= 2 && st.offline >= 1 && st.bytes > 0);
});

/** fetch() of the Graph API; `online` switches the network on and off. */
function graphFetch(t) {
  const state = { online: true, calls: [] };
  const routes = {
    'GET /v1.0/me/mailFolders/inbox': () => ({ id: 'IN' }),
    'GET /v1.0/me/mailFolders/junkemail': () => ({ id: 'JU' }),
    'GET /v1.0/me/mailFolders/(drafts|sentitems|deleteditems|archive)': () => ({ id: 'X' + Math.random() }),
    'GET /v1.0/me/mailFolders': () => ({ value: [
      { id: 'IN', displayName: 'Inbox', unreadItemCount: 1, childFolderCount: 0 },
      { id: 'JU', displayName: 'Junk', unreadItemCount: 0, childFolderCount: 0 },
      { id: 'P', displayName: 'Projects', unreadItemCount: 0, childFolderCount: 0 }] }),
    'GET /v1.0/me/mailFolders/IN': () => ({ totalItemCount: 1 }),
    'GET /v1.0/me/mailFolders/IN/messages': () => ({ value: [{ id: 'M1', subject: 'Hi 1', from: { emailAddress: { name: 'F', address: 'f@example.invalid' } },
      receivedDateTime: '2024-01-01T10:01:00Z', isRead: false, flag: { flagStatus: 'notFlagged' }, internetMessageId: '<n1@example.invalid>', conversationId: 'C1' }] }),
    'GET /v1.0/me/messages/M1/\\$value': () => Buffer.from(raw(1, 'Quarterly roadmap attached')),
    'POST /v1.0/me/messages/M1/move': () => ({ id: 'M1j' }),
    'POST /v1.0/me/messages/M1j/move': () => ({ id: 'M1p' }),
    'PATCH /v1.0/me/messages/.*': () => ({})
  };
  const real = global.fetch;
  global.fetch = async (url, init = {}) => {
    if (!state.online) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    const u = new URL(url);
    const key = `${init.method || 'GET'} ${u.pathname}`;
    state.calls.push({ key, init });
    const route = Object.keys(routes).find((r) => new RegExp(`^${r}$`).test(key));
    if (!route) return new Response(JSON.stringify({ error: { message: `no route ${key}` } }), { status: 404 });
    const body = routes[route]();
    if (Buffer.isBuffer(body)) return new Response(body, { status: 200 });
    return new Response(body === null ? null : JSON.stringify(body), { status: body === null ? 204 : 200 });
  };
  t.after(() => { global.fetch = real; });
  return state;
}

test('mail + cache: offline folders, lists, reading and search', async (t) => {
  const net = graphFetch(t);
  const events = [];
  mail.events.on('offline', (id, offline) => events.push([id, offline]));

  const folders = await mail.listFolders('ms');
  assert.ok(folders.some((f) => f.role === 'junk'));
  await mail.listMessages('ms', 'IN', 0);
  await mail.prefetchDone('ms');
  assert.ok(net.calls.some((c) => c.key === 'GET /v1.0/me/messages/M1/$value'), 'downloaded in the background');
  assert.deepStrictEqual((await mail.cachedList('ms', 'IN')).messages.map((m) => m.uid), ['M1']);
  assert.deepStrictEqual((await mail.cachedFolders('ms')).map((f) => f.path), ['IN', 'JU', 'P']);

  // No connection: everything comes from the cache.
  net.online = false;
  const offFolders = await mail.listFolders('ms');
  assert.deepStrictEqual(offFolders.map((f) => f.path), ['IN', 'JU', 'P']);
  const offList = await mail.listMessages('ms', 'IN', 0);
  assert.strictEqual(offList.offline, true);
  assert.deepStrictEqual(offList.messages.map((m) => m.uid), ['M1']);
  const m = await mail.getMessage('ms', 'IN', 'M1');
  assert.strictEqual(m.subject, 'Hi 1');
  assert.match(m.text, /Quarterly roadmap/);
  const found = await mail.listMessages('ms', 'IN', 0, 'roadmap');
  assert.deepStrictEqual(found.messages.map((x) => x.uid), ['M1'], 'offline search in the folder');
  const all = await mail.searchAll(['ms'], 'quarterly');
  assert.deepStrictEqual(all.messages.map((x) => [x.accountId, x.folder, x.uid]), [['ms', 'IN', 'M1']]);
  await assert.rejects(mail.getMessage('ms', 'P', 'unknown'), (err) => err.code === 'OFFLINE');
  assert.deepStrictEqual(events.at(-1), ['ms', true]);

  // Back online.
  net.online = true;
  await mail.listFolders('ms');
  assert.deepStrictEqual(events.at(-1), ['ms', false]);

  // Cache switched off: nothing is read from it any more.
  settings.offlineCache = false;
  assert.strictEqual(await mail.cachedList('ms', 'IN'), null);
  net.online = false;
  await assert.rejects(mail.listMessages('ms', 'IN', 0));
  net.online = true;
  settings.offlineCache = true;
});

test('spam: to the spam folder and back to where it came from', async (t) => {
  // Graph: the message gets a new id with every move.
  const net = graphFetch(t);
  const marked = await mail.markSpam('ms', 'IN', 'M1', { messageId: '<n1@example.invalid>' });
  assert.deepStrictEqual(marked, { folder: 'JU', uid: 'M1j' });
  assert.strictEqual(JSON.parse(net.calls.find((c) => c.key === 'POST /v1.0/me/messages/M1/move').init.body).destinationId, 'JU');
  assert.strictEqual(spamOrigins['ms|<n1@example.invalid>'], 'IN');
  // Pretend the user had marked it as spam from "Projects".
  spamOrigins['ms|<n1@example.invalid>'] = 'P';
  const back = await mail.unmarkSpam('ms', 'JU', 'M1j', { messageId: '<n1@example.invalid>' });
  assert.deepStrictEqual(back, { folder: 'P', uid: 'M1p' });
  assert.strictEqual(spamOrigins['ms|<n1@example.invalid>'], undefined, 'origin is forgotten afterwards');

  // POP3 (local store): spam folder exists; unknown origin -> inbox.
  const dir = path.join(userData, 'spam-import');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'a.eml'), raw(5));
  // (Listing the POP3 inbox would contact the server, so a folder is used.)
  await mail.createFolder('pop', '', 'Work');
  await mail.importFiles('pop', 'Work', [dir]);
  const uid = (await mail.listMessages('pop', 'Work')).messages.find((x) => x.subject === 'Hi 5').uid;
  const r1 = await mail.markSpam('pop', 'Work', uid, { messageId: '<n5@example.invalid>' });
  assert.strictEqual(r1.folder, 'Junk');
  assert.ok((await mail.listMessages('pop', 'Junk')).messages.some((x) => x.uid === uid));
  const r2 = await mail.unmarkSpam('pop', 'Junk', uid, { messageId: '<n5@example.invalid>' });
  assert.strictEqual(r2.folder, 'Work');
  assert.ok((await mail.listMessages('pop', 'Work')).messages.some((x) => x.uid === uid));
  // Origin unknown: back to the inbox.
  await mail.markSpam('pop', 'Work', uid, {});
  assert.strictEqual((await mail.unmarkSpam('pop', 'Junk', uid, {})).folder, 'INBOX');
});

test('main.js registers every IPC channel once', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  const channels = [...src.matchAll(/handle\('([^']+)'/g)].map((m) => m[1]);
  const dupes = channels.filter((c, i) => channels.indexOf(c) !== i);
  assert.deepStrictEqual(dupes, []);
  // Every channel the preload script calls is handled.
  const preload = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload', 'preload.js'), 'utf8');
  const used = [...preload.matchAll(/call\('([^']+)'/g)].map((m) => m[1]);
  assert.deepStrictEqual(used.filter((c) => !channels.includes(c)), []);
});
