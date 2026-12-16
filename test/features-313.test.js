'use strict';
/**
 * Tests for version 3.1.3:
 *  - "Undo send": a held message waits in the scheduler, is not listed
 *    under "Scheduled", can be taken back (with its attachment copies and
 *    the draft it came from) and is sent when due or when MailSpace quits
 *  - store.js: the "Undo send" setting (off by default, fixed choices)
 *  - Polish, Czech and Slovak are complete and keep the placeholders
 * The countdown bar and the notes' frames are tested end-to-end.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-313-'));
const sent = [];
const mailMock = { sendMail: async (accountId, mail) => { sent.push({ accountId, mail }); } };
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => userData }, safeStorage: { isEncryptionAvailable: () => false }, shell: {} };
  if (request === './mail') return mailMock;
  return origLoad.call(this, request, parent, isMain);
};
const scheduler = require('../src/main/scheduler');
const store = require('../src/main/store');
Module._load = origLoad;
const i18n = require('../src/shared/i18n');

test.after(() => { scheduler.stop(); fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

const events = [];
scheduler.init((e) => events.push(e));

test('undo send: held, hidden from "Scheduled", taken back with attachments and draft', () => {
  const file = path.join(userData, 'brief.txt');
  fs.writeFileSync(file, 'hello world');
  const message = { to: 'a@example.invalid', subject: 'Held', text: 'x', attachments: [{ path: file, name: 'brief.txt' }], draft: { folder: 'Drafts', uid: 7 } };
  const id = scheduler.scheduleSend('acc1', message, Date.now() + 60000, { undo: true });
  const normal = scheduler.scheduleSend('acc1', { ...message, attachments: [] }, Date.now() + 3600000);
  assert.ok(scheduler.hasHeld());
  assert.deepStrictEqual(scheduler.list().map((j) => j.id), [normal], 'held message not in the "Scheduled" list');

  const back = scheduler.takeBack(id);
  assert.strictEqual(back.accountId, 'acc1');
  assert.strictEqual(back.mail.subject, 'Held');
  assert.deepStrictEqual(back.mail.draft, { folder: 'Drafts', uid: 7 });
  // The attachment is the copy in the outbox (the original may be gone).
  assert.notStrictEqual(back.mail.attachments[0].path, file);
  assert.strictEqual(fs.readFileSync(back.mail.attachments[0].path, 'utf8'), 'hello world');
  assert.strictEqual(back.mail.attachments[0].size, 11);
  assert.ok(!scheduler.hasHeld());
  // Taking back twice, or an ordinary scheduled message, gives nothing.
  assert.strictEqual(scheduler.takeBack(id), null);
  assert.strictEqual(scheduler.takeBack(normal), null);
  return scheduler.cancel(normal);
});

test('undo send: held messages are sent when MailSpace quits', async () => {
  sent.length = 0;
  scheduler.scheduleSend('acc2', { to: 'b@example.invalid', subject: 'Quit', text: 'y' }, Date.now() + 60000, { undo: true });
  await scheduler.sendHeldNow();
  assert.deepStrictEqual(sent.map((s) => [s.accountId, s.mail.subject]), [['acc2', 'Quit']]);
  assert.ok(!scheduler.hasHeld());
  const ev = events.find((e) => e.type === 'sent' && e.subject === 'Quit');
  assert.ok(ev && ev.undo === true && ev.id, 'the window learns that the held message is sent');
});

test('store: "Undo send" off by default, only fixed choices', () => {
  assert.strictEqual(store.getSettings().undoSend, 0);
  assert.strictEqual(store.saveSettings({ undoSend: 10 }).undoSend, 10);
  assert.strictEqual(store.saveSettings({ undoSend: '30' }).undoSend, 30);
  assert.strictEqual(store.saveSettings({ undoSend: 7 }).undoSend, 0);
  assert.strictEqual(store.saveSettings({ undoSend: -5 }).undoSend, 0);
});

test('Polish, Czech and Slovak: complete, placeholders kept', () => {
  const en = i18n.STRINGS.en;
  const ph = (s) => (String(s).match(/\{\w+\}/g) || []).sort().join();
  for (const lang of ['pl', 'cs', 'sk']) {
    assert.ok(i18n.LANGUAGES[lang], lang);
    for (const k of Object.keys(en)) {
      assert.ok(i18n.STRINGS[lang][k], `${lang}.${k}`);
      assert.strictEqual(ph(i18n.STRINGS[lang][k]), ph(en[k]), `${lang}.${k} placeholders`);
    }
  }
  assert.strictEqual(i18n.translator('pl')('trash'), 'Kosz');
  assert.strictEqual(i18n.translator('cs')('emptyTrash'), 'Vysypat koš');
  assert.strictEqual(i18n.translator('sk')('undoSend'), 'Späť');
  assert.strictEqual(i18n.errorText(i18n.translator('sk'), { code: 'NOT_TRASH' }), 'Vyprázdniť sa dá len kôš.');
});
