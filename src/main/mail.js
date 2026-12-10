'use strict';
/**
 * Mail service: a single facade over IMAP, POP3 and SMTP so that the user
 * interface does not need to know which protocol an account uses.
 *
 *  - IMAP accounts (Gmail, Outlook, Exchange, iCloud, generic IMAP) are
 *    accessed live through ImapFlow; folders live on the server.
 *  - POP3 accounts download messages into a local store inside the user data
 *    directory, with local folders (Inbox, Sent, Trash).
 *  - Sending always uses SMTP through Nodemailer.
 */
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');
const { ImapFlow } = require('imapflow');
const nodemailer = require('nodemailer');
const MailComposer = require('nodemailer/lib/mail-composer');
const { simpleParser } = require('mailparser');
const store = require('./store');
const oauth = require('./oauth');
const { Pop3Client } = require('./pop3');

const PAGE_SIZE = 50;

/* ------------------------------------------------------------------ */
/* Authentication helpers                                              */
/* ------------------------------------------------------------------ */

/** Build ImapFlow/Nodemailer compatible auth options for an account. */
async function authFor(account) {
  if (account.authType === 'oauth2') {
    // For OAuth2 the user name must be the address the token was issued for.
    return { user: account.username || account.email, accessToken: await oauth.getAccessToken(account) };
  }
  return { user: account.username || account.email, pass: account.secret };
}

/**
 * Turn low-level IMAP/SMTP/OAuth errors into messages a user can act on.
 * The server's own response text is kept, because it usually names the
 * exact cause (e.g. "AUTHENTICATE failed", "IMAP is disabled").
 */
function explain(err, account) {
  const server = err.responseText || err.response || '';
  if (err.explained || err.code === 'NO_CLIENT_ID' || err.code === 'REAUTH') return err;
  const make = (message, code) => Object.assign(new Error(message), { code, explained: true });

  // Outlook.com: the sign-in was accepted, but the mailbox refuses the IMAP
  // session. Known causes: IMAP is switched off in the Outlook.com settings,
  // Microsoft wants the new sign-in confirmed on account.live.com/activity,
  // or the XOAUTH2 user name differs from the account chosen in the browser.
  if (/authenticated but not connected/i.test(server + err.message)) {
    return make(`Outlook.com accepted the sign-in for ${account.email} but refused the mailbox connection.`, 'NOT_CONNECTED');
  }
  const authFailed = err.authenticationFailed || err.code === 'EAUTH' || /AUTHENTICATE failed|LOGIN failed|535/i.test(server + err.message);
  // Outlook.com with a password / app password: Microsoft rejects these for
  // IMAP/SMTP since basic authentication was switched off (16 Sept 2024).
  if (authFailed && account.provider === 'outlook' && account.authType !== 'oauth2') {
    return make(`Outlook.com rejected the password for ${account.email}` + (server ? ` (${String(server).trim()})` : '') + '.', 'OUTLOOK_PASSWORD');
  }
  if (authFailed) {
    const e = new Error(`Authentication failed for ${account.email}` + (server ? ` (${String(server).trim()})` : '') +
      (account.authType === 'oauth2' ? ' – please sign in again.' : ' – please check user name and password.'));
    e.code = account.authType === 'oauth2' ? 'REAUTH' : 'AUTH';
    e.explained = true;
    return e;
  }
  if (err.code === 'ENOTFOUND') return new Error(`Server not found: ${err.hostname || ''}`);
  if (err.code === 'ECONNREFUSED' || err.code === 'ETIMEDOUT' || err.code === 'ESOCKET') {
    return new Error(`Cannot connect to the server (${err.code}). Please check host, port and encryption.`);
  }
  return err;
}

/* ------------------------------------------------------------------ */
/* IMAP                                                                */
/* ------------------------------------------------------------------ */

/** Open IMAP connections, keyed by account id. */
const imapPool = new Map();

/** Return a connected ImapFlow client for an account (re-using it). */
async function imap(accountId) {
  const existing = imapPool.get(accountId);
  if (existing && existing.usable) return existing;
  const account = store.getAccount(accountId);
  const client = new ImapFlow({
    host: account.incoming.host,
    port: Number(account.incoming.port),
    secure: !!account.incoming.secure,
    auth: await authFor(account),
    logger: false,               // never log message content or credentials
    emitLogs: false
  });
  client.on('error', () => imapPool.delete(accountId));
  client.on('close', () => imapPool.delete(accountId));
  try {
    await client.connect();
  } catch (err) {
    // An expired or revoked access token: drop it so the next attempt
    // fetches a fresh one with the refresh token.
    if (account.authType === 'oauth2') oauth.invalidate(accountId);
    throw explain(err, account);
  }
  imapPool.set(accountId, client);
  return client;
}

/** Map special-use flags to a stable role name the UI can use for icons. */
function roleOf(box) {
  const map = { '\\Inbox': 'inbox', '\\Sent': 'sent', '\\Drafts': 'drafts', '\\Trash': 'trash',
    '\\Junk': 'junk', '\\Archive': 'archive', '\\Flagged': 'flagged', '\\All': 'all' };
  if (box.path.toUpperCase() === 'INBOX') return 'inbox';
  return map[box.specialUse] || 'folder';
}

/** Convert an ImapFlow message envelope into the UI list format. */
function summaryFromImap(msg) {
  const env = msg.envelope || {};
  return {
    uid: msg.uid,
    subject: env.subject || '',
    from: env.from?.[0] || {},
    to: env.to || [],
    date: (env.date || msg.internalDate || new Date()).toISOString(),
    seen: msg.flags?.has('\\Seen') || false,
    flagged: msg.flags?.has('\\Flagged') || false,
    answered: msg.flags?.has('\\Answered') || false,
    size: msg.size || 0
  };
}

/* ------------------------------------------------------------------ */
/* POP3 local store                                                    */
/* ------------------------------------------------------------------ */

const LOCAL_FOLDERS = [
  { path: 'INBOX', name: 'Inbox', role: 'inbox' },
  { path: 'Sent', name: 'Sent', role: 'sent' },
  { path: 'Trash', name: 'Trash', role: 'trash' }
];

/** Directory holding the downloaded messages of a POP3 account. */
function localDir(accountId) {
  const dir = path.join(app.getPath('userData'), 'cache', accountId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readIndex(accountId) {
  try { return JSON.parse(fs.readFileSync(path.join(localDir(accountId), 'index.json'), 'utf8')); }
  catch { return { nextUid: 1, messages: [] }; }
}

function writeIndex(accountId, index) {
  fs.writeFileSync(path.join(localDir(accountId), 'index.json'), JSON.stringify(index), { mode: 0o600 });
}

/** Store a raw RFC 822 message in the local store and index it. */
async function storeLocal(accountId, folder, raw, extra = {}) {
  const index = readIndex(accountId);
  const parsed = await simpleParser(raw);
  const uid = index.nextUid++;
  fs.writeFileSync(path.join(localDir(accountId), `${uid}.eml`), raw, { mode: 0o600 });
  index.messages.push({
    uid, folder,
    subject: parsed.subject || '',
    from: parsed.from?.value?.[0] || {},
    to: parsed.to?.value || [],
    date: (parsed.date || new Date()).toISOString(),
    seen: folder !== 'INBOX', flagged: false, answered: false,
    size: raw.length,
    ...extra
  });
  writeIndex(accountId, index);
}

/** Download new messages from a POP3 server (keeps them on the server). */
async function pop3Sync(account) {
  const client = new Pop3Client(account.incoming);
  await client.connect();
  try {
    const auth = await authFor(account);
    await client.login(auth.user, auth.pass);
    const index = readIndex(account.id);
    const known = new Set(index.messages.map((m) => m.popUid).filter(Boolean));
    for (const { num, uid } of await client.uidl()) {
      if (known.has(uid)) continue;
      await storeLocal(account.id, 'INBOX', await client.retr(num), { popUid: uid });
      if (account.deleteFromServer) await client.dele(num);
    }
  } finally {
    await client.quit();
  }
}

/* ------------------------------------------------------------------ */
/* Public API (called via IPC)                                         */
/* ------------------------------------------------------------------ */

/** List the folders of an account. */
async function listFolders(accountId) {
  const account = store.getAccount(accountId);
  if (account.protocol === 'pop3') {
    // Local folders, with unread counts computed from the local index.
    const msgs = readIndex(accountId).messages;
    return LOCAL_FOLDERS.map((f) => ({ ...f, unseen: msgs.filter((m) => m.folder === f.path && !m.seen).length }));
  }
  const client = await imap(accountId);
  const boxes = await client.list({ statusQuery: { unseen: true } });
  return boxes
    .filter((b) => !b.flags?.has('\\Noselect'))
    .map((b) => ({ path: b.path, name: b.name, role: roleOf(b), unseen: b.status?.unseen || 0, delimiter: b.delimiter }));
}

/**
 * List the messages of a folder, newest first.
 * @param {string} accountId
 * @param {string} folder folder path
 * @param {number} page 0-based page number
 * @param {string} [query] optional search text (subject/from/body)
 */
async function listMessages(accountId, folder, page = 0, query = '') {
  const account = store.getAccount(accountId);
  if (account.protocol === 'pop3') {
    if (folder === 'INBOX' && page === 0 && !query) await pop3Sync(account);
    const q = query.toLowerCase();
    const all = readIndex(accountId).messages
      .filter((m) => m.folder === folder)
      .filter((m) => !q || `${m.subject} ${m.from.name} ${m.from.address}`.toLowerCase().includes(q))
      .sort((a, b) => b.date.localeCompare(a.date));
    return { total: all.length, messages: all.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE) };
  }

  const client = await imap(accountId);
  const lock = await client.getMailboxLock(folder);
  try {
    let uids;
    if (query) uids = await client.search({ or: [{ subject: query }, { from: query }, { body: query }] }, { uid: true });
    else uids = await client.search({ all: true }, { uid: true });
    uids = (uids || []).sort((a, b) => b - a);
    const slice = uids.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    const messages = [];
    if (slice.length) {
      for await (const msg of client.fetch(slice, { envelope: true, flags: true, size: true, internalDate: true }, { uid: true })) {
        messages.push(summaryFromImap(msg));
      }
    }
    messages.sort((a, b) => b.uid - a.uid);
    return { total: uids.length, messages };
  } finally {
    lock.release();
  }
}

/** Get the raw source of a message. */
async function rawMessage(accountId, folder, uid) {
  const account = store.getAccount(accountId);
  if (account.protocol === 'pop3') return fs.readFileSync(path.join(localDir(accountId), `${uid}.eml`));
  const client = await imap(accountId);
  const lock = await client.getMailboxLock(folder);
  try {
    const { content } = await client.download(String(uid), undefined, { uid: true });
    const chunks = [];
    for await (const c of content) chunks.push(c);
    return Buffer.concat(chunks);
  } finally {
    lock.release();
  }
}

/**
 * Fetch and parse a full message. Attachments are returned as metadata; the
 * content is fetched separately when the user saves one.
 */
async function getMessage(accountId, folder, uid) {
  const parsed = await simpleParser(await rawMessage(accountId, folder, uid));
  await setFlags(accountId, folder, uid, { seen: true }).catch(() => {});
  return {
    uid,
    subject: parsed.subject || '',
    from: parsed.from?.value || [],
    to: parsed.to?.value || [],
    cc: parsed.cc?.value || [],
    replyTo: parsed.replyTo?.value || [],
    date: (parsed.date || new Date()).toISOString(),
    messageId: parsed.messageId || '',
    references: [].concat(parsed.references || []),
    html: parsed.html || '',
    text: parsed.text || '',
    attachments: (parsed.attachments || []).map((a, i) => ({
      index: i, filename: a.filename || `attachment-${i + 1}`, contentType: a.contentType, size: a.size
    }))
  };
}

/** Return the content of one attachment. */
async function getAttachment(accountId, folder, uid, index) {
  const parsed = await simpleParser(await rawMessage(accountId, folder, uid));
  const a = parsed.attachments[index];
  return { filename: a.filename || `attachment-${index + 1}`, content: a.content };
}

/** Set or clear flags (seen, flagged). */
async function setFlags(accountId, folder, uid, flags) {
  const account = store.getAccount(accountId);
  if (account.protocol === 'pop3') {
    const index = readIndex(accountId);
    const m = index.messages.find((x) => x.uid === uid);
    if (m) Object.assign(m, flags);
    writeIndex(accountId, index);
    return;
  }
  const client = await imap(accountId);
  const lock = await client.getMailboxLock(folder);
  try {
    const map = { seen: '\\Seen', flagged: '\\Flagged', answered: '\\Answered' };
    for (const [k, v] of Object.entries(flags)) {
      if (!map[k]) continue;
      if (v) await client.messageFlagsAdd(String(uid), [map[k]], { uid: true });
      else await client.messageFlagsRemove(String(uid), [map[k]], { uid: true });
    }
  } finally {
    lock.release();
  }
}

/** Move a message to another folder. */
async function moveMessage(accountId, folder, uid, target) {
  const account = store.getAccount(accountId);
  if (account.protocol === 'pop3') {
    const index = readIndex(accountId);
    const m = index.messages.find((x) => x.uid === uid);
    if (m) m.folder = target;
    writeIndex(accountId, index);
    return;
  }
  const client = await imap(accountId);
  const lock = await client.getMailboxLock(folder);
  try { await client.messageMove(String(uid), target, { uid: true }); }
  finally { lock.release(); }
}

/**
 * Delete a message: move it to the trash, or expunge it when it already is
 * in the trash (same behaviour as Apple Mail and Thunderbird).
 */
async function deleteMessage(accountId, folder, uid) {
  const account = store.getAccount(accountId);
  const folders = await listFolders(accountId);
  const trash = folders.find((f) => f.role === 'trash');
  if (trash && trash.path !== folder) return moveMessage(accountId, folder, uid, trash.path);
  if (account.protocol === 'pop3') {
    const index = readIndex(accountId);
    index.messages = index.messages.filter((m) => m.uid !== uid);
    writeIndex(accountId, index);
    fs.rmSync(path.join(localDir(accountId), `${uid}.eml`), { force: true });
    return;
  }
  const client = await imap(accountId);
  const lock = await client.getMailboxLock(folder);
  try { await client.messageDelete(String(uid), { uid: true }); }
  finally { lock.release(); }
}

/**
 * Send a message through SMTP and store a copy in the "Sent" folder.
 * @param {string} accountId
 * @param {{to:string, cc?:string, bcc?:string, subject:string, text:string,
 *          html?:string, inReplyTo?:string, references?:string[],
 *          attachments?:Array<{path:string}>}} mail
 */
async function sendMail(accountId, mail) {
  const account = store.getAccount(accountId);
  const auth = await authFor(account);
  const transport = nodemailer.createTransport({
    host: account.smtp.host,
    port: Number(account.smtp.port),
    secure: !!account.smtp.secure,
    requireTLS: !account.smtp.secure, // force STARTTLS on port 587
    auth: auth.accessToken ? { type: 'OAuth2', user: auth.user, accessToken: auth.accessToken } : auth
  });
  const message = {
    from: { name: account.name || '', address: account.email },
    to: mail.to, cc: mail.cc || undefined, bcc: mail.bcc || undefined,
    subject: mail.subject, text: mail.text, html: mail.html || undefined,
    inReplyTo: mail.inReplyTo || undefined,
    references: mail.references?.length ? mail.references : undefined,
    attachments: (mail.attachments || []).map((a) => ({ path: a.path }))
  };
  try {
    await transport.sendMail(message);
  } catch (err) {
    if (account.authType === 'oauth2') oauth.invalidate(accountId);
    throw explain(err, account);
  }

  // Build the raw message once more for the "Sent" copy (without Bcc header
  // being visible to recipients, but kept for the sender's own copy).
  const raw = await new MailComposer({ ...message, keepBcc: true }).compile().build();
  if (account.protocol === 'pop3') {
    await storeLocal(accountId, 'Sent', raw);
  } else if (account.provider !== 'gmail' && !/office365|outlook/.test(account.smtp.host)) {
    // Gmail and Microsoft store sent mail automatically; others need APPEND.
    const sent = (await listFolders(accountId)).find((f) => f.role === 'sent');
    if (sent) await (await imap(accountId)).append(sent.path, raw, ['\\Seen']);
  }
}

/** Verify that incoming and outgoing servers accept the credentials. */
async function testAccount(accountId) {
  const account = store.getAccount(accountId);
  if (account.protocol === 'pop3') {
    const c = new Pop3Client(account.incoming);
    try {
      await c.connect();
      const auth = await authFor(account);
      await c.login(auth.user, auth.pass);
    } catch (err) {
      throw explain(err, account);
    } finally {
      await c.quit();
    }
  } else {
    await disconnect(accountId);
    // Open the inbox as well: Outlook.com accepts the login and only fails
    // on the first mailbox access ("User is authenticated but not connected").
    await (await imap(accountId)).status('INBOX', { messages: true });
  }
  const auth = await authFor(account);
  const transport = nodemailer.createTransport({
    host: account.smtp.host, port: Number(account.smtp.port), secure: !!account.smtp.secure,
    requireTLS: !account.smtp.secure,
    auth: auth.accessToken ? { type: 'OAuth2', user: auth.user, accessToken: auth.accessToken } : auth
  });
  try {
    await transport.verify();
  } catch (err) {
    throw explain(err, account);
  }
  return true;
}

/** Close the IMAP connection of an account (e.g. after editing it). */
async function disconnect(accountId) {
  const c = imapPool.get(accountId);
  imapPool.delete(accountId);
  if (c) await c.logout().catch(() => {});
}

/** Remove local cache of an account. */
function purgeLocal(accountId) {
  fs.rmSync(path.join(app.getPath('userData'), 'cache', accountId), { recursive: true, force: true });
}

/**
 * Wrap a public function that takes the account id as first argument:
 *  - "User is authenticated but not connected" from Outlook.com is often
 *    temporary, so the connection is rebuilt and the call retried once
 *    after a short pause;
 *  - all other errors are converted into helpful messages (explain()).
 */
function robust(fn) {
  return async (accountId, ...args) => {
    try {
      return await fn(accountId, ...args);
    } catch (err) {
      let account;
      try { account = store.getAccount(accountId); } catch { throw err; }
      const e = explain(err, account);
      if (e.code !== 'NOT_CONNECTED') throw e;
      await disconnect(accountId);
      if (account.authType === 'oauth2') oauth.invalidate(accountId);
      await new Promise((r) => setTimeout(r, 2000));
      try {
        return await fn(accountId, ...args);
      } catch (err2) {
        throw explain(err2, account);
      }
    }
  };
}

module.exports = {
  listFolders: robust(listFolders),
  listMessages: robust(listMessages),
  getMessage: robust(getMessage),
  getAttachment: robust(getAttachment),
  setFlags: robust(setFlags),
  moveMessage: robust(moveMessage),
  deleteMessage: robust(deleteMessage),
  sendMail: robust(sendMail),
  testAccount: robust(testAccount),
  disconnect, purgeLocal, explain, PAGE_SIZE
};
