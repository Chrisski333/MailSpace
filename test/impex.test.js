'use strict';
/**
 * Import/export helpers: mbox, Apple Mail .emlx, Thunderbird prefs.js.
 * All data is fictitious (example.invalid).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const impex = require('../src/main/impex');

const msg = (n, body) => Buffer.from(`From: Sender ${n} <s${n}@example.invalid>\r\nSubject: Test ${n}\r\nMessage-ID: <m${n}@example.invalid>\r\n\r\n${body}\r\n`);

test('mbox export and import give back the same messages', () => {
  const tricky = 'Line one\r\nFrom the start of a line\r\n>From quoted\r\nend';
  const file = Buffer.concat([msg(1, 'Hello'), msg(2, tricky)].map((m) => impex.toMboxEntry(m, { from: 's@example.invalid', date: '2025-01-02T03:04:05Z' })));
  assert.match(file.toString(), /^From s@example\.invalid Thu Jan  2 03:04:05 2025\n/);
  const back = impex.parseMbox(file);
  assert.strictEqual(back.length, 2);
  assert.match(back[0].toString(), /Subject: Test 1/);
  // Quoting is reversed exactly (mboxrd).
  assert.match(back[1].toString(), /\nFrom the start of a line\n>From quoted\nend\n$/);
});

test('emlx: message is taken by its byte length, the plist is ignored', () => {
  const m = msg(3, 'Apple');
  const emlx = Buffer.concat([Buffer.from(`${m.length}\n`), m, Buffer.from('<?xml version="1.0"?><plist></plist>')]);
  assert.deepStrictEqual(impex.parseEmlx(emlx), m);
});

test('readImport handles Apple Mail export folders and .eml files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-impex-'));
  const box = path.join(dir, 'Inbox.mbox');
  fs.mkdirSync(box);
  fs.writeFileSync(path.join(box, 'mbox'), Buffer.concat([impex.toMboxEntry(msg(1, 'a')), impex.toMboxEntry(msg(2, 'b'))]));
  fs.writeFileSync(path.join(dir, 'single.eml'), msg(3, 'c'));
  assert.strictEqual(impex.readImport(box).length, 2);
  assert.strictEqual(impex.readImport(path.join(dir, 'single.eml')).length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Thunderbird prefs.js becomes account drafts without passwords', () => {
  const prefs = [
    'user_pref("mail.accountmanager.accounts", "account1,account2,account3");',
    'user_pref("mail.account.account1.server", "server1");',
    'user_pref("mail.account.account1.identities", "id1");',
    'user_pref("mail.server.server1.type", "imap");',
    'user_pref("mail.server.server1.hostname", "imap.example.invalid");',
    'user_pref("mail.server.server1.port", 993);',
    'user_pref("mail.server.server1.socketType", 3);',
    'user_pref("mail.server.server1.userName", "jane@example.invalid");',
    'user_pref("mail.server.server1.name", "Work \\"Mail\\"");',
    'user_pref("mail.identity.id1.useremail", "jane@example.invalid");',
    'user_pref("mail.identity.id1.fullName", "Jane Example");',
    'user_pref("mail.identity.id1.smtpServer", "smtp1");',
    'user_pref("mail.smtpserver.smtp1.hostname", "smtp.example.invalid");',
    'user_pref("mail.smtpserver.smtp1.port", 587);',
    'user_pref("mail.smtpserver.smtp1.try_ssl", 2);',
    'user_pref("mail.account.account2.server", "server2");',
    'user_pref("mail.server.server2.type", "none");', // "Local Folders"
    'user_pref("mail.account.account3.server", "server3");',
    'user_pref("mail.account.account3.identities", "id3");',
    'user_pref("mail.server.server3.type", "pop3");',
    'user_pref("mail.server.server3.hostname", "pop.example.invalid");',
    'user_pref("mail.identity.id3.useremail", "pop@example.invalid");',
    'user_pref("mail.smtpservers", "smtp1");'
  ].join('\n');
  const accounts = impex.thunderbirdAccounts(prefs);
  assert.strictEqual(accounts.length, 2);
  const [a, b] = accounts;
  assert.strictEqual(a.label, 'Work "Mail"');
  assert.strictEqual(a.name, 'Jane Example');
  assert.deepStrictEqual(a.incoming, { host: 'imap.example.invalid', port: 993, secure: true });
  assert.deepStrictEqual(a.smtp, { host: 'smtp.example.invalid', port: 587, secure: false });
  assert.strictEqual(b.protocol, 'pop3');
  assert.strictEqual(b.incoming.port, 110);
  assert.ok(!('secret' in a) && !('password' in a));
});
