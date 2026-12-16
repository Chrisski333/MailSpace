'use strict';
/**
 * Tests for version 3.1.2:
 *  - "Empty trash": mail.emptyTrash deletes every message of the trash (and
 *    only of the trash) of a local POP3 store; the Gmail and Graph backends
 *    delete every message of the folder when asked for 0 days, asking for
 *    the first page again until it is empty
 *  - unsubscribe.listKey: the name of a newsletter (List-Id or sender)
 *  - store.js: the settings of the warnings, the newsletter note and the
 *    senders whose external content is always loaded
 *  - the new texts exist in every language
 * The warnings, the notes and their buttons are tested end-to-end.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-312-'));
const accounts = {
  pop: { id: 'pop', email: 'me@example.invalid', name: 'Me', protocol: 'pop3', authType: 'password', secret: 'x' }
};
const storeMock = {
  getAccount: (id) => { if (!accounts[id]) throw new Error('Unknown account'); return accounts[id]; },
  getSettings: () => ({ oauth: {} }),
  getRuleSeen: () => null, addRuleSeen: () => {}, mdnHandled: () => false, setMdnHandled: () => {},
  rememberSpamOrigin: () => {}, takeSpamOrigin: () => null
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => userData }, safeStorage: { isEncryptionAvailable: () => false }, shell: {} };
  if (request === './store' || request === '../store') return storeMock;
  if (request === './oauth' || request === '../oauth') return { getAccessToken: async () => 'TOKEN', invalidate: () => {} };
  return origLoad.call(this, request, parent, isMain);
};
const mail = require('../src/main/mail');
const gmail = require('../src/main/backends/gmail');
const graph = require('../src/main/backends/graph');
const store = require('../src/main/store');
Module._load = origLoad;
const unsubscribe = require('../src/main/unsubscribe');
const i18n = require('../src/shared/i18n');

test.after(async () => {
  await mail.prefetchDone('pop');
  require('../src/main/workers/host').stopAll();
  require('../src/main/cache').close();
  fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const raw = (n) => `From: Friend <f@example.invalid>\r\nTo: me@example.invalid\r\nSubject: Hi ${n}\r\nMessage-ID: <t${n}@example.invalid>\r\nDate: Mon, 1 Jan 2024 10:0${n}:00 +0000\r\n\r\nBody ${n}\r\n`;

test('empty trash: every message of the trash, nothing else, only the trash', async () => {
  const dir = path.join(userData, 'import');
  fs.mkdirSync(dir);
  for (const n of [1, 2, 3]) fs.writeFileSync(path.join(dir, `${n}.eml`), raw(n));
  assert.strictEqual(await mail.importFiles('pop', 'Trash', [dir]), 3);
  fs.writeFileSync(path.join(dir, '4.eml'), raw(4));
  assert.strictEqual(await mail.importFiles('pop', 'Junk', [path.join(dir, '4.eml')]), 1);

  // Another folder is refused (a wrong name must never wipe a folder).
  await assert.rejects(() => mail.emptyTrash('pop', 'Junk'), (err) => err.code === 'NOT_TRASH');
  assert.strictEqual((await mail.listMessages('pop', 'Junk')).total, 1);

  assert.strictEqual(await mail.emptyTrash('pop', 'Trash'), 3);
  assert.strictEqual((await mail.listMessages('pop', 'Trash')).total, 0);
  assert.strictEqual((await mail.listMessages('pop', 'Junk')).total, 1);
  // An empty trash can be emptied again.
  assert.strictEqual(await mail.emptyTrash('pop', 'Trash'), 0);
});

/** Fake fetch answering from `handler(url, init)`; returns the calls. */
function fakeFetch(t, handler) {
  const real = global.fetch;
  const calls = [];
  global.fetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ method: init.method || 'GET', url: u, body: init.body ? JSON.parse(init.body) : null });
    const res = handler(u, init);
    return new Response(res === null ? null : JSON.stringify(res), { status: res === null ? 204 : 200 });
  };
  t.after(() => { global.fetch = real; });
  return calls;
}

test('Gmail: 0 days deletes every message of the label, first page asked again', async (t) => {
  // Two pages of messages; deleted ones disappear from the next answer.
  let left = ['a', 'b', 'c'];
  const calls = fakeFetch(t, (u, init) => {
    if (init.method === 'POST') { left = left.filter((id) => !JSON.parse(init.body).ids.includes(id)); return null; }
    return { messages: left.slice(0, 2).map((id) => ({ id })), nextPageToken: left.length > 2 ? 'NEXT' : undefined };
  });
  const account = { id: 'gm', email: 'me@example.invalid', api: 'gmail', authType: 'oauth2', oauthProvider: 'google' };
  assert.strictEqual(await gmail.purgeOlder(account, 'TRASH', 0), 3);
  const lists = calls.filter((c) => c.method === 'GET');
  // No age query, the trash included, never a page token.
  assert.ok(lists.every((c) => !c.url.searchParams.has('q') && !c.url.searchParams.has('pageToken')));
  assert.ok(lists.every((c) => c.url.searchParams.get('includeSpamTrash') === 'true'));
  assert.deepStrictEqual(calls.filter((c) => c.method === 'POST').map((c) => c.body.ids), [['a', 'b'], ['c']]);

  // With days the age query is kept.
  left = [];
  const before = calls.length;
  await gmail.purgeOlder(account, 'TRASH', 30);
  assert.strictEqual(calls[before].url.searchParams.get('q'), 'older_than:30d');
});

test('Graph: 0 days deletes every message of the folder without a filter', async (t) => {
  let left = ['x', 'y', 'z'];
  const calls = fakeFetch(t, (u, init) => {
    if (init.method === 'POST') { left = left.filter((id) => !u.pathname.includes(`/messages/${id}/`)); return null; }
    return { value: left.slice(0, 2).map((id) => ({ id })), '@odata.nextLink': left.length > 2 ? 'https://graph.microsoft.com/v1.0/me/next' : undefined };
  });
  const account = { id: 'ms', email: 'me@example.invalid', api: 'graph', authType: 'oauth2', oauthProvider: 'microsoft' };
  assert.strictEqual(await graph.purgeOlder(account, 'deleteditems', 0), 3);
  const lists = calls.filter((c) => c.method === 'GET');
  assert.ok(lists.every((c) => !c.url.searchParams.has('$filter') && c.url.pathname.endsWith('/mailFolders/deleteditems/messages')));
  assert.strictEqual(calls.filter((c) => c.url.pathname.endsWith('/permanentDelete')).length, 3);
});

test('newsletter key: List-Id first, else the sender', () => {
  const lines = (v) => [{ key: 'list-id', line: `List-Id: ${v}` }];
  assert.strictEqual(unsubscribe.listKey(lines('The News <News.Example.ORG>'), 'x@y.invalid'), 'list:news.example.org');
  assert.strictEqual(unsubscribe.listKey(lines('plain.example.org'), ''), 'list:plain.example.org');
  assert.strictEqual(unsubscribe.listKey([], 'Sender@Example.INVALID'), 'from:sender@example.invalid');
  assert.strictEqual(unsubscribe.listKey([], ''), '');
});

test('store: warnings, newsletter note and trusted senders', () => {
  const s = store.getSettings();
  assert.strictEqual(s.confirmTrash, true);
  assert.strictEqual(s.confirmDelete, true);
  assert.strictEqual(s.newsletterNote, true);
  assert.deepStrictEqual(s.hiddenLists, []);
  assert.deepStrictEqual(s.remoteSenders, []);

  const saved = store.saveSettings({
    confirmTrash: false,
    confirmDelete: 'no', // anything but false keeps the warning on
    newsletterNote: false,
    hiddenLists: ['LIST:News.example.org', 'list:news.example.org', 42, 'x'.repeat(400)],
    remoteSenders: ['Shop@Example.invalid', 'shop@example.invalid', 'not an address', null]
  });
  assert.strictEqual(saved.confirmTrash, false);
  assert.strictEqual(saved.confirmDelete, true);
  assert.strictEqual(saved.newsletterNote, false);
  assert.deepStrictEqual(saved.hiddenLists, ['list:news.example.org']);
  assert.deepStrictEqual(saved.remoteSenders, ['shop@example.invalid']);
});

test('new texts exist in every language', () => {
  const keys = ['emptyTrash', 'confirmTrashTitle', 'confirmDeleteTitle', 'cannotUndo', 'dontAskAgain', 'deleteForever',
    'moveToTrash', 'confirmTrashOne', 'confirmTrashN', 'confirmDeleteOne', 'confirmDeleteN', 'confirmEmptyTrash',
    'trashEmptied', 'confirmTrashSetting', 'confirmDeleteSetting', 'hideNote', 'moreChoices', 'hideForList',
    'hideForListTip', 'remoteAlwaysSender', 'remoteSenderSaved', 'newsletterHidden', 'resetRemote',
    'remoteSendersInfo', 'remoteReset', 'newsletterNoteSetting', 'resetNewsletterNotes', 'hiddenListsInfo',
    'newsletterNotesReset', 'errNotTrash'];
  for (const lang of Object.keys(i18n.LANGUAGES)) {
    const t = i18n.translator(lang);
    for (const k of keys) assert.notStrictEqual(t(k), k, `${lang}: ${k}`);
  }
  assert.strictEqual(i18n.errorText(i18n.translator('de'), { code: 'NOT_TRASH' }), 'Nur der Papierkorb kann geleert werden.');
});
