'use strict';
/**
 * Tests for version 3.1.1:
 *  - history of a contact: cache.contactHistory finds messages from and to
 *    the addresses, mail.contactHistory leaves out trash and junk, lists a
 *    message kept in two folders once and counts received / sent
 *  - store.js: the order of folders per account and the display settings
 *  - the View menu shows the display choices with their current state
 *  - the new texts exist in every language
 * Dragging folders and the display in the window are tested end-to-end.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-311-'));
// Accounts for mail.js (a cached IMAP-like account and a second one).
const accounts = {
  acc1: { id: 'acc1', email: 'me@example.invalid', protocol: 'imap', api: 'graph', authType: 'oauth2', oauthProvider: 'microsoft' },
  acc2: { id: 'acc2', email: 'me2@example.invalid', protocol: 'imap', api: 'graph', authType: 'oauth2', oauthProvider: 'microsoft' }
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
const cache = require('../src/main/cache');
// The real store (for its settings), not the mock above.
const store = require('../src/main/store');
Module._load = origLoad;
const i18n = require('../src/shared/i18n');
const { menuTemplate } = require('../src/main/menu');

test.after(() => {
  require('../src/main/workers/host').stopAll();
  cache.close();
  fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const summary = (uid, day, from, to, extra = {}) => ({
  uid, subject: `Subject ${uid}`, from, to, date: `2026-11-${String(day).padStart(2, '0')}T10:00:00.000Z`,
  seen: true, flagged: false, size: 100, messageId: `<m${uid}@example.invalid>`, ...extra
});
const anna = { name: 'Anna', address: 'Anna@Example.invalid' };
const me = { name: 'Me', address: 'me@example.invalid' };
const other = { name: 'Other', address: 'other@example.invalid' };

test('history of a contact: from and to, all folders, trash left out, duplicates once', async () => {
  cache.saveFolders('acc1', [
    { path: 'INBOX', role: 'inbox' }, { path: 'Sent', role: 'sent' }, { path: 'Trash', role: 'trash' }, { path: 'Archive', role: 'archive' }
  ]);
  cache.saveList('acc1', 'INBOX', 0, { total: 3, messages: [
    summary('i1', 10, anna, [me]),
    summary('i2', 12, other, [me]),
    summary('i3', 14, other, [me, { name: 'Anna', address: 'anna@example.invalid' }])
  ] });
  cache.saveList('acc1', 'Sent', 0, { total: 1, messages: [summary('s1', 11, me, [{ address: 'ANNA@example.invalid' }])] });
  cache.saveList('acc1', 'Trash', 0, { total: 1, messages: [summary('t1', 20, anna, [me])] });
  // The same message in another folder (labels): listed once.
  cache.saveList('acc1', 'Archive', 0, { total: 1, messages: [summary('i1', 10, anna, [me], { uid: 'a1' })] });
  cache.saveList('acc2', 'INBOX', 0, { total: 1, messages: [summary('x1', 15, anna, [{ address: 'me2@example.invalid' }])] });

  // The cache itself: case is ignored, recipients count too.
  const raw = cache.contactHistory([{ id: 'acc1' }], ['anna@example.invalid']);
  assert.deepStrictEqual(raw.map((m) => m.uid), ['t1', 'i3', 's1', 'a1', 'i1']);
  assert.deepStrictEqual(cache.contactHistory([{ id: 'acc1', exclude: ['Trash'] }], ['nobody@example.invalid']), []);
  assert.deepStrictEqual(cache.contactHistory([{ id: 'acc1' }], ['not an address']), []);

  const h = await mail.contactHistory(['acc1', 'acc2', 'gone'], ['anna@example.invalid', 'second@example.invalid']);
  assert.deepStrictEqual(h.messages.map((m) => `${m.accountId}/${m.folder}/${m.uid}`),
    ['acc2/INBOX/x1', 'acc1/INBOX/i3', 'acc1/Sent/s1', 'acc1/Archive/a1']);
  assert.deepStrictEqual(h.messages.map((m) => m.incoming), [true, false, false, true]);
  assert.strictEqual(h.last, '2026-11-15T10:00:00.000Z');
  assert.deepStrictEqual([h.total, h.received, h.sent], [4, 2, 2]);
  assert.deepStrictEqual(await mail.contactHistory(['acc1'], []), { messages: [], last: '', received: 0, sent: 0, total: 0 });
});

test('store: folder order per account and display settings are checked', () => {
  const s = store.saveSettings({
    folderOrder: { acc1: ['INBOX', 'Projects', 'Projects/Alpha', 42], '../x': ['a'], acc2: 'nonsense' },
    fontSize: 'large', compactList: true, readingPane: 'bottom'
  });
  assert.deepStrictEqual(s.folderOrder, { acc1: ['INBOX', 'Projects', 'Projects/Alpha'] });
  assert.deepStrictEqual([s.fontSize, s.compactList, s.readingPane], ['large', true, 'bottom']);
  const bad = store.saveSettings({ folderOrder: ['x'], fontSize: 'giant', compactList: 'yes', readingPane: 'left' });
  assert.deepStrictEqual(bad.folderOrder, {});
  assert.deepStrictEqual([bad.fontSize, bad.compactList, bad.readingPane], ['normal', false, 'right']);
});

test('View menu: reading pane, compact list and text size with their state', () => {
  const actions = { send: (c) => c, edit: (c) => c, quit: () => {}, checkUpdates: () => {} };
  const view = (settings) => menuTemplate(i18n.translator('de'), false, { ...actions, settings }).find((m) => m.label === 'Darstellung' || m.label === i18n.translator('de')('menuView'));
  const v = view({ readingPane: 'off', compactList: true, fontSize: 'larger' });
  const pane = v.submenu.find((x) => x.label === 'Lesebereich').submenu;
  assert.deepStrictEqual(pane.map((x) => [x.click, x.checked]), [['paneRight', false], ['paneBottom', false], ['paneOff', true]]);
  assert.strictEqual(v.submenu.find((x) => x.click === 'toggleCompact').checked, true);
  const font = v.submenu.find((x) => x.label === 'Textgröße').submenu;
  assert.deepStrictEqual(font.filter((x) => x.checked).map((x) => x.click), ['fontLarger']);
  // Without settings: the standard choices.
  const d = view(undefined);
  assert.strictEqual(d.submenu.find((x) => x.label === 'Lesebereich').submenu[0].checked, true);
});

test('the texts of 3.1.1 exist in every language', () => {
  const keys = ['fontSize', 'fontSize_small', 'fontSize_larger', 'readingPane', 'readingPane_bottom', 'readingPane_off', 'compactList',
    'contactHistory', 'historyWith', 'noHistory', 'historyInfo', 'historyReceived', 'historySent', 'historyShowAll', 'historyInList'];
  for (const [lang, table] of Object.entries(i18n.STRINGS)) {
    for (const k of keys) assert.ok(table[k], `${lang}: ${k}`);
    for (const v of ['{date}', '{ago}', '{received}', '{sent}']) assert.ok(table.historyInfo.includes(v), `${lang}: historyInfo ${v}`);
    assert.ok(table.historyShowAll.includes('{n}'), `${lang}: historyShowAll`);
  }
});
