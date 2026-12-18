'use strict';
/**
 * Tests for version 3.3.3:
 *  - the customizable reader toolbar (shared/toolbar.js): cleaning stored
 *    layouts, moving symbols between toolbar, "More actions" and the
 *    unused symbols, separators
 *  - warnings before sending (shared/sendchecks.js): many open
 *    recipients, reply to all, recipients outside the own organization
 *  - Fastmail masked addresses (backends/jmap.js) against a small JMAP
 *    server with the MaskedEmail capability
 *  - portable mode (portable.js): finding the data folder next to the
 *    program, master password, re-encryption of the stored secrets
 *  - the settings of all of this survive store.cleanSettings
 *  - the new translations exist in every language
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-333-'));
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => userData }, safeStorage: { isEncryptionAvailable: () => false }, shell: {} };
  return origLoad.call(this, request, parent, isMain);
};
const store = require('../src/main/store');
const portable = require('../src/main/portable');
Module._load = origLoad;
const jmap = require('../src/main/backends/jmap');
const TB = require('../src/shared/toolbar');
const SC = require('../src/shared/sendchecks');
const i18n = require('../src/shared/i18n');

test.after(() => fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

/* ------------------------------------------------------------------ */
/* Toolbar                                                             */
/* ------------------------------------------------------------------ */

test('toolbar: default layout and cleaning of stored layouts', () => {
  const d = TB.clean(null);
  assert.deepStrictEqual(d.bar, TB.DEFAULT.bar);
  assert.deepStrictEqual(d.more, TB.DEFAULT.more);
  // unknown ids out, duplicates out, missing known ids back to their default place
  const c = TB.clean({ bar: ['reply', 'bogus', 'reply', 'print'], more: ['delete'], known: TB.IDS });
  assert.deepStrictEqual(c.bar, ['reply', 'print']);
  assert.deepStrictEqual(c.more, ['delete']);
  assert.ok(TB.unused(c).includes('forward'));
  // an id the stored layout did not know yet (newer version) appears at its default place
  const n = TB.clean({ bar: ['reply'], more: [], known: ['reply'] });
  assert.ok(n.bar.includes('forward') && n.more.includes('print'));
});

test('toolbar: tidy drops useless separators', () => {
  assert.deepStrictEqual(TB.tidy([TB.SEP, 'a', TB.SEP, TB.SEP, 'b', TB.SEP]), ['a', TB.SEP, 'b']);
  assert.deepStrictEqual(TB.tidy([TB.SEP]), []);
});

test('toolbar: moving symbols and separators', () => {
  let l = TB.clean(null);
  // toolbar → menu
  l = TB.move(l, { id: 'delete', from: 'bar', index: l.bar.indexOf('delete'), to: 'more', at: 0 });
  assert.ok(!l.bar.includes('delete'));
  assert.strictEqual(l.more[0], 'delete');
  // menu → toolbar at the front
  l = TB.move(l, { id: 'print', from: 'more', index: l.more.indexOf('print'), to: 'bar', at: 0 });
  assert.strictEqual(l.bar[0], 'print');
  // a new separator from the palette
  const before = l.bar.filter((x) => x === TB.SEP).length;
  l = TB.move(l, { id: TB.SEP, from: 'palette', to: 'bar', at: 1 });
  assert.strictEqual(l.bar[1], TB.SEP);
  assert.strictEqual(l.bar.filter((x) => x === TB.SEP).length, before + 1);
  // to the palette = removed
  l = TB.move(l, { id: 'flag', from: 'bar', index: l.bar.indexOf('flag'), to: 'palette' });
  assert.ok(!l.bar.includes('flag') && !l.more.includes('flag'));
  assert.ok(TB.unused(l).includes('flag'));
  // the whole menu emptied
  for (const id of [...l.more]) {
    const i = l.more.indexOf(id);
    if (i >= 0) l = TB.move(l, { id, from: 'more', index: i, to: 'palette' });
  }
  assert.strictEqual(l.more.filter((x) => x !== TB.SEP).length, 0);
  // survives a round trip through clean (an empty menu stays empty)
  const again = TB.clean(JSON.parse(JSON.stringify(l)));
  assert.strictEqual(again.more.filter((x) => x !== TB.SEP).length, 0);
});

test('toolbar: reordering inside the toolbar', () => {
  let l = TB.clean(null);
  const [a, b] = l.bar;
  // "Move right" of the first one (index 0 → after the second)
  l = TB.move(l, { id: a, from: 'bar', index: 0, to: 'bar', at: 2 });
  assert.deepStrictEqual(l.bar.slice(0, 2), [b, a]);
  // and back to the front
  l = TB.move(l, { id: a, from: 'bar', index: 1, to: 'bar', at: 0 });
  assert.deepStrictEqual(l.bar.slice(0, 2), [a, b]);
});

/* ------------------------------------------------------------------ */
/* Warnings before sending                                             */
/* ------------------------------------------------------------------ */

test('send checks: parsing recipient fields', () => {
  const r = SC.parseField('"Doe, John" <J@X.org>, b@y.org; Anna <anna@z.de>');
  assert.deepStrictEqual(r.map((x) => x.address), ['j@x.org', 'b@y.org', 'anna@z.de']);
});

test('send checks: many open recipients, Bcc fix', () => {
  const to = Array.from({ length: 12 }, (_, i) => `p${i}@example.org`).join(', ');
  const w = SC.check({ from: 'me@example.org', to, cc: '', bcc: '' }, { threshold: 10 });
  const open = w.find((x) => x.kind === 'openRecipients');
  assert.ok(open);
  assert.strictEqual(open.count, 12);
  const fixed = SC.moveToBcc({ to, cc: '', bcc: 'x@example.org', fromText: 'Me <me@example.org>' });
  assert.strictEqual(fixed.to, 'Me <me@example.org>');
  assert.strictEqual(SC.parseField(fixed.bcc).length, 13);
  // below the threshold or switched off: nothing
  assert.ok(!SC.check({ from: 'me@example.org', to: 'a@example.org, b@example.org' }, {}).some((x) => x.kind === 'openRecipients'));
  assert.ok(!SC.check({ from: 'me@example.org', to }, { openRecipients: false }).some((x) => x.kind === 'openRecipients'));
});

test('send checks: reply to all', () => {
  const to = Array.from({ length: 11 }, (_, i) => `p${i}@example.org`).join(', ');
  assert.ok(SC.check({ from: 'me@example.org', to, replyAll: true }, {}).some((x) => x.kind === 'replyAll'));
  assert.ok(!SC.check({ from: 'me@example.org', to: 'a@example.org', replyAll: true }, {}).some((x) => x.kind === 'replyAll'));
});

test('send checks: recipients outside the organization', () => {
  const w = SC.check({ from: 'me@corp.example', to: 'colleague@corp.example, sales.corp.example <x@sales.corp.example>, partner@other.example' }, {});
  const ext = w.find((x) => x.kind === 'external');
  assert.ok(ext);
  assert.deepStrictEqual(ext.domains, ['other.example']);
  // only outside: no warning (an ordinary mail to someone else)
  assert.ok(!SC.check({ from: 'me@corp.example', to: 'partner@other.example' }, {}).some((x) => x.kind === 'external'));
  // public mail services have no "organization"
  assert.ok(SC.isPublic('gmail.com') && SC.isPublic('hotmail.co.uk') && !SC.isPublic('corp.example'));
  assert.ok(!SC.check({ from: 'me@gmail.com', to: 'a@gmail.com, b@other.example' }, {}).some((x) => x.kind === 'external'));
});

/* ------------------------------------------------------------------ */
/* Fastmail masked addresses                                           */
/* ------------------------------------------------------------------ */

const MASKED = 'https://www.fastmail.com/dev/maskedemail';

function maskedServer({ withMasked = true } = {}) {
  const items = { m1: { id: 'm1', email: 'old.one@fastmail.example', state: 'disabled', forDomain: 'https://a.example', description: '', createdAt: '2026-01-01T00:00:00Z' },
    m2: { id: 'm2', email: 'gone@fastmail.example', state: 'deleted', createdAt: '2026-02-01T00:00:00Z' } };
  let n = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const send = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
      if (req.url === '/.well-known/jmap') {
        const caps = { 'urn:ietf:params:jmap:core': {}, 'urn:ietf:params:jmap:mail': {} };
        if (withMasked) caps[MASKED] = {};
        return send({ apiUrl: '/api', downloadUrl: '/d/{blobId}', uploadUrl: '/u/{accountId}', capabilities: caps,
          accounts: { A1: { accountCapabilities: caps } }, primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A1', ...(withMasked ? { [MASKED]: 'A1' } : {}) } });
      }
      const reqJson = JSON.parse(body);
      assert.ok(reqJson.using.includes(MASKED));
      const out = reqJson.methodCalls.map(([name, args, id]) => {
        if (name === 'MaskedEmail/get') return [name, { accountId: 'A1', list: Object.values(items) }, id];
        if (name === 'MaskedEmail/set') {
          const r = { accountId: 'A1' };
          if (args.create) {
            r.created = {};
            for (const [k, v] of Object.entries(args.create)) {
              const id2 = `new${++n}`;
              items[id2] = { id: id2, email: `fresh${n}@fastmail.example`, createdAt: '2026-12-01T00:00:00Z', ...v };
              r.created[k] = { id: id2, email: items[id2].email, createdAt: items[id2].createdAt };
            }
          }
          if (args.update) {
            r.updated = {};
            for (const [k, v] of Object.entries(args.update)) { Object.assign(items[k], v); r.updated[k] = null; }
          }
          return [name, r, id];
        }
        return ['error', { type: 'unknownMethod' }, id];
      });
      send({ methodResponses: out, sessionState: 's' });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, items, port: server.address().port })));
}

test('masked addresses: list, create, switch off and delete', async () => {
  const srv = await maskedServer();
  try {
    const account = { id: 'fm1', email: 'me@fastmail.example', secret: 't', authType: 'token', protocol: 'jmap', incoming: { host: '127.0.0.1', port: srv.port, secure: false } };
    let list = await jmap.maskedList(account);
    assert.deepStrictEqual(list.map((x) => x.email), ['old.one@fastmail.example']); // deleted left out
    const made = await jmap.maskedCreate(account, { forDomain: 'https://shop.example', description: 'Newsletter' });
    assert.match(made.email, /^fresh\d@fastmail\.example$/);
    assert.strictEqual(srv.items[made.id].state, 'enabled');
    assert.strictEqual(srv.items[made.id].forDomain, 'https://shop.example');
    list = await jmap.maskedList(account);
    assert.strictEqual(list[0].email, made.email); // newest first
    await jmap.maskedSetState(account, made.id, 'disabled');
    assert.strictEqual(srv.items[made.id].state, 'disabled');
    await jmap.maskedSetState(account, made.id, 'deleted');
    assert.ok(!(await jmap.maskedList(account)).some((x) => x.id === made.id));
    await assert.rejects(jmap.maskedSetState(account, made.id, 'bogus'));
  } finally {
    srv.server.close();
  }
});

test('masked addresses: a server without the capability says so', async () => {
  const srv = await maskedServer({ withMasked: false });
  try {
    const account = { id: 'fm2', email: 'me@x.example', secret: 't', authType: 'token', protocol: 'jmap', incoming: { host: '127.0.0.1', port: srv.port, secure: false } };
    await assert.rejects(jmap.maskedList(account), (err) => err.code === 'MASKED_UNSUPPORTED');
  } finally {
    srv.server.close();
  }
});

/* ------------------------------------------------------------------ */
/* Portable mode                                                       */
/* ------------------------------------------------------------------ */

test('portable: where the program and its data folder are', () => {
  assert.strictEqual(portable.programDir({ platform: 'win32', env: { PORTABLE_EXECUTABLE_DIR: 'E:\\Apps' }, execPath: 'C:\\Temp\\x\\MailSpace.exe' }), 'E:\\Apps');
  assert.strictEqual(portable.programDir({ platform: 'linux', env: { APPIMAGE: '/media/stick/MailSpace.AppImage' }, execPath: '/tmp/.mount_x/mailspace' }), '/media/stick');
  assert.strictEqual(portable.programDir({ platform: 'linux', env: {}, execPath: '/opt/ms/mailspace' }), '/opt/ms');
  assert.strictEqual(portable.programDir({ platform: 'darwin', env: {}, execPath: '/Volumes/S/MailSpace.app/Contents/MacOS/MailSpace' }), '/Volumes/S');
  const seen = [];
  const found = portable.findDataDir({ platform: 'linux', env: { APPIMAGE: '/media/stick/MailSpace.AppImage' } }, (p) => { seen.push(p); return true; });
  assert.strictEqual(found, path.join('/media/stick', 'MailSpace-data'));
  assert.strictEqual(portable.findDataDir({ platform: 'linux', env: {}, execPath: '/opt/ms/mailspace' }, () => false), null);
});

test('portable: master password, secrets and change of password', () => {
  const dir = path.join(userData, 'MailSpace-data');
  fs.mkdirSync(dir);
  portable.useDataDir(dir);
  assert.strictEqual(portable.needs(), 'create');
  portable.create('correct horse');
  assert.ok(portable.unlocked() && portable.hasPassword());

  // The store encrypts with the master password now.
  const sealed = store.encryptSecret('imap-password');
  assert.ok(sealed.startsWith('pw1:'));
  assert.strictEqual(store.decryptSecret(sealed), 'imap-password');
  assert.notStrictEqual(store.encryptSecret('imap-password'), sealed); // fresh IV every time

  // A file with secrets in it, as the store would write it.
  fs.writeFileSync(path.join(dir, 'mailspace.json'), JSON.stringify({ accounts: [{ id: 'a', secret: sealed, name: 'pw1:not-a-secret?' }], settings: {} }));

  // Next start: wrong and right password.
  portable.useDataDir(dir);
  assert.strictEqual(portable.needs(), 'unlock');
  assert.strictEqual(portable.unlock('wrong horse'), false);
  assert.strictEqual(store.decryptSecret(sealed), '');
  assert.strictEqual(portable.unlock('correct horse'), true);
  assert.strictEqual(store.decryptSecret(sealed), 'imap-password');

  // Change: the secrets in the file are converted.
  const converted = portable.changePassword('battery staple', store.decryptSecret);
  assert.ok(converted >= 1);
  const after = JSON.parse(fs.readFileSync(path.join(dir, 'mailspace.json'), 'utf8')).accounts[0].secret;
  assert.ok(after.startsWith('pw1:') && after !== sealed);
  portable.useDataDir(dir);
  assert.strictEqual(portable.unlock('correct horse'), false);
  assert.strictEqual(portable.unlock('battery staple'), true);
  assert.strictEqual(store.decryptSecret(after), 'imap-password');

  // Forgotten: secrets gone, accounts kept, new password works.
  portable.useDataDir(dir);
  portable.forget('new password');
  const data = JSON.parse(fs.readFileSync(path.join(dir, 'mailspace.json'), 'utf8'));
  assert.strictEqual(data.accounts[0].id, 'a');
  assert.strictEqual(data.accounts[0].secret, '');
  portable.useDataDir(dir);
  assert.strictEqual(portable.unlock('new password'), true);

  // Without a master password: nothing to ask, secrets only encoded.
  portable.changePassword('', store.decryptSecret);
  portable.useDataDir(dir);
  assert.strictEqual(portable.needs(), 'none');
  portable.unlock('');
  assert.ok(store.encryptSecret('x').startsWith('b64:'));
  portable.useDataDir(null);
});

test('portable: re-encryption touches only stored secrets', () => {
  const { value, count } = portable.reencryptValue(
    { a: 'b64:' + Buffer.from('one').toString('base64'), b: ['enc:xyz', 'plain text'], c: { d: 5, e: 'pw1:abc' } },
    (s) => (s.startsWith('b64:') ? Buffer.from(s.slice(4), 'base64').toString() : ''),
    (p) => `NEW:${p}`
  );
  assert.strictEqual(count, 3);
  assert.deepStrictEqual(value, { a: 'NEW:one', b: ['', 'plain text'], c: { d: 5, e: '' } });
});

/* ------------------------------------------------------------------ */
/* Settings and translations                                           */
/* ------------------------------------------------------------------ */

test('settings: toolbar, quick filter and send warnings are cleaned', () => {
  const s = store.saveSettings({
    readerToolbar: { bar: ['reply', 'nonsense'], more: [], known: TB.IDS },
    quickFilterBar: false,
    sendWarnings: { openRecipients: false, threshold: 9999, external: 'yes' }
  });
  assert.deepStrictEqual(s.readerToolbar.bar, ['reply']);
  assert.deepStrictEqual(s.readerToolbar.more, []);
  assert.strictEqual(s.quickFilterBar, false);
  assert.strictEqual(s.sendWarnings.openRecipients, false);
  assert.ok(s.sendWarnings.threshold <= 1000);
  assert.strictEqual(typeof s.sendWarnings.external, 'boolean');
});

test('i18n: the 3.3.3 texts exist in every language', () => {
  const keys = ['editToolbar', 'editToolbarHint', 'toolbarSeparator', 'toolbarMoreEmpty', 'quickFilterBar', 'quickUnread', 'quickClear',
    'warnTitle', 'warnOpenRecipients', 'warnExternal', 'warnSettings', 'maskedAddresses', 'maskedSender', 'errMaskedUnsupported',
    'portableMode', 'portableUnlockTitle', 'portableNoPasswordWarn', 'portableChange', 'done'];
  for (const lang of Object.keys(i18n.STRINGS)) {
    for (const k of keys) assert.ok(i18n.STRINGS[lang][k], `${lang}.${k}`);
  }
  for (const lang of Object.keys(i18n.STRINGS)) {
    assert.ok(i18n.STRINGS[lang].warnOpenRecipients.includes('{n}'), lang);
    assert.ok(i18n.STRINGS[lang].warnExternal.includes('{domains}'), lang);
  }
  assert.strictEqual(i18n.ERROR_TEXTS.MASKED_UNSUPPORTED, 'errMaskedUnsupported');
});
