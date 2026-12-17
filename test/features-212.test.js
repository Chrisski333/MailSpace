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

test('error messages: every code has a text in every language, values are filled in', () => {
  const i18n = require('../src/shared/i18n');
  for (const [code, key] of Object.entries(i18n.ERROR_TEXTS)) {
    for (const lang of Object.keys(i18n.STRINGS)) assert.ok(i18n.STRINGS[lang][key], `${lang}.${key} (${code})`);
  }
  const de = i18n.translator('de');
  assert.strictEqual(i18n.errorText(de, { code: 'CONNECT', vars: { detail: 'ESOCKET' }, message: 'Cannot connect' }),
    'Keine Verbindung zum Server möglich (ESOCKET). Bitte Server, Port und Verschlüsselung prüfen.');
  // No placeholder is left over when the main process sends no values.
  assert.ok(!/[{}]/.test(i18n.errorText(de, { code: 'REAUTH', message: 'x' })));
  // Unknown codes keep the message of the main process.
  assert.strictEqual(i18n.errorText(de, { code: 'X', message: 'Server says no' }), 'Server says no');
});

test('error codes thrown in the main process have a translation', () => {
  const i18n = require('../src/shared/i18n');
  const dir = path.join(__dirname, '../src/main');
  const files = [...fs.readdirSync(dir).map((f) => path.join(dir, f)), ...fs.readdirSync(path.join(dir, 'backends')).map((f) => path.join(dir, 'backends', f))]
    .filter((f) => f.endsWith('.js'));
  const codes = new Set();
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/code: '([A-Z_]+)'/g)) codes.add(m[1]);
    for (const m of src.matchAll(/make\([^;]*?, '([A-Z_]+)'/g)) codes.add(m[1]);
  }
  // Codes the window handles itself or that are internal.
  // CONFLICT: a contact changed on the server meanwhile; contacts-remote.js
  // handles it itself (it never reaches the window).
  const internal = new Set(['SIGNIN_PAGE_ERROR', 'CONFLICT']);
  for (const c of codes) if (!internal.has(c)) assert.ok(i18n.ERROR_TEXTS[c], `translation for ${c}`);
});

test('preload passes errors as plain objects (the contextBridge drops properties of Error objects)', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/preload/preload.js'), 'utf8');
  const call = src.slice(src.indexOf('async function call('), src.indexOf('return res.data;'));
  assert.ok(!/new Error/.test(call), 'no Error object in call()');
  assert.ok(/code: res\.code/.test(call) && /vars: res\.vars/.test(call));
});

test('message bodies: a fresh sandboxed iframe for every message, no process of its own', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  // Reusing one iframe left it blank on macOS after the pane had been hidden.
  for (const f of ['src/renderer/app.js', 'src/renderer/message.js']) {
    assert.ok(!/\.srcdoc\s*=/.test(read(f)), `${f} uses MailRender.showInFrame`);
    assert.ok(/MailRender\.showInFrame\(/.test(read(f)), f);
  }
  assert.ok(/appendSwitch\('disable-features', 'IsolateSandboxedIframes'\)/.test(read('src/main/main.js')));
  // The iframe stays sandboxed without scripts.
  for (const f of ['src/renderer/index.html', 'src/renderer/message.html']) {
    const tag = read(f).match(/<iframe id="msg-body"[^>]*>/)[0];
    assert.ok(/sandbox="/.test(tag) && !/allow-scripts|allow-same-origin/.test(tag), f);
  }
});

test('API requests: slow transfers complete, only stalled ones are given up', async () => {
  const http = require('node:http');
  const { timedFetch } = require('../src/main/backends/http');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    if (req.url === '/slow') {
      // 8 pieces, one every 100 ms: 0.8 s in all, longer than the idle limit.
      let n = 0;
      const t = setInterval(() => { res.write(`part${n} `); if (++n === 8) { clearInterval(t); res.end(); } }, 100);
    } else {
      res.write('start '); // then nothing more: a stalled connection
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const slow = await timedFetch(`${base}/slow`, {}, { answer: 1000, idle: 400 });
    assert.strictEqual((await slow.text()).trim().split(' ').length, 8);
    await assert.rejects(timedFetch(`${base}/stalled`, {}, { answer: 1000, idle: 300 }), (err) => err.name === 'TimeoutError');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
