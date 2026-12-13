'use strict';
/**
 * Hardening of 2.2.2 that runs without a window:
 *  - account ids must be plain ids (they become folder names), also in a
 *    restored backup, and the POP3 store refuses anything else,
 *  - settings that would break the start (unknown theme, broken groups)
 *    are repaired,
 *  - only MailSpace's own pages may use the IPC API (main.js ownPage()).
 *  - attachment names are made safe before they are written (filenames.js).
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');

/** Load a module with a fake Electron whose user data folder is `dir`. */
function withElectron(dir, file) {
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return { app: { getPath: () => dir }, safeStorage: { isEncryptionAvailable: () => false }, shell: {} };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve(file)];
    return require(file);
  } finally {
    Module._load = origLoad;
  }
}

test('account ids: only plain ids are accepted, also from a backup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-ids-'));
  const store = withElectron(dir, '../src/main/store');
  try {
    assert.ok(store.validId('3f2b8c1e-0d4a-4b7e-9a51-2c6f0e8d9b10'));
    for (const bad of ['', '..', '../x', 'a/b', 'a\\b', '.hidden', 'x'.repeat(65), 42, null]) {
      assert.ok(!store.validId(bad), String(bad));
    }
    assert.throws(() => store.saveAccount({ id: '../../evil', email: 'e@example.invalid' }), /Invalid account id/);

    const good = { id: 'b1c2d3e4-0000-4000-8000-000000000001', email: 'r@example.invalid', incoming: { host: 'imap.example.invalid' }, pageSize: 7, color: 'red' };
    const result = store.importBackup({
      format: 'mailspace-backup',
      version: 1,
      settings: { theme: 'neon', groups: [{ id: 'g1', name: 'Work' }, 'junk', { id: 5 }], checkInterval: 0 },
      accounts: [
        { id: '../../outside', email: 'x@example.invalid', incoming: { host: 'imap.example.invalid' } },
        { email: 'noid@example.invalid' },
        good
      ]
    });
    assert.deepStrictEqual(result, { accounts: 1, skipped: 2 });
    const restored = store.listAccounts();
    assert.deepStrictEqual(restored.map((a) => a.id), [good.id]);
    assert.strictEqual(restored[0].pageSize, 50, 'unknown page size: the default');
    assert.strictEqual(restored[0].color, '', 'colour that is no "#rrggbb": none');

    const settings = store.getSettings();
    assert.strictEqual(settings.theme, 'system', 'unknown theme is repaired');
    assert.deepStrictEqual(settings.groups, [{ id: 'g1', name: 'Work' }]);
    assert.strictEqual(settings.checkInterval, 5);
    assert.strictEqual(store.saveSettings({ theme: 'dark' }).theme, 'dark');
    assert.strictEqual(store.saveSettings({ theme: 42 }).theme, 'system');
  } finally {
    delete require.cache[require.resolve('../src/main/store')];
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('a broken settings file still starts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-broken-'));
  const file = path.join(dir, 'mailspace.json');
  const store = withElectron(dir, '../src/main/store');
  try {
    // Written by hand (or by an older version) with values of the wrong type.
    store.saveSettings({});
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(data.settings, { theme: 'purple', groups: 'none', collapsed: {}, oauth: null, language: 3 });
    fs.writeFileSync(file, JSON.stringify(data));
    const fresh = withElectron(dir, '../src/main/store');
    const s = fresh.getSettings();
    assert.strictEqual(s.theme, 'system');
    assert.deepStrictEqual(s.groups, []);
    assert.deepStrictEqual(s.collapsed, []);
    assert.strictEqual(typeof s.oauth, 'object');
    assert.strictEqual(s.language, 'auto');
  } finally {
    delete require.cache[require.resolve('../src/main/store')];
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('POP3 store: an account id never leaves the cache folder', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-pop-'));
  const victim = path.join(dir, 'keep');
  fs.mkdirSync(victim);
  const local = withElectron(path.join(dir, 'user'), '../src/main/backends/local');
  try {
    for (const id of ['../../keep', '..', 'a/../../keep']) {
      assert.throws(() => local.purge(id), /Invalid account id/, id);
    }
    assert.ok(fs.existsSync(victim), 'nothing outside was removed');
    assert.doesNotThrow(() => local.purge('3f2b8c1e-0d4a-4b7e-9a51-2c6f0e8d9b10'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('IPC: only the top frame of index.html or message.html is served', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
  const fn = src.match(/function ownPage\(event\) \{[\s\S]*?\n\}/);
  assert.ok(fn, 'ownPage() found');
  assert.match(src, /if \(!ownPage\(event\)\) return \{ ok: false/, 'handle() checks the sender');
  // The check, run against an install folder with spaces and umlauts.
  const root = path.join(os.tmpdir(), 'Mail Späce Ünïcode', 'resources', 'app');
  const RENDERER_DIR = path.join(root, 'src', 'renderer');
  const OWN_PAGES = new Set(['index.html', 'message.html']);
  // eslint-disable-next-line no-new-func
  const ownPage = new Function('path', 'fileURLToPath', 'RENDERER_DIR', 'OWN_PAGES', `${fn[0]}; return ownPage;`)(path, fileURLToPath, RENDERER_DIR, OWN_PAGES);
  const frame = (url, parent = null) => ({ senderFrame: { url, parent } });
  const page = (name) => pathToFileURL(path.join(RENDERER_DIR, name)).href;

  assert.ok(ownPage(frame(page('index.html'))));
  assert.ok(ownPage(frame(`${page('message.html')}?id=7#x`)), 'query and hash do not matter');
  assert.ok(!ownPage(frame(page('index.html'), {})), 'a subframe (message iframe) is refused');
  assert.ok(!ownPage(frame(page('pdf.html'))), 'other files are refused');
  assert.ok(!ownPage(frame(pathToFileURL(path.join(root, 'index.html')).href)), 'files outside the renderer folder');
  assert.ok(!ownPage(frame('https://login.example.invalid/index.html')), 'web pages are refused');
  assert.ok(!ownPage(frame('about:srcdoc')));
  assert.ok(!ownPage({ senderFrame: null }), 'a frame that is gone');
});

test('attachment names become safe file names on every platform', () => {
  const { safeFileName } = require('../src/main/filenames');
  assert.strictEqual(safeFileName('../../etc/passwd'), 'passwd');
  assert.strictEqual(safeFileName('..\\..\\Startup\\run.bat'), 'run.bat', 'Windows separators on every platform');
  assert.strictEqual(safeFileName('a:stream.txt'), 'a_stream.txt', 'no NTFS alternate data streams');
  assert.strictEqual(safeFileName('con.txt'), '_con.txt', 'reserved Windows device names');
  assert.strictEqual(safeFileName('report.pdf. '), 'report.pdf', 'Windows drops trailing dots and spaces');
  assert.strictEqual(safeFileName('Rechnung März.pdf'), 'Rechnung März.pdf');
  for (const empty of ['', '..', '.', null, '/']) assert.strictEqual(safeFileName(empty, 'x.bin'), 'x.bin', String(empty));
  const long = safeFileName(`${'n'.repeat(300)}.pdf`);
  assert.ok(long.length <= 180 && long.endsWith('.pdf'));
});
