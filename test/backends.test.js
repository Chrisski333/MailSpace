'use strict';
/**
 * Mail backends without real servers:
 *  - the local (POP3) store through the mail.js facade: folders, drafts,
 *    moving, trash, import and export;
 *  - the Microsoft Graph and Gmail API backends against a fake fetch() that
 *    checks the requests and answers like the real services.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-backend-'));
const accounts = {
  pop: { id: 'pop', email: 'me@example.invalid', name: 'Me', protocol: 'pop3', authType: 'password', secret: 'x' },
  ms: { id: 'ms', email: 'me@example.invalid', protocol: 'imap', api: 'graph', authType: 'oauth2', oauthProvider: 'microsoft' },
  gm: { id: 'gm', email: 'me@example.invalid', protocol: 'imap', api: 'gmail', authType: 'oauth2', oauthProvider: 'google' }
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => userData }, safeStorage: {}, shell: {} };
  if (request === './store' || request === '../store') return { getAccount: (id) => accounts[id], getSettings: () => ({ oauth: {} }), getRuleSeen: () => null, addRuleSeen: () => {}, mdnHandled: () => false, setMdnHandled: () => {} };
  if (request === './oauth' || request === '../oauth') return { getAccessToken: async () => 'TOKEN', invalidate: () => {} };
  return origLoad.call(this, request, parent, isMain);
};
const mail = require('../src/main/mail');
Module._load = origLoad;

const raw = (n) => `From: Friend <f@example.invalid>\r\nTo: me@example.invalid\r\nSubject: Hi ${n}\r\nMessage-ID: <n${n}@example.invalid>\r\nDate: Mon, 1 Jan 2024 10:0${n}:00 +0000\r\n\r\nBody ${n}\r\n`;

// Wait for background downloads, then close the cache database: Windows
// cannot delete files that are still open.
test.after(async () => {
  await Promise.all(Object.keys(accounts).map((id) => mail.prefetchDone(id)));
  // End the services (in-process here): they close their database connections.
  require('../src/main/workers/host').stopAll();
  require('../src/main/cache').close();
  fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('local store: folders, drafts, move, trash, import and export', async () => {
  const dir = path.join(userData, 'import');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'a.eml'), raw(1));
  fs.writeFileSync(path.join(dir, 'b.eml'), raw(2));
  assert.strictEqual(await mail.importFiles('pop', 'Trash', [dir]), 2);

  const folders = await mail.listFolders('pop');
  assert.deepStrictEqual(folders.map((f) => f.role), ['inbox', 'drafts', 'sent', 'junk', 'trash']);
  const created = await mail.createFolder('pop', '', 'Projects');
  await mail.createFolder('pop', created, 'Old');
  const renamed = await mail.renameFolder('pop', created, 'Work');
  assert.strictEqual(renamed, 'Work');
  assert.ok((await mail.listFolders('pop')).some((f) => f.path === 'Work/Old' && f.depth === 1));

  // Draft: saving again replaces the previous version.
  const d1 = await mail.saveDraft('pop', { to: 'x@example.invalid', subject: 'Draft', text: 'v1', html: '<p>v1</p>' });
  const d2 = await mail.saveDraft('pop', { to: 'x@example.invalid', subject: 'Draft', text: 'v2', html: '<p>v2</p>' }, d1);
  const drafts = await mail.listMessages('pop', 'Drafts');
  assert.strictEqual(drafts.total, 1);
  assert.strictEqual(drafts.messages[0].uid, d2.uid);
  const parsed = await mail.getMessage('pop', 'Drafts', d2.uid);
  assert.match(parsed.html, /v2/);

  // Move, then delete twice (trash, then permanently)
  const trash = await mail.listMessages('pop', 'Trash');
  const uid = trash.messages[0].uid;
  await mail.moveMessage('pop', 'Trash', uid, 'Work');
  assert.strictEqual((await mail.listMessages('pop', 'Work')).total, 1);
  assert.strictEqual(await mail.findByMessageId('pop', 'Work', trash.messages[0].messageId), uid);
  await mail.deleteMessage('pop', 'Work', uid);
  await mail.deleteMessage('pop', 'Trash', uid);
  assert.strictEqual((await mail.listMessages('pop', 'Trash')).total, 1);

  // Export → mbox with one message
  const out = path.join(userData, 'out.mbox');
  assert.strictEqual(await mail.exportFolder('pop', 'Trash', out), 1);
  assert.match(fs.readFileSync(out, 'utf8'), /^From f@example\.invalid /);

  // Deleting a folder moves its messages to the trash
  await mail.deleteFolder('pop', 'Work');
  assert.ok(!(await mail.listFolders('pop')).some((f) => f.path.startsWith('Work')));
});

/** Install a fake fetch; `routes` maps "METHOD path" (regex source) to a handler. */
function fakeFetch(t, routes) {
  const real = global.fetch;
  const calls = [];
  global.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const key = `${init.method || 'GET'} ${u.pathname}`;
    calls.push({ key, url: u, init });
    assert.strictEqual(init.headers.Authorization, 'Bearer TOKEN');
    for (const [pattern, handler] of Object.entries(routes)) {
      if (new RegExp(`^${pattern}$`).test(key)) {
        const res = handler(u, init);
        if (Buffer.isBuffer(res)) return new Response(res, { status: 200 });
        return new Response(res === null ? null : JSON.stringify(res), { status: res === null ? 204 : 200 });
      }
    }
    return new Response(JSON.stringify({ error: { message: `no route ${key}` } }), { status: 404 });
  };
  t.after(() => { global.fetch = real; });
  return calls;
}

test('Microsoft Graph backend', async (t) => {
  const calls = fakeFetch(t, {
    'GET /v1.0/me/mailFolders/inbox': () => ({ id: 'IN' }),
    'GET /v1.0/me/mailFolders/drafts': () => ({ id: 'DR' }),
    'GET /v1.0/me/mailFolders/sentitems': () => ({ id: 'SE' }),
    'GET /v1.0/me/mailFolders/deleteditems': () => ({ id: 'TR' }),
    'GET /v1.0/me/mailFolders/(junkemail|archive)': () => ({ id: 'X' + Math.random() }),
    'GET /v1.0/me/mailFolders': () => ({ value: [
      { id: 'IN', displayName: 'Inbox', unreadItemCount: 2, childFolderCount: 0 },
      { id: 'DR', displayName: 'Drafts', unreadItemCount: 0, childFolderCount: 0 },
      { id: 'P', displayName: 'Projects', unreadItemCount: 0, childFolderCount: 1 }] }),
    'GET /v1.0/me/mailFolders/P/childFolders': () => ({ value: [{ id: 'P1', displayName: 'Sub', childFolderCount: 0 }] }),
    'GET /v1.0/me/mailFolders/IN': () => ({ totalItemCount: 1 }),
    'GET /v1.0/me/mailFolders/IN/messages': () => ({ value: [{ id: 'M1', subject: 'Hi', from: { emailAddress: { name: 'F', address: 'f@example.invalid' } },
      receivedDateTime: '2024-01-01T10:00:00Z', isRead: false, flag: { flagStatus: 'flagged' }, internetMessageId: '<n1@example.invalid>', conversationId: 'C1' }] }),
    'GET /v1.0/me/messages/M1/\\$value': () => Buffer.from(raw(1)),
    'PATCH /v1.0/me/messages/M1': () => ({}),
    'POST /v1.0/me/messages/M1/move': () => ({ id: 'M1b' }),
    'POST /v1.0/me/sendMail': () => null,
    'POST /v1.0/me/messages': () => ({ id: 'D1' }),
    'DELETE /v1.0/me/messages/D0': () => null
  });
  const folders = await mail.listFolders('ms');
  assert.deepStrictEqual(folders.map((f) => [f.path, f.role, f.depth]), [['IN', 'inbox', 0], ['DR', 'drafts', 0], ['P', 'folder', 0], ['P1', 'folder', 1]]);
  const list = await mail.listMessages('ms', 'IN', 0);
  assert.deepStrictEqual(list.messages[0], {
    uid: 'M1', subject: 'Hi', from: { name: 'F', address: 'f@example.invalid' }, to: [], date: '2024-01-01T10:00:00Z',
    seen: false, flagged: true, answered: false, size: 0, hasAttachments: false, priority: '', messageId: '<n1@example.invalid>', inReplyTo: '', threadId: 'C1', tags: []
  });
  const m = await mail.getMessage('ms', 'IN', 'M1');
  assert.strictEqual(m.subject, 'Hi 1');
  // Marking as read runs in the background (in the account's process).
  for (let i = 0; i < 100 && !calls.some((c) => c.key === 'PATCH /v1.0/me/messages/M1'); i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepStrictEqual(JSON.parse(calls.find((c) => c.key === 'PATCH /v1.0/me/messages/M1').init.body), { isRead: true });
  assert.strictEqual(await mail.moveMessage('ms', 'IN', 'M1', 'P'), 'M1b');

  await mail.sendMail('ms', { to: 'x@example.invalid', subject: 'S', text: 'T' });
  const send = calls.find((c) => c.key === 'POST /v1.0/me/sendMail');
  assert.strictEqual(send.init.headers['Content-Type'], 'text/plain');
  assert.match(Buffer.from(send.init.body, 'base64').toString(), /Subject: S/);

  const draft = await mail.saveDraft('ms', { to: 'x@example.invalid', subject: 'D', text: 'd' }, { folder: 'DR', uid: 'D0' });
  assert.deepStrictEqual(draft, { folder: 'DR', uid: 'D1' });
  assert.ok(calls.some((c) => c.key === 'DELETE /v1.0/me/messages/D0'), 'previous draft removed');
});

test('Gmail API backend', async (t) => {
  const calls = fakeFetch(t, {
    'GET /gmail/v1/users/me/labels': () => ({ labels: [{ id: 'INBOX', type: 'system' }, { id: 'IMPORTANT', type: 'system' }, { id: 'Label_1', name: 'Work/Clients', type: 'user' }, { id: 'DRAFT', type: 'system' }] }),
    'GET /gmail/v1/users/me/labels/INBOX': () => ({ id: 'INBOX', name: 'INBOX', messagesUnread: 3, messagesTotal: 1 }),
    'GET /gmail/v1/users/me/labels/DRAFT': () => ({ id: 'DRAFT', name: 'DRAFT', messagesUnread: 0 }),
    'GET /gmail/v1/users/me/labels/Label_1': () => ({ id: 'Label_1', name: 'Work/Clients', messagesUnread: 1 }),
    'GET /gmail/v1/users/me/messages': (u) => (u.searchParams.get('q')?.startsWith('rfc822msgid:') ? { messages: [{ id: 'G1' }] } : { messages: [{ id: 'G1' }], resultSizeEstimate: 1 }),
    'GET /gmail/v1/users/me/messages/G1': (u) => (u.searchParams.get('format') === 'raw'
      ? { raw: Buffer.from(raw(1)).toString('base64url') }
      : { id: 'G1', threadId: 'T1', labelIds: ['INBOX', 'UNREAD'], internalDate: '1704103200000', sizeEstimate: 99,
        payload: { headers: [{ name: 'Subject', value: '=?UTF-8?Q?Gr=C3=BC=C3=9Fe?=' }, { name: 'From', value: '"Friend" <f@example.invalid>' }, { name: 'Message-ID', value: '<n1@example.invalid>' }] } }),
    'POST /gmail/v1/users/me/messages/G1/modify': () => ({}),
    'POST /gmail/v1/users/me/messages/G1/trash': () => ({}),
    'POST /gmail/v1/users/me/messages/send': () => ({ id: 'S1' }),
    'POST /gmail/v1/users/me/drafts': () => ({ id: 'r1', message: { id: 'GD' } }),
    'POST /gmail/v1/users/me/labels': () => ({ id: 'Label_2' })
  });
  const folders = await mail.listFolders('gm');
  assert.deepStrictEqual(folders.map((f) => [f.path, f.role, f.unseen, f.depth]), [['INBOX', 'inbox', 3, 0], ['DRAFT', 'drafts', 0, 0], ['Label_1', 'folder', 1, 1]]);
  const list = await mail.listMessages('gm', 'INBOX', 0);
  const s = list.messages[0];
  assert.strictEqual(s.subject, 'Grüße');
  assert.deepStrictEqual(s.from, { name: 'Friend', address: 'f@example.invalid' });
  assert.strictEqual(s.seen, false);
  assert.strictEqual(s.threadId, 'T1');
  await mail.setFlags('gm', 'INBOX', 'G1', { seen: true, flagged: true });
  assert.deepStrictEqual(JSON.parse(calls.find((c) => c.key.endsWith('/modify')).init.body), { addLabelIds: ['STARRED'], removeLabelIds: ['UNREAD'] });
  await mail.moveMessage('gm', 'INBOX', 'G1', 'Label_1');
  assert.deepStrictEqual(JSON.parse(calls.filter((c) => c.key.endsWith('/modify'))[1].init.body), { addLabelIds: ['Label_1'], removeLabelIds: ['INBOX'] });
  await mail.deleteMessage('gm', 'INBOX', 'G1');
  assert.ok(calls.some((c) => c.key.endsWith('/G1/trash')), 'delete moves to the Gmail trash');
  await mail.sendMail('gm', { to: 'x@example.invalid', subject: 'S', text: 'T' });
  const sent = JSON.parse(calls.find((c) => c.key.endsWith('/messages/send')).init.body);
  assert.match(Buffer.from(sent.raw, 'base64url').toString(), /Subject: S/);
  assert.deepStrictEqual(await mail.saveDraft('gm', { to: 'x@example.invalid', subject: 'D' }), { folder: 'DRAFT', uid: 'GD' });
  assert.strictEqual(await mail.findByMessageId('gm', 'INBOX', '<n1@example.invalid>'), 'G1');
});

/* ------------------------------------------------------------------ */
/* Tags (3.0.1): Outlook categories, Gmail labels, POP3 index          */
/* ------------------------------------------------------------------ */

test('tags: Outlook categories through Microsoft Graph', async (t) => {
  const calls = fakeFetch(t, {
    'GET /v1.0/me/messages/M1': () => ({ categories: ['Red category', 'Work'] }),
    'PATCH /v1.0/me/messages/M1': () => ({})
  });
  const tags = await mail.setTags('ms', 'IN', 'M1', [{ name: 'Important', keyword: '$label1' }], [{ name: 'work', keyword: '$label2' }]);
  // Categories nobody asked to remove stay; the name is compared without case.
  assert.deepStrictEqual(tags, ['Red category', 'Important']);
  const patch = calls.find((c) => c.key === 'PATCH /v1.0/me/messages/M1');
  assert.deepStrictEqual(JSON.parse(patch.init.body), { categories: ['Red category', 'Important'] });
  assert.strictEqual(calls[0].url.searchParams.get('$select'), 'categories');
});

test('tags: Gmail labels, created when missing', async (t) => {
  let created = false;
  const calls = fakeFetch(t, {
    'GET /gmail/v1/users/me/labels': () => ({ labels: [{ id: 'INBOX', type: 'system' }, { id: 'Label_1', name: 'Work', type: 'user' },
      ...(created ? [{ id: 'Label_9', name: 'Important', type: 'user' }] : [])] }),
    'POST /gmail/v1/users/me/labels': () => { created = true; return { id: 'Label_9' }; },
    'POST /gmail/v1/users/me/messages/G1/modify': () => ({}),
    'GET /gmail/v1/users/me/messages/G1': () => ({ id: 'G1', labelIds: ['INBOX', 'Label_9'] })
  });
  const tags = await mail.setTags('gm', 'INBOX', 'G1', [{ name: 'Important', keyword: '$label1' }], [{ name: 'Work', keyword: '$label2' }]);
  assert.deepStrictEqual(tags, ['Important']);
  assert.deepStrictEqual(JSON.parse(calls.find((c) => c.key === 'POST /gmail/v1/users/me/labels').init.body),
    { name: 'Important', labelListVisibility: 'labelShow', messageListVisibility: 'show' });
  assert.deepStrictEqual(JSON.parse(calls.find((c) => c.key.endsWith('/modify')).init.body), { addLabelIds: ['Label_9'], removeLabelIds: ['Label_1'] });
});

test('tags: POP3 messages keep them in the local index', async () => {
  const { messages } = await mail.listMessages('pop', 'Trash', 0);
  const uid = messages[0].uid;
  assert.deepStrictEqual(await mail.setTags('pop', 'Trash', uid, [{ name: 'Work', keyword: '$label2' }, { name: 'Bad', keyword: 'a b(c' }], []), ['$label2', 'a_b_c']);
  assert.deepStrictEqual(await mail.setTags('pop', 'Trash', uid, [], [{ name: 'Bad', keyword: 'a_b_c' }]), ['$label2']);
  const again = await mail.listMessages('pop', 'Trash', 0);
  assert.deepStrictEqual(again.messages.find((m) => m.uid === uid).tags, ['$label2']);
});
