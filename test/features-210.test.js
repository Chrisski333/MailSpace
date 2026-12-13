'use strict';
/**
 * Features of 2.1.0 that run without a window:
 *  - sender verification from Authentication-Results (authresults.js),
 *  - backup and restore of settings and accounts (store.js) - never secrets,
 *  - change detection of the Graph and Gmail backends (used by watcher.js),
 *  - tracking protection / phishing helpers of render.js that need no DOM.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseAuthResults, verdictOf, senderCheck } = require('../src/main/authresults');

test('Authentication-Results: only the topmost header counts', () => {
  const r = parseAuthResults(' mx.example.invalid;\r\n spf=pass (sender IP is 192.0.2.1) smtp.mailfrom=bank.example;\r\n dkim=fail header.d=bank.example; dkim=pass header.d=bank.example; dmarc=pass action=none header.from=bank.example');
  assert.deepStrictEqual(r, { server: 'mx.example.invalid', spf: 'pass', dkim: 'pass', dmarc: 'pass' });
  assert.strictEqual(verdictOf(r), 'pass');
  assert.strictEqual(verdictOf({ spf: 'pass', dkim: 'none', dmarc: 'fail' }), 'fail');
  assert.strictEqual(verdictOf({ spf: 'fail', dkim: '', dmarc: '' }), 'fail');
  assert.strictEqual(verdictOf({ spf: 'pass', dkim: '', dmarc: '' }), '');
  assert.strictEqual(verdictOf({ spf: '', dkim: 'pass', dmarc: '' }), 'pass');

  // A forged header further down (written by the sender) is ignored.
  const parsed = { headerLines: [
    { key: 'received', line: 'Received: from x' },
    { key: 'authentication-results', line: 'Authentication-Results: mx.provider.invalid; dmarc=fail header.from=bank.example' },
    { key: 'authentication-results', line: 'Authentication-Results: fake; dmarc=pass' }
  ] };
  assert.strictEqual(senderCheck(parsed).verdict, 'fail');
  assert.strictEqual(senderCheck({ headerLines: [] }), null);
});

test('backup contains no secrets; restore adds accounts without them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-backup-'));
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return { app: { getPath: () => dir }, safeStorage: { isEncryptionAvailable: () => false } };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  const store = require('../src/main/store');
  Module._load = origLoad;
  try {
    store.saveSettings({ groups: [{ id: 'g1', name: 'Work' }], oauth: { googleClientId: '1-a.apps.googleusercontent.com', googleClientSecret: 'SECRET-G', microsoftClientId: '' } });
    const a = store.saveAccount({ email: 'a@example.invalid', incoming: { host: 'imap.example.invalid' }, secret: 'PASSWORD-A', groupId: 'g1' });
    store.saveAccount({ email: 'b@example.invalid', incoming: { host: 'imap.example.invalid' }, secret: '{"refreshToken":"RT"}', groupId: 'gone' });

    const backup = store.exportBackup('2.1.0');
    const text = JSON.stringify(backup);
    assert.ok(!/PASSWORD-A|refreshToken|SECRET-G|"secret"/.test(text), 'no secrets in a backup');
    assert.strictEqual(backup.format, 'mailspace-backup');
    assert.strictEqual(backup.accounts.length, 2);

    // Restore on "another computer": delete everything, then import.
    store.deleteAccount(a);
    for (const acc of store.listAccounts()) store.deleteAccount(acc.id);
    store.saveSettings({ theme: 'dark', oauth: { googleClientId: '', googleClientSecret: 'LOCAL-SECRET', microsoftClientId: '' } });
    const res = store.importBackup(backup);
    assert.deepStrictEqual(res, { accounts: 2, skipped: 0 });
    const list = store.listAccounts();
    assert.ok(list.every((x) => x.restored && !x.hasSecret));
    assert.strictEqual(list.find((x) => x.id === a).groupId, 'g1', 'id and group kept');
    assert.strictEqual(list.find((x) => x.email === 'b@example.invalid').groupId, null, 'unknown group dropped');
    assert.strictEqual(store.getSettings().oauth.googleClientSecret, 'LOCAL-SECRET', 'own secret kept');
    assert.strictEqual(store.getSettings().oauth.googleClientId, '1-a.apps.googleusercontent.com');
    // Importing again adds nothing.
    assert.deepStrictEqual(store.importBackup(backup), { accounts: 0, skipped: 2 });
    assert.throws(() => store.importBackup({ format: 'other' }), (e) => e.code === 'NO_BACKUP');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Graph and Gmail report changes without listing messages', async (t) => {
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === '../oauth') return { getAccessToken: async () => 'TOKEN', invalidate: () => {} };
    return origLoad.call(this, request, parent, isMain);
  };
  const graph = require('../src/main/backends/graph');
  const gmail = require('../src/main/backends/gmail');
  Module._load = origLoad;
  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; });
  const urls = [];
  let unread = 3;
  let history = [];
  global.fetch = async (url) => {
    urls.push(String(url));
    const json = (o) => new Response(JSON.stringify(o), { status: 200 });
    if (url.includes('/mailFolders/inbox?')) return json({ totalItemCount: 10, unreadItemCount: unread });
    if (url.includes('/mailFolders/inbox/messages?')) return json({ value: [{ id: 'newest' }] });
    if (url.endsWith('/profile')) return json({ historyId: '100' });
    if (url.includes('/history?startHistoryId=')) return json({ historyId: history.length ? '105' : '100', history });
    return new Response('{}', { status: 404 });
  };
  const acc = { id: 'x' };
  let r = await graph.changes(acc, null);
  assert.strictEqual(r.changed, false);
  r = await graph.changes(acc, r.cursor);
  assert.strictEqual(r.changed, false);
  unread = 4;
  r = await graph.changes(acc, r.cursor);
  assert.strictEqual(r.changed, true);
  assert.ok(urls.every((u) => !/\$top=50/.test(u)), 'never the message list');

  let g = await gmail.changes(acc, null);
  assert.deepStrictEqual(g, { cursor: '100', changed: false });
  g = await gmail.changes(acc, g.cursor);
  assert.strictEqual(g.changed, false);
  history = [{ id: '101', messagesAdded: [{}] }];
  g = await gmail.changes(acc, g.cursor);
  assert.deepStrictEqual(g, { cursor: '105', changed: true });
});

test('render.js helpers: tracking parameters, look-alike links, trackers', () => {
  require('../src/renderer/render.js');
  const R = globalThis.MailRender;
  assert.strictEqual(R.cleanUrl('https://shop.example/p?id=7&utm_source=nl&utm_medium=mail&fbclid=abc'), 'https://shop.example/p?id=7');
  assert.strictEqual(R.cleanUrl('https://shop.example/p?id=7'), null);
  assert.strictEqual(R.baseDomain('login.bank.co.uk'), 'bank.co.uk');
  assert.strictEqual(R.baseDomain('www.bank.com'), 'bank.com');
  assert.strictEqual(R.shownHost('https://www.bank.com/login'), 'www.bank.com');
  assert.strictEqual(R.shownHost('Click here'), '');
  const a = (text) => ({ textContent: text });
  assert.strictEqual(R.linkWarning(a('www.bank.com'), 'https://bank.com.evil.example/login'), 'mismatch');
  assert.strictEqual(R.linkWarning(a('www.bank.com'), 'https://secure.bank.com/login'), '');
  assert.strictEqual(R.linkWarning(a('Log in'), 'https://xn--bnk-qla.example/'), 'punycode');
  assert.strictEqual(R.linkWarning(a('Log in'), 'http://192.0.2.7/x'), 'ip');
  const img = (attrs) => ({ getAttribute: (n) => attrs[n] ?? null });
  assert.ok(R.isTracker(img({ src: 'https://news.example/o.gif?u=1', width: '1', height: '1' })));
  assert.ok(R.isTracker(img({ src: 'https://x.list-manage.com/track/open.php?u=1' })));
  assert.ok(R.isTracker(img({ src: 'https://pixel.mailtrack.io/x' })));
  assert.ok(R.isTracker(img({ src: 'https://cdn.example/a.png', style: 'display: none' })));
  assert.ok(!R.isTracker(img({ src: 'https://cdn.example/logo.png', width: '120', height: '40' })));
  assert.ok(!R.isTracker(img({ src: 'data:image/png;base64,AAAA', width: '1', height: '1' })));
});

test('watch.js asks Graph/Gmail accounts every 30 seconds for changes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  let fingerprint = 'a';
  const fakeApi = (name) => ({ changes: async (account, cursor) => { calls.push([name, account.id, cursor]); return { cursor: fingerprint, changed: cursor != null && cursor !== fingerprint }; } });
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent?.filename?.endsWith('watch.js')) {
      if (request === './imap') return { createClient: async () => { throw new Error('no IMAP here'); } };
      if (request === './graph') return fakeApi('graph');
      if (request === './gmail') return fakeApi('gmail');
    }
    return origLoad.call(this, request, parent, isMain);
  };
  const watch = require('../src/main/backends/watch');
  Module._load = origLoad;
  const events = [];
  const g = watch.start({ id: 'g' }, 'graph', () => events.push('g'));
  const m = watch.start({ id: 'm' }, 'gmail', () => events.push('m'));
  const flush = () => new Promise((r) => setImmediate(r));
  await flush();
  assert.deepStrictEqual(calls.map((c) => c[0]).sort(), ['gmail', 'graph']);
  fingerprint = 'b';
  t.mock.timers.tick(30 * 1000);
  await flush();
  assert.strictEqual(calls.length, 4);
  assert.deepStrictEqual(events.sort(), ['g', 'm']);
  g.stop();
  m.stop();
  t.mock.timers.tick(60 * 1000);
  await flush();
  assert.strictEqual(calls.length, 4, 'stopped watchers do not poll');
});

test('watcher.js watches every account except POP3 in the account processes', async () => {
  const accounts = [{ id: 'g', api: 'graph', protocol: 'imap' }, { id: 'i', protocol: 'imap' }, { id: 'p', protocol: 'pop3' }];
  const { EventEmitter } = require('node:events');
  const hostEvents = new EventEmitter();
  const calls = [];
  const workers = new Map();
  const fakeHost = {
    events: hostEvents,
    account: (id) => {
      if (!workers.has(id)) workers.set(id, { running: true, call: async (method, arg) => { calls.push([id, method, arg?.id]); return true; } });
      return workers.get(id);
    }
  };
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent?.filename?.endsWith('watcher.js')) {
      if (request === './store') return { getSettings: () => ({ push: true }), listAccounts: () => accounts, getAccount: (id) => accounts.find((a) => a.id === id) };
      if (request === './workers/host') return fakeHost;
    }
    return origLoad.call(this, request, parent, isMain);
  };
  const watcher = require('../src/main/watcher');
  Module._load = origLoad;
  const events = [];
  watcher.init((e) => events.push(e));
  assert.deepStrictEqual(calls.map((c) => c.join(' ')).sort(), ['g watchStart g', 'i watchStart i'], 'POP3 is not watched');
  // New mail reported by an account process reaches the window.
  hostEvents.emit('newmail', { accountId: 'i', folder: 'INBOX' });
  assert.deepStrictEqual(events, [{ accountId: 'i', folder: 'INBOX' }]);
  // A removed account is no longer watched; its reports are ignored.
  accounts.splice(1, 1);
  watcher.sync();
  assert.ok(calls.some((c) => c.join(' ') === 'i watchStop '));
  hostEvents.emit('newmail', { accountId: 'i', folder: 'INBOX' });
  assert.strictEqual(events.length, 1);
  watcher.stopAll();
});
