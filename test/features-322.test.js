'use strict';
/**
 * Tests for version 3.2.2:
 *  - Outlook data files (pst.js): folders of a .pst and an .ost with the
 *    wrapper folders removed, messages turned into RFC 5322 sources
 *    (senders and recipients, HTML with inline pictures, attachments,
 *    state), RTF bodies, Exchange-internal addresses, contacts, and the
 *    folder lookup used when the tree is recreated in an account
 *  - phishing hint for first contacts (lookalike.js): look-alike
 *    characters, typos, other endings, hidden domains - and no warning for
 *    known domains, subdomains and free mail providers
 *  - folders kept offline: the account setting is normalised and changed
 *    one folder at a time, the cache reports how much of a folder it holds
 *  - pane sizes are stored within limits
 *  - the new texts exist in all languages with their placeholders
 * The dialogs and the background download are tested end-to-end.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { simpleParser } = require('mailparser');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-322-'));
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => userData }, safeStorage: { isEncryptionAvailable: () => false }, shell: {} };
  return origLoad.call(this, request, parent, isMain);
};
const store = require('../src/main/store');
const cache = require('../src/main/cache');
Module._load = origLoad;
const pst = require('../src/main/pst');
const lookalike = require('../src/main/lookalike');
const i18n = require('../src/shared/i18n');

test.after(() => { cache.close(); fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

/** Sample files that come with pst-extractor (not part of the built program). */
const SAMPLES = path.join(path.dirname(require.resolve('pst-extractor/package.json')), 'example', 'testdata');
const ENRON = path.join(SAMPLES, 'enron.pst');
const OST = path.join(SAMPLES, 'pstextractortest@outlook.com.ost');
const haveSamples = fs.existsSync(ENRON) && fs.existsSync(OST);

/** All messages of a file: [{ path, raw, flags }]. */
async function readAll(file) {
  const p = pst.open(file);
  try {
    const info = pst.listFolders(p);
    const out = [];
    for (const f of info.folders) {
      const reader = pst.messagesOf(p, f.id);
      for (;;) {
        const batch = await reader.next(25);
        if (!batch.length) break;
        for (const m of batch) out.push({ path: f.path.join('/'), ...m });
      }
      assert.strictEqual(reader.skipped(), 0, f.path.join('/'));
    }
    return { info, messages: out };
  } finally {
    pst.close(p);
  }
}

/* ------------------------------------------------------------------ */
/* Outlook data files                                                  */
/* ------------------------------------------------------------------ */

test('pst: the mail folders are listed without the file\'s wrapper folders', { skip: !haveSamples && 'sample files missing' }, () => {
  const p = pst.open(ENRON);
  const info = pst.listFolders(p);
  pst.close(p);
  assert.strictEqual(info.name, 'Personal folders');
  assert.deepStrictEqual(info.folders.map((f) => f.path.join('/')), ['MLOKAY (Non-Privileged)', 'MLOKAY (Non-Privileged)/TW-Commercial Group',
    'MLOKAY (Non-Privileged)/Systems', 'MLOKAY (Non-Privileged)/Sent Items', 'MLOKAY (Non-Privileged)/Personal']);
  assert.strictEqual(info.folders.reduce((n, f) => n + f.count, 0), 71);
  const o = pst.open(OST);
  const ost = pst.listFolders(o);
  pst.close(o);
  // "Root - Mailbox/IPM_SUBTREE" is gone; search folders, contacts, tasks are not mail folders.
  assert.deepStrictEqual(ost.folders.map((f) => f.path.join('/')), ['Deleted Items', 'Inbox', 'Sent Items']);
});

test('pst: messages become complete .eml sources (senders, recipients, attachments, state)', { skip: !haveSamples && 'sample files missing' }, async () => {
  const { messages } = await readAll(ENRON);
  assert.strictEqual(messages.length, 71);
  const parsed = await Promise.all(messages.map((m) => simpleParser(m.raw)));
  // Every message has a sender, a date and a subject line.
  assert.ok(parsed.every((m) => m.from?.value?.[0]?.address && m.date instanceof Date));
  const oba = parsed.find((m) => m.subject === "New OBA's");
  assert.strictEqual(oba.from.value[0].address.toLowerCase(), 'dennis.lee@enron.com');
  assert.deepStrictEqual(oba.to.value.map((a) => a.address.toLowerCase()), ['lorraine.lindberg@enron.com', 'kimberly.watson@enron.com']);
  assert.deepStrictEqual(oba.cc.value.map((a) => a.address.toLowerCase()), ['dennis.lee@enron.com']);
  assert.strictEqual(oba.attachments.length, 11);
  assert.strictEqual(oba.attachments[0].filename, 'OBA_27602_Citizens.doc');
  assert.strictEqual(oba.attachments[0].size, 53760);
  assert.strictEqual(oba.messageId, '<I2OY5JK033YULHIIZG14FWPGKODJHROVB@zlsvr22>');
  assert.match(oba.text, /\S/);
  // Read state comes along; Message-IDs are reported for skipping duplicates.
  const first = messages.find((m) => m.messageId === '<I2OY5JK033YULHIIZG14FWPGKODJHROVB@zlsvr22>');
  assert.deepStrictEqual({ seen: first.flags.seen, flagged: first.flags.flagged }, { seen: true, flagged: false });
  assert.ok(first.flags.date instanceof Date);
});

test('pst: HTML messages keep their inline pictures; Exchange-internal recipients get their SMTP address', { skip: !haveSamples && 'sample files missing' }, async () => {
  const { messages } = await readAll(OST);
  assert.strictEqual(messages.length, 13);
  const parsed = await Promise.all(messages.map((m) => simpleParser(m.raw, { keepCidLinks: true })));
  const welcome = parsed.find((m) => m.subject === 'Welcome to your new Outlook.com account');
  assert.ok(welcome.html.includes('cid:'), 'HTML refers to inline pictures');
  const inline = welcome.attachments.filter((a) => a.related);
  assert.ok(inline.length >= 10, `inline pictures: ${inline.length}`);
  for (const a of inline) assert.ok(welcome.html.includes(`cid:${a.cid}`), a.cid);
  // The recipient is stored with an X.500 name; the SMTP address is used.
  assert.strictEqual(welcome.to.value[0].address, 'pstextractortest@outlook.com');
  // A meeting request keeps its .ics file.
  const invite = parsed.find((m) => /^Invitation: meeting from Ed/.test(m.subject));
  assert.ok(invite.attachments.some((a) => a.filename === 'invite.ics' && /BEGIN:VCALENDAR/.test(a.content.toString())));
});

test('pst: helpers for addresses, RTF bodies, header blocks and folder lookup', () => {
  assert.deepStrictEqual(pst.person('Anna', '/o=First Organization/ou=x/cn=Recipients/cn=anna', 'anna@firma.example'), { name: 'Anna', address: 'anna@firma.example' });
  assert.deepStrictEqual(pst.person('Interner Kollege', '/o=First Organization/cn=Recipients/cn=k'), { name: 'Interner Kollege', address: 'unknown@unknown.invalid' });
  assert.strictEqual(pst.person('', ''), null);
  const rtf = '{\\rtf1\\ansi\\ansicpg1252{\\fonttbl{\\f0 Arial;}}{\\colortbl;\\red0\\green0\\blue0;}\\f0 Gr\\\'fc\\\'dfe aus K\\u246?ln\\par Zweite Zeile\\par}';
  assert.strictEqual(pst.rtfToText(rtf), 'Grüße aus Köln\nZweite Zeile');
  assert.strictEqual(pst.rtfToText('no rtf'), '');
  const fields = pst.headerFields('Received: from a\r\n by b\r\nReply-To: x@y.example\r\nList-Id: <list.example>\r\n');
  assert.deepStrictEqual(fields.map((f) => f.key), ['Received', 'Reply-To', 'List-Id']);
  assert.strictEqual(fields[0].value, 'from a\r\n by b');
  assert.ok(pst.NOT_MAIL.test('IPM.Appointment') && pst.NOT_MAIL.test('IPM.Contact') && pst.NOT_MAIL.test('IPM.Task'));
  assert.ok(!pst.NOT_MAIL.test('IPM.Note') && !pst.NOT_MAIL.test('IPM.Schedule.Meeting.Request') && !pst.NOT_MAIL.test('REPORT.IPM.Note.NDR'));
  // Depth-first folder lists (as every backend returns them).
  const folders = [
    { path: 'INBOX', name: 'INBOX', depth: 0 }, { path: 'Import', name: 'Import', depth: 0 },
    { path: 'Import/Inbox', name: 'Inbox', depth: 1 }, { path: 'Import/Inbox/Alt', name: 'Alt', depth: 2 },
    { path: 'Import/Sent', name: 'Sent', depth: 1 }, { path: 'Other', name: 'Inbox', depth: 0 }];
  assert.strictEqual(pst.childFolder(folders, '', 'Import'), 'Import');
  assert.strictEqual(pst.childFolder(folders, 'Import', 'Inbox'), 'Import/Inbox');
  assert.strictEqual(pst.childFolder(folders, 'Import/Inbox', 'Alt'), 'Import/Inbox/Alt');
  assert.strictEqual(pst.childFolder(folders, 'Import', 'Alt'), null);
  assert.strictEqual(pst.childFolder(folders, '', 'Inbox'), 'Other');
});

/* ------------------------------------------------------------------ */
/* Phishing hint                                                       */
/* ------------------------------------------------------------------ */

test('lookalike: domains that look like known ones are recognised with the reason', () => {
  const known = ['paypal.com', 'firma.de', 'sparkasse.de', 'gmail.com', 'gmx.de', 'example.co.uk', 'amazon.de'];
  const reason = (d) => lookalike.lookalike(d, known)?.reason || null;
  for (const d of ['paypa1.com', 'xn--pypal-4ve.com', 'paypai.com', 'arnazon.de', 'amaz0n.de', 'examp1e.co.uk', 'gmai1.com']) assert.strictEqual(reason(d), 'homoglyph', d);
  for (const d of ['frima.de', 'sparkase.de', 'gmial.com']) assert.strictEqual(reason(d), 'typo', d);
  for (const d of ['firma.com', 'example.com']) assert.strictEqual(reason(d), 'tld', d);
  for (const d of ['paypal.com.konto-check.net', 'firma-gmbh.de', 'sparkasse-online.de']) assert.strictEqual(reason(d), 'contains', d);
  // Known domains, their subdomains, unrelated domains, other free mail endings.
  for (const d of ['paypal.com', 'mail.firma.de', 'totally-other.org', 'gmx.net', 'gmx.at', 'web.de', 'googlemail.com']) assert.strictEqual(reason(d), null, d);
  // The hint names the decoded domain and the one it imitates.
  assert.deepStrictEqual(lookalike.lookalike('xn--pypal-4ve.com', known), { domain: 'pаypal.com', similar: 'paypal.com', reason: 'homoglyph' });
});

test('lookalike: only first contacts are warned', () => {
  const deps = { isContact: (a) => a === 'boss@firma.com', knownDomains: () => ['firma.de'] };
  assert.strictEqual(lookalike.firstContactHint({ address: 'boss@firma.com' }, deps), null);
  assert.strictEqual(lookalike.firstContactHint({ address: 'chef@firma.com' }, deps).reason, 'tld');
  assert.strictEqual(lookalike.firstContactHint({ address: 'not-an-address' }, deps), null);
  assert.strictEqual(lookalike.skeleton('rnicrosoft'), lookalike.skeleton('microsoft'));
  assert.strictEqual(lookalike.distance('firma', 'frima'), 1);
  assert.deepStrictEqual(lookalike.splitDomain('mail.firma.co.uk'), { name: 'firma', tld: 'co.uk', base: 'firma.co.uk', labels: ['mail', 'firma', 'co', 'uk'] });
});

/* ------------------------------------------------------------------ */
/* Offline folders and pane sizes                                      */
/* ------------------------------------------------------------------ */

test('offline folders: stored per account, normalised, switched one at a time', () => {
  const id = store.saveAccount({ name: 'T', email: 't@example.invalid', provider: 'imap', protocol: 'imap', offlineFolders: ['INBOX', 'INBOX', '', 5, 'Archiv'] });
  assert.deepStrictEqual(store.listAccounts().find((a) => a.id === id).offlineFolders, ['INBOX', 'Archiv']);
  assert.deepStrictEqual(store.setOfflineFolder(id, 'Projekte/2026', true), ['INBOX', 'Archiv', 'Projekte/2026']);
  assert.deepStrictEqual(store.setOfflineFolder(id, 'INBOX', false), ['Archiv', 'Projekte/2026']);
  assert.throws(() => store.setOfflineFolder('00000000-0000-4000-8000-000000000000', 'INBOX', true), /Unknown account/);
});

test('offline folders: the cache reports listed and stored messages of a folder', () => {
  cache.setDirectory(path.join(userData, 'cache'));
  const msg = (uid, size) => ({ uid, subject: `S${uid}`, from: { address: 'a@example.invalid' }, to: [], date: `2026-12-0${uid}T10:00:00.000Z`, size });
  cache.saveList('acc', 'INBOX', 0, { total: 3, messages: [msg(1, 10), msg(2, 20), msg(3, 30)] });
  assert.deepStrictEqual(cache.folderStats('acc', 'INBOX'), { count: 3, cached: 0, bytes: 0 });
  const raw = Buffer.from('From: a@example.invalid\r\nSubject: S1\r\n\r\nHallo\r\n');
  cache.saveRaw('acc', 'INBOX', 1, raw, { subject: 'S1', text: 'Hallo' });
  assert.deepStrictEqual(cache.folderStats('acc', 'INBOX'), { count: 3, cached: 1, bytes: raw.length });
  assert.deepStrictEqual(cache.folderStats('acc', 'Other'), { count: 0, cached: 0, bytes: 0 });
});

test('pane sizes: whole pixels within limits, unknown keys dropped', () => {
  let s = store.saveSettings({ paneSizes: { side: 300.4, list: 500, listHeight: 'x', other: 3 } });
  assert.deepStrictEqual(s.paneSizes, { side: 300, list: 500 });
  s = store.saveSettings({ paneSizes: { side: 20, list: 99999, listHeight: 400 } });
  assert.deepStrictEqual(s.paneSizes, { listHeight: 400 });
  s = store.saveSettings({ paneSizes: null });
  assert.deepStrictEqual(s.paneSizes, {});
  assert.strictEqual(store.getSettings().phishingHint, true);
});

/* ------------------------------------------------------------------ */
/* Translations                                                        */
/* ------------------------------------------------------------------ */

test('i18n: the new texts exist in every language with the same placeholders', () => {
  const keys = ['importPst', 'errNotPst', 'pstFound', 'pstDefaultFolder', 'pstContacts', 'pstHint', 'pstProgress', 'pstDone', 'pstDuplicates',
    'pstFailed', 'pstContactsDone', 'errCacheOff', 'offlineSyncing', 'offlineReady', 'offlineOn', 'offlineKeep', 'offlineKeepStop',
    'lookalikeHomoglyph', 'lookalikeTypo', 'lookalikeTld', 'lookalikeContains', 'lookalikeAdvice', 'lookalikeKnown', 'lookalikeAdded',
    'phishingHintSetting', 'dragToResize'];
  const holders = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
  for (const lang of Object.keys(i18n.STRINGS)) {
    for (const k of keys) {
      const v = i18n.STRINGS[lang][k];
      assert.ok(typeof v === 'string' && v.trim(), `${lang}.${k}`);
      assert.strictEqual(holders(v), holders(i18n.STRINGS.en[k]), `${lang}.${k}`);
    }
  }
  assert.strictEqual(i18n.ERROR_TEXTS.NOT_PST, 'errNotPst');
  assert.strictEqual(i18n.ERROR_TEXTS.CACHE_OFF, 'errCacheOff');
});
