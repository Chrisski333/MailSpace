'use strict';
/**
 * Tests for version 3.0.1:
 *  - message bodies served through mailspace-view:// with their own
 *    Content-Security-Policy (bodyview.js), so "Load images" works
 *  - tags: settings (store.js), the rule action "set tag" (rules.js) and
 *    the tag mailboxes (cache.js smartList)
 *  - the menu entry for a new main window
 * The backends' setTags are tested in backends.test.js.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-301-'));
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
const bodyview = require('../src/main/bodyview');
const rules = require('../src/main/rules');
const store = require('../src/main/store');
const cache = require('../src/main/cache');
Module._load = origLoad;

test.after(() => {
  cache.close();
  fs.rmSync(userData, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* Message bodies                                                      */
/* ------------------------------------------------------------------ */

test('bodyview: own policy per document, remote images only when allowed', () => {
  const blocked = bodyview.policy(false);
  const allowed = bodyview.policy(true);
  assert.match(blocked, /default-src 'none'/);
  assert.match(blocked, /img-src data:(;|$)/);
  assert.doesNotMatch(blocked, /https:/);
  assert.match(allowed, /img-src data: https: http:/);
  // Never scripts, in neither case.
  for (const p of [blocked, allowed]) assert.doesNotMatch(p, /script-src/);
});

test('bodyview: one-off addresses, kept per window and forgotten with it', () => {
  let destroyed = null;
  const owner = { id: 7, once: (ev, fn) => { assert.strictEqual(ev, 'destroyed'); destroyed = fn; } };
  const urls = [];
  for (let i = 0; i < 8; i++) urls.push(bodyview.add(owner, `<p>${i}</p>`, i % 2 === 0));
  for (const u of urls) assert.match(u, /^mailspace-view:\/\/body\/[0-9a-f-]{36}$/);
  assert.strictEqual(new Set(urls).size, 8);
  // Only the latest six documents of a window are kept.
  const id = (u) => u.split('/').pop();
  assert.ok(!bodyview._docs.has(id(urls[0])) && !bodyview._docs.has(id(urls[1])));
  assert.deepStrictEqual(bodyview._docs.get(id(urls[7])), { html: '<p>7</p>', remote: false });
  assert.strictEqual(bodyview._docs.get(id(urls[6])).remote, true);
  destroyed();
  assert.ok(urls.every((u) => !bodyview._docs.has(id(u))));
});

/* ------------------------------------------------------------------ */
/* Tags                                                                */
/* ------------------------------------------------------------------ */

test('store: tags are cleaned, the standard tags are the default', () => {
  const defaults = store.cleanTags(undefined);
  assert.deepStrictEqual(defaults.map((x) => x.keyword), ['$label1', '$label2', '$label3', '$label4', '$label5']);
  assert.ok(defaults.every((x) => x.name === '' && /^#[0-9a-f]{6}$/.test(x.color)));
  const tags = store.cleanTags([
    { id: 'a', name: ' Kunden ', color: '#ABCDEF', keyword: 'kunden' },
    { id: 'a', name: 'duplicate id', color: '#000000', keyword: 'other' },
    { id: 'b', name: 'same keyword', color: '#000000', keyword: 'KUNDEN' },
    { id: 'c', name: 'Spaces', color: 'red', keyword: 'with space(s)' },
    { id: 'bad id!', name: 'x', color: '#000000', keyword: 'x' },
    null
  ]);
  assert.deepStrictEqual(tags, [
    { id: 'a', name: 'Kunden', color: '#abcdef', keyword: 'kunden' },
    { id: 'c', name: 'Spaces', color: '#808080', keyword: 'with_space_s_' }
  ]);
  // An empty list stays empty (the user deleted all tags).
  assert.deepStrictEqual(store.cleanTags([]), []);
  // Rules may set a tag.
  const [rule] = store.cleanRules([{ conditions: [{ field: 'subject', op: 'contains', value: 'x' }], actions: [{ type: 'tag', tagId: 'a', folder: 'ignored' }] }]);
  assert.deepStrictEqual(rule.actions, [{ type: 'tag', tagId: 'a' }]);
});

test('rules: the action "set tag" uses the tag of the settings', async () => {
  const tagged = [];
  const ops = { move: async () => {}, flags: async () => {}, trash: async () => {}, junk: async () => {}, tag: async (uid, tag) => tagged.push([uid, tag.keyword]) };
  const config = {
    rules: [{ id: 'r', match: 'all', conditions: [{ field: 'subject', op: 'contains', value: 'invoice' }], actions: [{ type: 'tag', tagId: 'work' }, { type: 'tag', tagId: 'gone' }] }],
    blocked: [],
    tags: [{ id: 'work', name: 'Work', color: '#ff9900', keyword: '$label2' }]
  };
  const msgs = [{ uid: 1, subject: 'Invoice 12', from: { address: 'a@example.invalid' } }, { uid: 2, subject: 'Hello', from: { address: 'b@example.invalid' } }];
  const res = await rules.apply('acc', 'INBOX', msgs, config, ops, { seen: new Set() });
  // A deleted tag is skipped; the message stays in the inbox.
  assert.deepStrictEqual(tagged, [[1, '$label2']]);
  assert.strictEqual(res.changed, 1);
  assert.strictEqual(res.removed.size, 0);
});

test('tag mailboxes: messages with a tag by keyword or name, across accounts', () => {
  cache.setDirectory(path.join(userData, 'cache'));
  const m = (uid, tags) => ({ uid, subject: `S${uid}`, from: { address: 'f@example.invalid' }, to: [], date: '2026-01-0' + uid + 'T00:00:00.000Z', seen: true, tags });
  cache.saveList('imap', 'INBOX', 0, { total: 3, messages: [m(1, ['$label2']), m(2, ['$Label1', 'other']), m(3, [])] });
  cache.saveList('imap', 'Trash', 0, { total: 1, messages: [m(4, ['$label2'])] });
  cache.saveList('gmail', 'INBOX', 0, { total: 1, messages: [m(5, ['Work'])] });
  const ids = (list) => list.map((x) => `${x.accountId}:${x.uid}`).sort();
  const accounts = [{ id: 'imap', exclude: ['Trash'] }, { id: 'gmail' }];
  const work = { name: 'work', keyword: '$label2' };
  assert.deepStrictEqual(ids(cache.smartList(accounts, 'tag', { tag: work })), ['gmail:5', 'imap:1']);
  assert.deepStrictEqual(ids(cache.smartList(accounts, 'tag', { tag: { name: 'Important', keyword: '$label1' } })), ['imap:2']);
  assert.deepStrictEqual(cache.smartList(accounts, 'tag', { tag: { name: 'Nothing', keyword: 'nothing' } }), []);
  // A changed tag list of a cached message (mail.setTags).
  cache.setTags('imap', 'INBOX', 3, ['$label2']);
  assert.deepStrictEqual(ids(cache.smartList(accounts, 'tag', { tag: work })), ['gmail:5', 'imap:1', 'imap:3']);
});

/* ------------------------------------------------------------------ */
/* Several main windows                                                */
/* ------------------------------------------------------------------ */

test('menu: File → New Window opens a main window in every language', () => {
  let opened = 0;
  const noop = () => () => {};
  for (const lang of Object.keys(i18n.LANGUAGES)) {
    const t = i18n.translator(lang);
    const file = menuTemplate(t, false, { send: noop, edit: noop, quit: () => {}, checkUpdates: () => {}, newWindow: () => { opened++; } })[0];
    const item = file.submenu.find((x) => x.accelerator === 'CmdOrCtrl+Shift+N');
    assert.ok(item, lang);
    assert.strictEqual(item.label, t('newWindow'));
    if (lang !== 'en') assert.notStrictEqual(item.label, i18n.STRINGS.en.newWindow, `${lang} is translated`);
    item.click();
  }
  assert.strictEqual(opened, Object.keys(i18n.LANGUAGES).length);
});
