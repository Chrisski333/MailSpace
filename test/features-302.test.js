'use strict';
/**
 * Tests for version 3.0.2:
 *  - pictures in the text of a message: data: URLs become inline parts
 *    with Content-ID links when a message is built (mail.js), and come back
 *    as pictures when the message (e.g. a draft) is read again
 *  - plain text messages have no HTML part
 *  - the new settings composeFormat and spellLanguages (store.js)
 *  - the new texts exist in every language
 * Tables, the plain text switch and dragging tags are tested in the window
 * (end-to-end tests), as they live in the renderer.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-302-'));
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => userData }, safeStorage: { isEncryptionAvailable: () => false }, shell: {} };
  return origLoad.call(this, request, parent, isMain);
};
const store = require('../src/main/store');
const mail = require('../src/main/mail');
const i18n = require('../src/shared/i18n');
Module._load = origLoad;
const MailComposer = require('nodemailer/lib/mail-composer');
const { simpleParser } = require('mailparser');

test.after(() => fs.rmSync(userData, { recursive: true, force: true }));

// A 1×1 PNG picture.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const account = { id: 'a1', email: 'me@example.invalid', name: 'Me' };

test('inlineDataImages turns data: pictures into cid links (one part per picture)', () => {
  const html = `<p>a<img src="data:image/png;base64,${PNG}" width="50">b<img alt="x" src='data:image/png;base64,${PNG}'></p>` +
    '<img src="data:text/html;base64,PHNjcmlwdD4=">';
  const out = mail.inlineDataImages(html);
  assert.strictEqual(out.attachments.length, 1, 'the same picture is attached once');
  const a = out.attachments[0];
  assert.strictEqual(a.contentType, 'image/png');
  assert.ok(Buffer.isBuffer(a.content) && a.content.length > 50);
  assert.match(a.filename, /^image-1\.png$/);
  assert.strictEqual(out.html.split(`cid:${a.cid}`).length - 1, 2, 'both pictures point to the part');
  assert.ok(!out.html.includes('data:'), 'no data: URL is left, other types are dropped');
  assert.match(out.html, /width="50"/, 'the size is kept');
});

test('a message with a picture is sent as multipart/related and reads back as picture', async () => {
  const message = mail.buildMessage(account, {
    to: 'you@example.invalid', subject: 'Pic', text: 'x',
    html: `<!DOCTYPE html><html><body><p>Hi</p><img src="data:image/png;base64,${PNG}" width="120"></body></html>`
  });
  assert.strictEqual(message.attachments.length, 1);
  const raw = await new MailComposer(message).compile().build();
  const source = raw.toString();
  assert.match(source, /multipart\/related/);
  assert.match(source, /Content-ID: <[^>]+@mailspace>/);
  const parsed = await simpleParser(raw);
  // mailparser puts the picture back as data: URL (drafts open with it).
  assert.match(parsed.html, /<img src="data:image\/png;base64,/);
  assert.strictEqual(parsed.attachments.filter((x) => !x.related).length, 0, 'the picture is no attachment of its own');
});

test('a plain text message has no HTML part', async () => {
  const message = mail.buildMessage(account, { to: 'you@example.invalid', subject: 'Plain', text: 'Line 1\nLine 2\n' });
  assert.strictEqual(message.html, undefined);
  const raw = (await new MailComposer(message).compile().build()).toString();
  assert.match(raw, /Content-Type: text\/plain/);
  assert.ok(!/text\/html/.test(raw));
});

test('settings: composeFormat and spellLanguages are cleaned', () => {
  let s = store.getSettings();
  assert.strictEqual(s.composeFormat, 'html');
  assert.deepStrictEqual(s.spellLanguages, []);
  s = store.saveSettings({ composeFormat: 'text', spellLanguages: ['de-DE', 'en-GB', '../x', 5, 'fr'] });
  assert.strictEqual(s.composeFormat, 'text');
  assert.deepStrictEqual(s.spellLanguages, ['de-DE', 'en-GB', 'fr']);
  s = store.saveSettings({ composeFormat: 'rtf', spellLanguages: 'de' });
  assert.strictEqual(s.composeFormat, 'html');
  assert.deepStrictEqual(s.spellLanguages, []);
});

test('the texts of 3.0.2 exist in every language', () => {
  const keys = ['insertImage', 'insertTable', 'tableRows', 'tableColumns', 'tableRowAdd', 'tableColAdd', 'tableRowRemove',
    'tableColRemove', 'tableRemove', 'imageSize', 'imageRemove', 'imageResize', 'imageTooLarge', 'plainText', 'plainTextHint',
    'plainTextLoses', 'spellLanguage', 'spellSystem', 'composeFormat', 'formatHtml', 'formatText', 'moveDown', 'insert'];
  assert.strictEqual(Object.keys(i18n.STRINGS).length, 12);
  for (const [lang, texts] of Object.entries(i18n.STRINGS)) {
    for (const k of keys) assert.ok(typeof texts[k] === 'string' && texts[k], `${lang}.${k}`);
  }
});
