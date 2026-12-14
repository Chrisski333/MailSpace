'use strict';
/**
 * Tests for version 3.1.0:
 *  - unsubscribe.js: reading List-Unsubscribe / List-Unsubscribe-Post and
 *    the one-click request of RFC 8058
 *  - preview.js: kinds of attachment previews (text, audio, video, ...)
 *  - vacation.js: the Sieve part of the out-of-office reply (building,
 *    inserting into an existing script, reading back) and the Gmail /
 *    Microsoft Graph requests (with a fake fetch)
 *  - managesieve.js: the reader of server answers (lines and literals)
 *  - filelink.js: uploads to WebDAV, Nextcloud, OneDrive and Google Drive
 *    (with a fake fetch)
 *  - store.js: the new settings and the storage services
 *  - mail.js: unique names when attachments are saved
 *  - the new texts exist in every language
 * The sidebar, sorting, dialogs and the composer are tested in the window
 * (end-to-end tests).
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-310-'));
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => userData }, safeStorage: { isEncryptionAvailable: () => false }, shell: {} };
  return origLoad.call(this, request, parent, isMain);
};
const store = require('../src/main/store');
const mail = require('../src/main/mail');
Module._load = origLoad;
const i18n = require('../src/shared/i18n');
const unsubscribe = require('../src/main/unsubscribe');
const preview = require('../src/main/preview');
const vacation = require('../src/main/vacation');
const sieve = require('../src/main/managesieve');
const filelink = require('../src/main/filelink');

/** Header lines as mailparser gives them. */
const lines = (headers) => Object.entries(headers).map(([key, value]) => ({ key: key.toLowerCase(), line: `${key}: ${value}` }));

/** A fake fetch: records the requests and answers with the given function. */
function fakeFetch(answer) {
  const calls = [];
  const fn = async (url, init = {}) => {
    let body = init.body;
    // Streams (file uploads) are read, so the test can check the content.
    if (body && typeof body.getReader === 'function') body = Buffer.from(await new Response(body).arrayBuffer());
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body });
    const r = await answer(String(url), init, calls.length);
    return new Response(r.body === undefined ? null : typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status || 200, headers: r.headers || {} });
  };
  fn.calls = calls;
  return fn;
}

/* ------------------------------------------------------------------ */
/* Unsubscribe                                                         */
/* ------------------------------------------------------------------ */

test('List-Unsubscribe: one-click, mailto and web addresses', () => {
  const both = unsubscribe.parse(lines({
    'List-Unsubscribe': '<mailto:leave@lists.example.invalid?subject=unsubscribe>, <https://news.example.invalid/u/123>',
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
  }));
  assert.strictEqual(both.oneClick, 'https://news.example.invalid/u/123');
  assert.strictEqual(both.mailto, 'mailto:leave@lists.example.invalid?subject=unsubscribe');

  // Without the Post header the https address is only a web page.
  const web = unsubscribe.parse(lines({ 'List-Unsubscribe': '<https://news.example.invalid/u/123>' }));
  assert.strictEqual(web.oneClick, null);
  assert.strictEqual(web.web, 'https://news.example.invalid/u/123');

  // Folded header lines are joined.
  const folded = unsubscribe.parse([{ key: 'list-unsubscribe', line: 'List-Unsubscribe: <mailto:a@example.invalid>,\r\n <http://example.invalid/x>' }]);
  assert.strictEqual(folded.mailto, 'mailto:a@example.invalid');

  // Nothing usable: no address, addresses with passwords, other schemes.
  assert.strictEqual(unsubscribe.parse(lines({ Subject: 'Hi' })), null);
  assert.strictEqual(unsubscribe.parse(lines({ 'List-Unsubscribe': '<javascript:alert(1)>' })), null);
  const cred = unsubscribe.parse(lines({ 'List-Unsubscribe': '<https://user:pw@example.invalid/u>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }));
  assert.strictEqual(cred, null);

  const m = unsubscribe.parseMailto('mailto:leave@lists.example.invalid?subject=unsubscribe%20me&body=stop');
  assert.strictEqual(m.to, 'leave@lists.example.invalid');
  assert.strictEqual(m.subject, 'unsubscribe me');
  assert.strictEqual(m.text, 'stop');
});

test('one-click unsubscribe sends the POST of RFC 8058 without cookies', async () => {
  const fetchFn = fakeFetch(() => ({ status: 202 }));
  assert.strictEqual(await unsubscribe.oneClick('https://news.example.invalid/u/1', fetchFn), true);
  const [call] = fetchFn.calls;
  assert.strictEqual(call.method, 'POST');
  assert.strictEqual(String(call.body), 'List-Unsubscribe=One-Click');
  assert.match(call.headers['Content-Type'], /application\/x-www-form-urlencoded/);

  const failing = fakeFetch(() => ({ status: 500 }));
  await assert.rejects(unsubscribe.oneClick('https://news.example.invalid/u/1', failing), (err) => err.code === 'UNSUBSCRIBE_FAILED' && /500/.test(err.vars.detail));
});

/* ------------------------------------------------------------------ */
/* Previews                                                            */
/* ------------------------------------------------------------------ */

test('attachment previews by type and name', () => {
  const img = preview.previewOf({ filename: 'a.png', contentType: 'image/png', content: Buffer.from([1, 2, 3]) });
  assert.strictEqual(img.kind, 'image');
  assert.match(img.url, /^data:image\/png;base64,/);

  assert.strictEqual(preview.previewOf({ filename: 'x.pdf', contentType: 'application/pdf', content: Buffer.alloc(1) }).kind, 'pdf');

  const text = preview.previewOf({ filename: 'notes.txt', contentType: 'text/plain', content: Buffer.from('Grüße\nZeile 2') });
  assert.deepStrictEqual([text.kind, text.text, text.truncated], ['text', 'Grüße\nZeile 2', false]);
  // Latin-1 text (not valid UTF-8) is still readable.
  assert.strictEqual(preview.decodeText(Buffer.from([0x47, 0x72, 0xfc, 0xdf, 0x65])), 'Grüße');
  // Known text files sent as octet-stream.
  assert.strictEqual(preview.previewOf({ filename: 'data.csv', contentType: 'application/octet-stream', content: Buffer.from('a;b') }).kind, 'text');
  // Long text is cut.
  const long = preview.previewOf({ filename: 'big.log', contentType: 'text/plain', content: Buffer.alloc(preview.PREVIEW_TEXT_MAX + 10, 'a') });
  assert.strictEqual(long.truncated, true);
  assert.strictEqual(long.text.length, preview.PREVIEW_TEXT_MAX);

  const audio = preview.previewOf({ filename: 'v.mp3', contentType: 'audio/mpeg', content: Buffer.alloc(4) });
  assert.deepStrictEqual([audio.kind, audio.contentType, audio.data.length], ['audio', 'audio/mpeg', 4]);
  assert.strictEqual(preview.previewOf({ filename: 'clip.mov', contentType: 'video/quicktime', content: Buffer.alloc(4) }).contentType, 'video/mp4');
  assert.strictEqual(preview.previewOf({ filename: 'song.ogg', contentType: 'application/octet-stream', content: Buffer.alloc(4) }).kind, 'audio');
  assert.strictEqual(preview.previewOf({ filename: 'x.zip', contentType: 'application/zip', content: Buffer.alloc(4) }).kind, 'none');
});

/* ------------------------------------------------------------------ */
/* Out-of-office reply                                                 */
/* ------------------------------------------------------------------ */

test('out-of-office: method per account and form checks', () => {
  assert.strictEqual(vacation.methodOf({ provider: 'gmail' }), 'google');
  assert.strictEqual(vacation.methodOf({ provider: 'outlook' }), 'microsoft');
  assert.strictEqual(vacation.methodOf({ provider: 'icloud' }), '');
  assert.strictEqual(vacation.methodOf({ provider: 'imap' }), 'sieve');
  assert.strictEqual(vacation.methodOf({ provider: 'imap', authType: 'oauth2' }), '');

  assert.throws(() => vacation.clean({ enabled: true, message: ' ' }), (e) => e.code === 'VACATION_TEXT');
  assert.throws(() => vacation.clean({ enabled: true, message: 'x', start: '2026-05-10', end: '2026-05-01' }), (e) => e.code === 'VACATION_DATES');
  const v = vacation.clean({ enabled: true, message: 'a\r\nb', start: 'nonsense', subject: 'S\nT' });
  assert.deepStrictEqual(v, { enabled: true, start: '', end: '', subject: 'S T', message: 'a\nb' });
});

test('out-of-office: the Sieve part, inserted into an own script and read back', () => {
  const form = { enabled: true, start: '2026-07-01', end: '2026-07-14', subject: 'Away "now"', message: 'I am away.\nBack on 15 July.' };
  const block = vacation.sieveBlock(form, ['me@example.invalid']);
  assert.match(block, /^# BEGIN MailSpace vacation/);
  assert.match(block, /require \["vacation", "date", "relational"\];/);
  assert.match(block, /currentdate :value "ge" "date" "2026-07-01"/);
  assert.match(block, /:addresses \["me@example\.invalid"\]/);
  assert.match(block, /:subject "Away \\"now\\""/);
  assert.strictEqual(vacation.sieveBlock({ ...form, enabled: false }, []), '');
  // Without dates no date test (and no date extension) is needed.
  assert.doesNotMatch(vacation.sieveBlock({ ...form, start: '', end: '' }, []), /date/);

  const own = 'require ["fileinto"];\n# my filter\nif header :contains "subject" "invoice" { fileinto "Bills"; }\n';
  const merged = vacation.insertBlock(own, block);
  // The part comes after the require of the user and before the rules.
  assert.ok(merged.indexOf('require ["fileinto"]') < merged.indexOf('# BEGIN MailSpace'));
  assert.ok(merged.indexOf('# END MailSpace vacation') < merged.indexOf('if header'));
  assert.deepStrictEqual(vacation.parseBlock(merged), form);
  // Saving again replaces the part instead of adding a second one.
  const again = vacation.insertBlock(merged, vacation.sieveBlock({ ...form, message: 'New text' }, []));
  assert.strictEqual(again.split('# BEGIN MailSpace').length, 2);
  assert.strictEqual(vacation.parseBlock(again).message, 'New text');
  // Switching off removes the part and leaves the own rules alone.
  assert.strictEqual(vacation.insertBlock(again, ''), own);
  assert.strictEqual(vacation.parseBlock(own), null);
});

test('out-of-office: Gmail settings (fake fetch)', async () => {
  const fetchFn = fakeFetch((url, init) => (init.method === 'PUT' ? { body: {} }
    : { body: { enableAutoReply: true, responseSubject: 'Away', responseBodyHtml: '<div>Line 1<br>Line &amp; 2</div>' } }));
  const got = await vacation.googleGet('token-1', fetchFn);
  assert.deepStrictEqual(got, { enabled: true, start: '', end: '', subject: 'Away', message: 'Line 1\nLine & 2' });
  assert.strictEqual(fetchFn.calls[0].headers.Authorization, 'Bearer token-1');
  assert.match(fetchFn.calls[0].url, /gmail\/v1\/users\/me\/settings\/vacation$/);

  await vacation.googleSet('token-1', { enabled: true, start: '2026-08-01', end: '2026-08-02', subject: 'S', message: 'M' }, fetchFn);
  const body = JSON.parse(fetchFn.calls[1].body);
  assert.strictEqual(fetchFn.calls[1].method, 'PUT');
  assert.strictEqual(body.enableAutoReply, true);
  assert.strictEqual(body.responseBodyPlainText, 'M');
  // Start at the beginning of the first day, end at the end of the last.
  assert.strictEqual(new Date(Number(body.startTime)).getDate(), 1);
  assert.strictEqual(Number(body.endTime) - Number(body.startTime), 2 * 86400000 - 1);
});

test('out-of-office: Microsoft automatic replies (fake fetch)', async () => {
  const fetchFn = fakeFetch((url, init) => (init.method === 'PATCH' ? { body: {} } : {
    body: { automaticRepliesSetting: { status: 'scheduled', externalReplyMessage: '<p>Hello<br>there</p>', scheduledStartDateTime: { dateTime: '2026-09-01T00:00:00' }, scheduledEndDateTime: { dateTime: '2026-09-05T23:59:59' } } }
  }));
  const got = await vacation.microsoftGet('t', fetchFn);
  assert.deepStrictEqual(got, { enabled: true, start: '2026-09-01', end: '2026-09-05', subject: '', message: 'Hello\nthere' });

  await vacation.microsoftSet('t', { enabled: true, start: '2026-09-01', end: '', message: 'a < b' }, fetchFn);
  const s = JSON.parse(fetchFn.calls[1].body).automaticRepliesSetting;
  assert.strictEqual(s.status, 'scheduled');
  assert.strictEqual(s.externalReplyMessage, '<div>a &lt; b</div>');
  // An open end becomes one year later.
  assert.strictEqual(s.scheduledEndDateTime.dateTime, '2027-09-01T23:59:59');

  await vacation.microsoftSet('t', { enabled: false, message: '' }, fetchFn);
  assert.strictEqual(JSON.parse(fetchFn.calls[2].body).automaticRepliesSetting.status, 'disabled');
});

test('ManageSieve: answers with lines, literals and quoted strings', async () => {
  const r = new sieve.Reader();
  const answer = sieve.readResponse(r);
  // Arrives in pieces, as on a network.
  r.push(Buffer.from('"IMPLEMENTATION" "Dovecot"\r\n"SIEVE" "fileinto vac'));
  r.push(Buffer.from('ation date"\r\nOK "Ready."\r\n'));
  const res = await answer;
  assert.strictEqual(res.status, 'OK');
  assert.deepStrictEqual(res.lines, ['"IMPLEMENTATION" "Dovecot"', '"SIEVE" "fileinto vacation date"']);

  const script = 'require "vacation";\r\nvacation "Grüße";\r\n';
  const next = sieve.readResponse(r);
  r.push(Buffer.concat([Buffer.from(`{${Buffer.byteLength(script)}}\r\n`), Buffer.from(script), Buffer.from('\r\nOK "Getscript completed."\r\n')]));
  const got = await next;
  assert.strictEqual(sieve.unquote(got.lines[0]), script);

  const no = sieve.readResponse(r);
  r.push(Buffer.from('NO (QUOTA) "Too big"\r\n'));
  assert.strictEqual((await no).status, 'NO');

  assert.strictEqual(sieve.quote('a "b" \\c'), '"a \\"b\\" \\\\c"');
  assert.strictEqual(sieve.literal('äb'), '{3+}\r\näb');
  assert.strictEqual(sieve.unquote('"x\\"y"'), 'x"y');
});

/* ------------------------------------------------------------------ */
/* Large attachments as links                                          */
/* ------------------------------------------------------------------ */

const sample = path.join(userData, 'Report 2026.pdf');
fs.writeFileSync(sample, Buffer.alloc(1000, 7));

test('filelink: WebDAV upload and public address', async () => {
  const fetchFn = fakeFetch(() => ({ status: 201 }));
  const progress = [];
  const res = await filelink.upload({ type: 'webdav', url: 'https://dav.example.invalid/up', publicUrl: 'https://files.example.invalid/up', user: 'u', secret: 'p' },
    sample, { fetch: fetchFn, onProgress: (d, t) => progress.push([d, t]) });
  const [put] = fetchFn.calls;
  assert.strictEqual(put.method, 'PUT');
  assert.strictEqual(put.headers.Authorization, `Basic ${Buffer.from('u:p').toString('base64')}`);
  assert.strictEqual(put.body.length, 1000);
  // A unique name with the time; spaces are encoded.
  assert.match(put.url, /^https:\/\/dav\.example\.invalid\/up\/Report%202026_\d{14}\.pdf$/);
  assert.strictEqual(res.url, put.url.replace('https://dav.example.invalid', 'https://files.example.invalid'));
  assert.deepStrictEqual([res.name, res.size], ['Report 2026.pdf', 1000]);
  assert.deepStrictEqual(progress.at(-1), [1000, 1000]);

  const denied = fakeFetch(() => ({ status: 401 }));
  await assert.rejects(filelink.upload({ type: 'webdav', url: 'https://dav.example.invalid/up', publicUrl: 'https://x.invalid', user: 'u', secret: 'bad' }, sample, { fetch: denied }),
    (e) => e.code === 'FILELINK_AUTH');
  await assert.rejects(filelink.upload({ type: 'webdav', url: 'https://dav.example.invalid/up' }, sample, { fetch: denied }), (e) => e.code === 'FILELINK_CONFIG');
});

test('filelink: Nextcloud folders, upload and public share', async () => {
  const fetchFn = fakeFetch((url, init) => {
    if (init.method === 'MKCOL') return { status: url.endsWith('/MailSpace') ? 405 : 201 }; // the first folder exists
    if (init.method === 'PUT') return { status: 201 };
    return { body: { ocs: { meta: { status: 'ok' }, data: { url: 'https://cloud.example.invalid/s/AbC' } } } };
  });
  const res = await filelink.upload({ type: 'nextcloud', url: 'https://cloud.example.invalid', user: 'anna', secret: 'app-pw', folder: 'MailSpace/Mail 2026' }, sample, { fetch: fetchFn });
  assert.strictEqual(res.url, 'https://cloud.example.invalid/s/AbC');
  assert.deepStrictEqual(fetchFn.calls.map((c) => c.method), ['MKCOL', 'MKCOL', 'PUT', 'POST']);
  assert.strictEqual(fetchFn.calls[1].url, 'https://cloud.example.invalid/remote.php/dav/files/anna/MailSpace/Mail%202026');
  const share = new URLSearchParams(fetchFn.calls[3].body.toString());
  assert.strictEqual(share.get('shareType'), '3');
  assert.strictEqual(share.get('permissions'), '1');
  assert.match(share.get('path'), /^\/MailSpace\/Mail 2026\/Report 2026_\d{14}\.pdf$/);
  assert.strictEqual(fetchFn.calls[3].headers['OCS-APIRequest'], 'true');
});

test('filelink: OneDrive upload session and anonymous link', async () => {
  const fetchFn = fakeFetch((url) => {
    if (url.includes('createUploadSession')) return { body: { uploadUrl: 'https://upload.example.invalid/session1' } };
    if (url.startsWith('https://upload.example.invalid')) return { status: 201, body: { id: 'ITEM1' } };
    return { body: { link: { webUrl: 'https://1drv.example.invalid/v/abc' } } };
  });
  const saved = [];
  const res = await filelink.upload({ id: 'od-1', type: 'onedrive', secret: 'refresh-1' }, sample, {
    fetch: fetchFn,
    refresh: async (provider, token, scope) => {
      assert.deepStrictEqual([provider, token, scope], ['microsoft', 'refresh-1', filelink.ONEDRIVE_SCOPE]);
      return { accessToken: 'access-1', refreshToken: 'refresh-2', expires: Date.now() + 3600e3 };
    },
    saveSecret: (s) => saved.push(s)
  });
  assert.strictEqual(res.url, 'https://1drv.example.invalid/v/abc');
  // A new refresh token is stored.
  assert.deepStrictEqual(saved, ['refresh-2']);
  assert.match(fetchFn.calls[0].url, /\/me\/drive\/special\/approot:\/Report%202026_\d{14}\.pdf:\/createUploadSession$/);
  assert.strictEqual(fetchFn.calls[0].headers.Authorization, 'Bearer access-1');
  // The upload address carries its own permission: no token there.
  assert.strictEqual(fetchFn.calls[1].headers.Authorization, undefined);
  assert.strictEqual(fetchFn.calls[1].headers['Content-Range'], 'bytes 0-999/1000');
  assert.deepStrictEqual(JSON.parse(fetchFn.calls[2].body), { type: 'view', scope: 'anonymous' });
  // Without a stored sign-in: sign in again.
  await assert.rejects(filelink.upload({ id: 'od-2', type: 'onedrive', secret: '' }, sample, { fetch: fetchFn }), (e) => e.code === 'FILELINK_AUTH');
});

test('filelink: Google Drive folder, resumable upload and sharing', async () => {
  const fetchFn = fakeFetch((url, init) => {
    if (url.includes('/drive/v3/files?q=')) return { body: { files: [] } };
    if (url.includes('/drive/v3/files?fields=id')) return { body: { id: 'FOLDER1' } };
    if (url.includes('uploadType=resumable')) return { headers: { location: 'https://upload.example.invalid/g1' }, body: {} };
    if (url.startsWith('https://upload.example.invalid')) return { body: { id: 'FILE1', webViewLink: 'https://drive.example.invalid/file/FILE1' } };
    if (url.endsWith('/permissions')) return { body: { id: 'anyone' } };
    return { status: 404 };
  });
  const res = await filelink.upload({ id: 'gd-1', type: 'gdrive', secret: 'r', folder: 'MailSpace' }, sample, {
    fetch: fetchFn, refresh: async () => ({ accessToken: 'g-access', refreshToken: 'r', expires: Date.now() + 3600e3 }), saveSecret: () => assert.fail('unchanged token')
  });
  assert.strictEqual(res.url, 'https://drive.example.invalid/file/FILE1');
  assert.deepStrictEqual(JSON.parse(fetchFn.calls[2].body).parents, ['FOLDER1']);
  assert.deepStrictEqual(JSON.parse(fetchFn.calls[4].body), { role: 'reader', type: 'anyone' });
});

test('filelink: names stay unique and readable', () => {
  assert.match(filelink.uploadName('a.tar.gz'), /^a\.tar_\d{14}\.gz$/);
  assert.match(filelink.uploadName('README'), /^README_\d{14}$/);
  // OneDrive needs parts in steps of 320 KiB, Google Drive of 256 KiB.
  assert.strictEqual(filelink.CHUNK % (320 * 1024), 0);
  assert.strictEqual(filelink.CHUNK % (256 * 1024), 0);
});

/* ------------------------------------------------------------------ */
/* Settings and storage                                                */
/* ------------------------------------------------------------------ */

test('store: sidebar order, list sort and link threshold are checked', () => {
  const s = store.saveSettings({
    sidebarOrder: ['tags', 'mailboxes', 'a:1', 42, 'x'.repeat(500)],
    mailboxOrder: ['unified', 'smart:today'],
    listSort: { field: 'size', dir: 'asc', groups: true },
    filelinkThreshold: 5000
  });
  assert.deepStrictEqual(s.sidebarOrder.slice(0, 3), ['tags', 'mailboxes', 'a:1']);
  assert.ok(s.sidebarOrder.every((k) => typeof k === 'string' && k.length < 500));
  assert.deepStrictEqual(s.mailboxOrder, ['unified', 'smart:today']);
  assert.deepStrictEqual(s.listSort, { field: 'size', dir: 'asc', groups: true });
  assert.strictEqual(s.filelinkThreshold, 1000);
  const bad = store.saveSettings({ listSort: { field: 'colour', dir: 'up' }, filelinkThreshold: -3 });
  assert.strictEqual(bad.listSort.field, 'date');
  assert.strictEqual(bad.listSort.dir, 'desc');
  assert.strictEqual(bad.filelinkThreshold, 1);
});

test('store: storage services keep their password out of the list', () => {
  const id = store.saveFilelink({ type: 'nextcloud', name: 'Cloud', url: 'https://cloud.example.invalid/', user: 'anna', secret: 'app-pw' });
  const listed = store.listFilelinks().find((f) => f.id === id);
  assert.strictEqual(listed.secret, undefined);
  assert.strictEqual(listed.hasSecret, true);
  assert.strictEqual(listed.url, 'https://cloud.example.invalid');
  assert.strictEqual(listed.folder, 'MailSpace');
  assert.strictEqual(store.getFilelink(id).secret, 'app-pw');
  // Changing without a password keeps the old one.
  store.saveFilelink({ id, type: 'nextcloud', name: 'Cloud 2', url: 'https://cloud.example.invalid', user: 'anna' });
  assert.strictEqual(store.getFilelink(id).secret, 'app-pw');
  assert.strictEqual(store.getFilelink(id).name, 'Cloud 2');
  // Only encrypted addresses (plain http only to this computer).
  const plain = store.saveFilelink({ type: 'webdav', url: 'http://dav.example.invalid', publicUrl: 'http://127.0.0.1:8080/x' });
  assert.strictEqual(store.getFilelink(plain).url, '');
  assert.strictEqual(store.getFilelink(plain).publicUrl, 'http://127.0.0.1:8080/x');
  assert.throws(() => store.saveFilelink({ type: 'ftp' }));
  store.deleteFilelink(id);
  store.deleteFilelink(plain);
  assert.strictEqual(store.listFilelinks().length, 0);
  assert.throws(() => store.getFilelink(id), (e) => e.code === 'FILELINK_UNKNOWN');
});

test('saved attachments never replace existing files', () => {
  const taken = new Set(['a.txt']);
  assert.strictEqual(mail.freeName('b.txt', taken), 'b.txt');
  assert.strictEqual(mail.freeName('A.TXT', taken), 'A (2).TXT');
  taken.add('a (2).txt');
  assert.strictEqual(mail.freeName('a.txt', taken), 'a (3).txt');
  assert.strictEqual(mail.freeName('README', new Set(['readme'])), 'README (2)');
});

/* ------------------------------------------------------------------ */
/* Texts                                                               */
/* ------------------------------------------------------------------ */

test('the texts of 3.1.0 exist in every language', () => {
  const keys = ['sortBy', 'sortNewest', 'showGroups', 'groupToday', 'groupLastWeek', 'sizeHuge', 'unsubscribe', 'unsubscribeConfirm',
    'saveAllAttachments', 'folderAttachments', 'previewUnsupported', 'vacation', 'vacationHintSieve', 'filelinks', 'filelinkIntro',
    'filelinkUploading', 'errSieveConnect', 'errFilelinkAuth'];
  for (const [lang, table] of Object.entries(i18n.STRINGS)) {
    for (const k of keys) assert.ok(table[k], `${lang}: ${k}`);
  }
  for (const code of ['UNSUBSCRIBE_FAILED', 'VACATION_UNSUPPORTED', 'SIEVE_NO_TLS', 'FILELINK_CONFIG', 'FILELINK_UNKNOWN']) {
    assert.ok(i18n.STRINGS.en[i18n.ERROR_TEXTS[code]], code);
  }
  // Placeholders survive the translation.
  for (const table of Object.values(i18n.STRINGS)) {
    assert.match(table.unsubscribeConfirm, /\{from\}/);
    assert.match(table.filelinkUploading, /\{name\}.*\{pct\}/);
    assert.match(table.attachmentsSaved, /\{n\}.*\{folder\}|\{folder\}.*\{n\}/);
  }
  const t = i18n.translator('de');
  assert.strictEqual(i18n.errorText(t, { code: 'SIEVE_CONNECT', vars: { host: 'mail.example.invalid' } }),
    'Der Filterserver mail.example.invalid ist nicht erreichbar. Bitte prüfen Sie Server und Port unter „Filterserver“.');
});
