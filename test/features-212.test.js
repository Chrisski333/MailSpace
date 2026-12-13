'use strict';
/**
 * Features of 2.1.2 that run without a window:
 *  - account colours: only "#rrggbb" values are stored (store.js),
 *  - every colour of the palette in app.js has a name in every language.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('account colour: valid values are kept, anything else is dropped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-color-'));
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return { app: { getPath: () => dir }, safeStorage: { isEncryptionAvailable: () => false } };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  // A fresh copy of the store that uses the temporary folder.
  delete require.cache[require.resolve('../src/main/store')];
  const store = require('../src/main/store');
  Module._load = origLoad;
  try {
    const id = store.saveAccount({ email: 'c@example.invalid', incoming: { host: 'imap.example.invalid' }, color: '#30a46c' });
    const get = () => store.listAccounts().find((a) => a.id === id);
    assert.strictEqual(get().color, '#30a46c');
    // CSS injection attempts and other junk are not stored.
    store.saveAccount({ id, color: 'red; background: url(x)' });
    assert.strictEqual(get().color, '');
    store.saveAccount({ id, color: '#0090FF' });
    assert.strictEqual(get().color, '#0090FF');
    // Saving without a colour keeps the current one.
    store.saveAccount({ id, label: 'Work' });
    assert.strictEqual(get().color, '#0090FF');
  } finally {
    delete require.cache[require.resolve('../src/main/store')];
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('account colour palette: names exist in every language', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
  const block = src.match(/const ACCOUNT_COLORS = \[([\s\S]*?)\];/);
  assert.ok(block, 'palette found');
  const entries = [...block[1].matchAll(/\['(#[0-9a-f]{6}|)', '(\w+)'\]/gi)];
  assert.strictEqual(entries.length, 10);
  const i18n = require('../src/shared/i18n');
  const langs = Object.keys(i18n.STRINGS);
  assert.ok(langs.length >= 12, 'languages found');
  for (const lang of langs) {
    for (const [, , key] of [...entries, [null, null, 'accountColor']]) {
      assert.ok(i18n.STRINGS[lang][key], `${lang}.${key}`);
    }
  }
});
