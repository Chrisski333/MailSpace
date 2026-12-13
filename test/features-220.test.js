'use strict';
/**
 * Features of 2.2.0 that run without a window:
 *  - the message protocol between the processes (workers/rpc.js): errors
 *    keep their codes, Buffers arrive as Buffers, a process that ended
 *    fails its waiting requests;
 *  - page sizes per account (backends/paging.js, store.js, the backends
 *    and mail.js), including "all";
 *  - the cache, search and import/export services;
 *  - "Load more" is the last entry of the message list.
 * The services run in-process here (no Electron); host.js starts the same
 * code in separate utility processes in the app (checked end-to-end).
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-220-'));
const accounts = {
  pop: { id: 'pop', email: 'me@example.invalid', name: 'Me', protocol: 'pop3', authType: 'password', secret: 'x', pageSize: 25 },
  ms: { id: 'ms', email: 'me@example.invalid', protocol: 'imap', api: 'graph', authType: 'oauth2', oauthProvider: 'microsoft', pageSize: 25 },
  gm: { id: 'gm', email: 'me@example.invalid', protocol: 'imap', api: 'gmail', authType: 'oauth2', oauthProvider: 'google', pageSize: 'all' }
};
const settings = { oauth: {}, offlineDownload: false };
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => userData }, safeStorage: {}, shell: {} };
  if (request === './store' || request === '../store') return { getAccount: (id) => accounts[id], getSettings: () => settings, getRuleSeen: () => null, addRuleSeen: () => {}, mdnHandled: () => false, setMdnHandled: () => {} };
  if (request === './oauth' || request === '../oauth') return { getAccessToken: async () => 'TOKEN', invalidate: () => {} };
  return origLoad.call(this, request, parent, isMain);
};
const mail = require('../src/main/mail');
const host = require('../src/main/workers/host');
const cache = require('../src/main/cache');
Module._load = origLoad;

const rpc = require('../src/main/workers/rpc');
const paging = require('../src/main/backends/paging');

test.after(async () => {
  for (const id of Object.keys(accounts)) await mail.prefetchDone(id);
  host.stopAll();
  cache.close();
  fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const raw = (n) => `From: Friend <f@example.invalid>\r\nTo: me@example.invalid\r\nSubject: Hi ${n}\r\nMessage-ID: <n${n}@example.invalid>\r\n` +
  `Date: Mon, 1 Jan 2024 10:${String(n % 60).padStart(2, '0')}:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nBody ${n} Kolibri\r\n`;

test('rpc: answers, error codes, Buffers and ended processes', async () => {
  const [a, b] = rpc.memoryPair();
  const caller = new rpc.Endpoint(a);
  new rpc.Endpoint(b, { // eslint-disable-line no-new
    echo: (x) => x,
    buffer: () => Buffer.from('raw source'),
    fail: () => { throw Object.assign(new Error('Server not found'), { code: 'ENOTFOUND', vars: { host: 'x' }, explained: true, cause: { code: 'EAI_AGAIN' }, secretObject: { a: 1 } }); },
    hang: () => new Promise(() => {})
  });
  assert.deepStrictEqual(await caller.call('echo', { a: [1, 'b'] }), { a: [1, 'b'] });
  const buf = await caller.call('buffer');
  assert.ok(Buffer.isBuffer(buf), 'Buffers arrive as Buffers');
  assert.strictEqual(buf.toString(), 'raw source');
  // Buffers sent as arguments arrive as Buffers as well.
  assert.ok(Buffer.isBuffer(await caller.call('echo', Buffer.from('x'))));
  await assert.rejects(caller.call('fail'), (err) => err instanceof Error && err.code === 'ENOTFOUND' && err.vars.host === 'x' &&
    err.explained === true && err.cause.code === 'EAI_AGAIN' && err.secretObject === undefined);
  await assert.rejects(caller.call('nothing'), (err) => err.code === 'NO_METHOD');
  // The other side ended: waiting and later calls fail with WORKER_EXIT.
  const waiting = caller.call('hang');
  caller.fail(Object.assign(new Error('gone'), { code: 'WORKER_EXIT' }));
  await assert.rejects(waiting, (err) => err.code === 'WORKER_EXIT');
  await assert.rejects(caller.call('echo', 1), (err) => err.code === 'WORKER_EXIT');
  // Values that cannot be sent are refused like postMessage() does.
  await assert.rejects(new rpc.Endpoint(rpc.memoryPair()[0]).call('echo', () => {}));
});

test('paging: page sizes and ranges, "all" has a single page', () => {
  assert.deepStrictEqual(paging.PAGE_SIZES, [25, 50, 100, 200, 'all']);
  assert.strictEqual(paging.pageSize({}), 50);
  assert.strictEqual(paging.pageSize({ pageSize: 200 }), 200);
  assert.strictEqual(paging.pageSize({ pageSize: 'all' }), Infinity);
  assert.strictEqual(paging.pageSize({ pageSize: -3 }), 50);
  assert.deepStrictEqual(paging.pageRange(2, 25), [50, 75]);
  assert.deepStrictEqual(paging.pageRange(0, Infinity), [0, Infinity]);
  assert.deepStrictEqual(paging.pageRange(1, Infinity), [0, 0]);
});

test('store: only the offered page sizes are saved', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-size-'));
  const load = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return { app: { getPath: () => dir }, safeStorage: { isEncryptionAvailable: () => false } };
    return load.call(this, request, parent, isMain);
  };
  delete require.cache[require.resolve('../src/main/store')];
  const store = require('../src/main/store');
  Module._load = load;
  try {
    const id = store.saveAccount({ email: 'p@example.invalid', incoming: { host: 'imap.example.invalid' } });
    const get = () => store.listAccounts().find((a) => a.id === id);
    assert.strictEqual(get().pageSize, undefined, 'older accounts have none (50 is used)');
    for (const [given, saved] of [[100, 100], ['200', 200], ['all', 'all'], [7, 50], ['x', 50], [25, 25]]) {
      store.saveAccount({ id, pageSize: given });
      assert.strictEqual(get().pageSize, saved, String(given));
    }
    store.saveAccount({ id, label: 'Work' });
    assert.strictEqual(get().pageSize, 25, 'kept when not given');
  } finally {
    delete require.cache[require.resolve('../src/main/store')];
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('names.js knows the facts the backends export', () => {
  const { META } = require('../src/main/backends/names');
  for (const [kind, file] of [['graph', 'graph'], ['gmail', 'gmail'], ['imap', 'imap'], ['pop3', 'local']]) {
    const b = require(`../src/main/backends/${file}`);
    assert.strictEqual(META[kind].name, b.name);
    assert.strictEqual(META[kind].TRASH, b.TRASH);
  }
});

test('POP3 store: the account\'s page size, and "all"', async () => {
  const dir = path.join(userData, 'import');
  fs.mkdirSync(dir);
  for (let n = 1; n <= 30; n++) fs.writeFileSync(path.join(dir, `${String(n).padStart(2, '0')}.eml`), raw(n));
  assert.strictEqual(await mail.importFiles('pop', 'Trash', [dir]), 30, 'import in portions through the import/export service');
  let res = await mail.listMessages('pop', 'Trash', 0);
  assert.deepStrictEqual([res.total, res.messages.length], [30, 25]);
  res = await mail.listMessages('pop', 'Trash', 1);
  assert.strictEqual(res.messages.length, 5);
  accounts.pop.pageSize = 'all';
  res = await mail.listMessages('pop', 'Trash', 0);
  assert.strictEqual(res.messages.length, 30);
  assert.strictEqual((await mail.listMessages('pop', 'Trash', 1)).messages.length, 0);
  // Export through the import/export service: one mbox entry per message, file 0600.
  const file = path.join(userData, 'out.mbox');
  assert.strictEqual(await mail.exportFolder('pop', 'Trash', file), 30);
  assert.strictEqual((fs.readFileSync(file, 'latin1').match(/^From /gm) || []).length, 30);
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  // POP3 accounts are searched in their own store, in all folders.
  const found = await mail.searchAll(['pop'], 'Hi 7');
  assert.ok(found.messages.some((m) => m.subject === 'Hi 7' && m.folder === 'Trash'));
});

/** fetch() that answers like Graph and Gmail and records the requests. */
function fakeFetch(t) {
  const calls = [];
  const real = global.fetch;
  const json = (o) => new Response(JSON.stringify(o), { status: 200 });
  const gmsg = (id) => ({ id, labelIds: ['INBOX'], internalDate: String(Date.UTC(2024, 0, 1) + Number(id.slice(1)) * 1000),
    payload: { headers: [{ name: 'Subject', value: `G ${id}` }, { name: 'From', value: 'f@example.invalid' }] } });
  global.fetch = async (url) => {
    const u = new URL(url);
    calls.push(`${u.pathname}${u.search}`);
    if (u.pathname === '/v1.0/me/mailFolders/IN') return json({ totalItemCount: 1500 });
    if (u.pathname === '/v1.0/me/mailFolders/IN/messages') {
      // "all": two parts linked through @odata.nextLink.
      const skip = Number(u.searchParams.get('$skip') || 0);
      const top = Number(u.searchParams.get('$top'));
      const value = Array.from({ length: Math.min(top, 1500 - skip) }, (_, i) => ({ id: `M${skip + i}`, receivedDateTime: '2024-01-01T10:00:00Z' }));
      const next = skip + top < 1500 && u.searchParams.get('all') ? `https://graph.microsoft.com/v1.0/me/mailFolders/IN/messages?$top=${top}&$skip=${skip + top}&all=1` : undefined;
      return json({ value, '@odata.nextLink': next });
    }
    if (u.pathname === '/gmail/v1/users/me/messages') {
      const token = u.searchParams.get('pageToken');
      const page = token ? Number(token) : 0;
      return json({ messages: [{ id: `m${page * 2}` }, { id: `m${page * 2 + 1}` }], nextPageToken: page < 2 ? String(page + 1) : undefined, resultSizeEstimate: 6 });
    }
    if (u.pathname.startsWith('/gmail/v1/users/me/messages/')) return json(gmsg(u.pathname.split('/').pop()));
    if (u.pathname.startsWith('/gmail/v1/users/me/labels/')) return json({ messagesTotal: 6 });
    return new Response('{}', { status: 404 });
  };
  t.after(() => { global.fetch = real; });
  return calls;
}

test('Graph and Gmail load the account\'s page size, and "all"', async (t) => {
  const calls = fakeFetch(t);
  let res = await mail.listMessages('ms', 'IN', 1);
  assert.ok(calls.some((c) => c.includes('$top=25') && c.includes('$skip=25')), calls.join('\n'));
  assert.strictEqual(res.messages.length, 25);
  // "all": Graph's 1000 per request, then the next part through nextLink.
  const graph = require('../src/main/backends/graph');
  const origAll = graph.listMessages;
  res = await origAll({ ...accounts.ms }, 'IN', 0, '', { pageSize: 'all' });
  assert.ok(calls.some((c) => c.includes('$top=1000')));
  assert.ok(res.messages.length >= 1000);
  // Gmail "all": every page token is followed (3 pages of 2).
  res = await mail.listMessages('gm', 'INBOX', 0);
  assert.strictEqual(res.messages.length, 6);
  assert.strictEqual(res.total, 6);
  assert.ok(calls.some((c) => c.includes('maxResults=500')));
  assert.strictEqual((await mail.listMessages('gm', 'INBOX', 1)).messages.length, 0);
});

test('cache and search services: storing, searching from a second connection, clearing', async () => {
  const services = { cache: require('../src/main/workers/cache-service'), search: require('../src/main/workers/search-service') };
  const c = services.cache.create({ inUtility: false });
  const s = services.search.create({ inUtility: false });
  c.saveList('x', 'INBOX', 0, { total: 1, messages: [{ uid: 9, subject: 'Report', from: { name: 'A', address: 'a@example.invalid' }, to: [], date: '2024-01-02T00:00:00.000Z' }] });
  assert.strictEqual(await c.storeRaw('x', 'INBOX', 9, Buffer.from(raw(9))), true);
  assert.ok(Buffer.isBuffer(c.getRaw('x', 'INBOX', 9)));
  assert.strictEqual(c.getList('x', 'nothing', 0, 50), null, 'nothing cached: null');
  assert.strictEqual(c.getList('x', 'INBOX', 0, -1).messages.length, 1, '-1 means no limit');
  // The search process has its own connection and sees the stored text.
  assert.deepStrictEqual(s.search(['x'], 'kolibri').map((m) => m.uid), [9]);
  assert.deepStrictEqual(s.search(['other'], 'kolibri'), []);
  // Clearing: every connection to the file must be closed first (Windows
  // cannot delete an open file). mail.clearCache() closes the search
  // service's connection itself; this second one belongs to the test.
  s.close();
  await mail.clearCache();
  assert.strictEqual((await mail.cacheStats()).messages, 0);
  assert.deepStrictEqual(s.search(['x'], 'kolibri'), []);
});

test('every account has its own service instance', async () => {
  // In the app each account is a separate process; in-process each gets
  // its own service object (own download queue and watcher).
  const a = host.account('pop');
  const b = host.account('ms');
  a.endpoint(); b.endpoint();
  assert.notStrictEqual(a.inner.handlers, b.inner.handlers);
  assert.deepStrictEqual(host.processes().filter((p) => p.kind === 'account').map((p) => p.key).sort(), ['gm', 'ms', 'pop']);
  host.stopAccount('ms');
  assert.ok(!host.processes().some((p) => p.key === 'ms'));
  // A stopped account starts again on the next request.
  assert.strictEqual(await host.account('ms').call('idle'), true);
});

test('"Load more" is the last entry of the message list', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
  assert.ok(!html.includes('id="list-more"'), 'no fixed button below the list');
  assert.match(app, /more\.id = 'list-more';[\s\S]*?ul\.append\(more\)/);
  const i18n = require('../src/shared/i18n');
  for (const lang of Object.keys(i18n.STRINGS)) {
    for (const key of ['pageSize', 'pageSizeAll', 'errWorker', 'loadMore']) assert.ok(i18n.STRINGS[lang][key], `${lang}.${key}`);
  }
  assert.strictEqual(i18n.ERROR_TEXTS.WORKER_EXIT, 'errWorker');
});

/** Database files this process still has open (Linux: /proc/self/fd). */
function openDbFiles() {
  if (process.platform !== 'linux') return null;
  return fs.readdirSync('/proc/self/fd').map((fd) => { try { return fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { return ''; } })
    .filter((p) => p.includes('mailcache.db'));
}

test('stopping the services closes every database connection (Windows can then delete the files)', async () => {
  // Open connections in the cache and in the search service.
  await host.cache().call('saveFolders', 'ms', [{ path: 'IN', role: 'inbox' }]);
  await mail.searchAll(['ms'], 'anything');
  await mail.cacheStats();
  const before = openDbFiles();
  if (before) assert.ok(before.length > 0, 'connections are open');
  host.stopAll();
  cache.close();
  const after = openDbFiles();
  if (after) assert.deepStrictEqual(after, []);
});
