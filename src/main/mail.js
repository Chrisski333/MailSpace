'use strict';
/**
 * Mail service: one facade over all mail backends, so that the user
 * interface does not need to know how an account is connected.
 *
 *  - imap  : live access through ImapFlow, sending through SMTP
 *  - pop3  : download into a local store, sending through SMTP
 *  - graph : Microsoft Graph API (Outlook.com / Microsoft 365)
 *  - gmail : Gmail API
 *
 * See backends/imap.js for the interface every backend implements. This
 * module adds what is common to all of them: parsing messages, composing
 * MIME, trash handling, drafts, folder helpers, import/export and helpful
 * error messages.
 */
const fs = require('node:fs');
const path = require('node:path');
const MailComposer = require('nodemailer/lib/mail-composer');
const { simpleParser } = require('mailparser');
const store = require('./store');
const oauth = require('./oauth');
const impex = require('./impex');
const { senderCheck } = require('./authresults');

const BACKENDS = {
  imap: require('./backends/imap'),
  pop3: require('./backends/local'),
  graph: require('./backends/graph'),
  gmail: require('./backends/gmail')
};

const PAGE_SIZE = 50;

/** Name of the folder that holds snoozed messages until they return. */
const SNOOZE_FOLDER = 'Snoozed';

/** Backend name of an account: the API it uses, else its protocol. */
function backendName(account) {
  return account.api === 'graph' || account.api === 'gmail' ? account.api : (account.protocol === 'pop3' ? 'pop3' : 'imap');
}

/** Load an account (with secret) and its backend. */
function open(accountId) {
  const account = store.getAccount(accountId);
  return { account, backend: BACKENDS[backendName(account)] };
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
/* Reading                                                             */
/* ------------------------------------------------------------------ */

/** List the folders of an account; the snooze folder gets its own role. */
async function listFolders(accountId) {
  const { account, backend } = open(accountId);
  const folders = await backend.listFolders(account);
  for (const f of folders) {
    if (f.role === 'folder' && !f.depth && f.name === SNOOZE_FOLDER) f.role = 'snoozed';
  }
  return folders;
}

/**
 * List the messages of a folder, newest first.
 * @param {string} accountId
 * @param {string} folder folder path (or id)
 * @param {number} page 0-based page number
 * @param {string} [query] optional search text (subject/from/body)
 */
async function listMessages(accountId, folder, page = 0, query = '') {
  const { account, backend } = open(accountId);
  return backend.listMessages(account, folder, page, query);
}

async function rawMessage(accountId, folder, uid) {
  const { account, backend } = open(accountId);
  return backend.rawMessage(account, folder, uid);
}

/**
 * Fetch and parse a full message. Attachments are returned as metadata; the
 * content is fetched separately when the user saves or previews one.
 */
async function getMessage(accountId, folder, uid, { markSeen = true } = {}) {
  const parsed = await simpleParser(await rawMessage(accountId, folder, uid));
  if (markSeen) await setFlags(accountId, folder, uid, { seen: true }).catch(() => {});
  return {
    uid,
    subject: parsed.subject || '',
    from: parsed.from?.value || [],
    to: parsed.to?.value || [],
    cc: parsed.cc?.value || [],
    bcc: parsed.bcc?.value || [],
    replyTo: parsed.replyTo?.value || [],
    date: (parsed.date || new Date()).toISOString(),
    messageId: parsed.messageId || '',
    inReplyTo: parsed.inReplyTo || '',
    references: [].concat(parsed.references || []),
    html: parsed.html || '',
    text: parsed.text || '',
    // SPF/DKIM/DMARC results of the user's provider (see authresults.js)
    auth: senderCheck(parsed),
    attachments: (parsed.attachments || [])
      // Inline images of HTML mails are part of the body, not attachments.
      .map((a, i) => ({ index: i, filename: a.filename || `attachment-${i + 1}`, contentType: a.contentType, size: a.size, related: !!a.related }))
      .filter((a) => !a.related)
  };
}

/** Return the content of one attachment. */
async function getAttachment(accountId, folder, uid, index) {
  const parsed = await simpleParser(await rawMessage(accountId, folder, uid));
  const a = parsed.attachments[index];
  if (!a) throw new Error('Attachment not found');
  return { filename: a.filename || `attachment-${index + 1}`, contentType: a.contentType, content: a.content };
}

/** Write all attachments of a message to a directory (used when a draft is reopened). */
async function extractAttachments(accountId, folder, uid, dir) {
  const parsed = await simpleParser(await rawMessage(accountId, folder, uid));
  fs.mkdirSync(dir, { recursive: true });
  return (parsed.attachments || []).filter((a) => !a.related).map((a, i) => {
    const name = path.basename(a.filename || `attachment-${i + 1}`);
    const file = path.join(dir, `${i}-${name}`);
    fs.writeFileSync(file, a.content, { mode: 0o600 });
    return { path: file, name, size: a.size };
  });
}

/* ------------------------------------------------------------------ */
/* Changing messages                                                   */
/* ------------------------------------------------------------------ */

/** Set or clear flags (seen, flagged, answered). */
async function setFlags(accountId, folder, uid, flags) {
  const { account, backend } = open(accountId);
  return backend.setFlags(account, folder, uid, flags);
}

/** Move a message to another folder of the same account. */
async function moveMessage(accountId, folder, uid, target) {
  const { account, backend } = open(accountId);
  if (folder === target) return uid;
  return backend.moveMessage(account, folder, uid, target);
}

/** Folder with a given role ('trash', 'drafts', ...) or undefined. */
async function folderByRole(accountId, role) {
  return (await listFolders(accountId)).find((f) => f.role === role);
}

/**
 * Delete a message: move it to the trash, or delete it permanently when it
 * already is in the trash (same behaviour as Apple Mail and Thunderbird).
 */
async function deleteMessage(accountId, folder, uid) {
  const { account, backend } = open(accountId);
  // Safety net: the APIs have a fixed trash name even if the folder list
  // did not contain it - a message is never deleted permanently by mistake.
  const trash = await folderByRole(accountId, 'trash') || (backend.TRASH ? { path: backend.TRASH } : null);
  if (trash && trash.path !== folder) return backend.moveMessage(account, folder, uid, trash.path);
  return backend.expunge(account, folder, uid);
}

/** Look up a message by its Message-ID header. */
async function findByMessageId(accountId, folder, messageId) {
  const { account, backend } = open(accountId);
  return backend.findByMessageId(account, folder, messageId);
}

/* ------------------------------------------------------------------ */
/* Composing, sending and drafts                                       */
/* ------------------------------------------------------------------ */

/**
 * Build a Nodemailer message object from the composer's data.
 * @param {object} account
 * @param {{to:string, cc?:string, bcc?:string, subject:string, text:string,
 *          html?:string, inReplyTo?:string, references?:string[],
 *          attachments?:Array<{path:string, name?:string}>}} mail
 */
function buildMessage(account, mail) {
  return {
    from: { name: account.name || '', address: account.email },
    to: mail.to || undefined, cc: mail.cc || undefined, bcc: mail.bcc || undefined,
    subject: mail.subject || '', text: mail.text || '', html: mail.html || undefined,
    inReplyTo: mail.inReplyTo || undefined,
    references: mail.references?.length ? mail.references : undefined,
    attachments: (mail.attachments || []).map((a) => ({ path: a.path, filename: a.name || path.basename(a.path) }))
  };
}

/** Compile a message object into a MIME source (keeping Bcc for own copies). */
function compile(message) {
  return new MailComposer({ ...message, keepBcc: true }).compile().build();
}

/** Send a message; a saved draft of it is removed afterwards. */
async function sendMail(accountId, mail) {
  const { account, backend } = open(accountId);
  const message = buildMessage(account, mail);
  const raw = await compile(message);
  const sent = await folderByRole(accountId, 'sent').catch(() => null);
  try {
    await backend.send(account, message, raw, sent?.path);
  } catch (err) {
    if (account.authType === 'oauth2') oauth.invalidate(accountId);
    throw explain(err, account);
  }
  if (mail.draft?.uid != null) await backend.expunge(account, mail.draft.folder, mail.draft.uid).catch(() => {});
  // Mark the original message as answered.
  if (mail.replyTo?.uid != null) await setFlags(accountId, mail.replyTo.folder, mail.replyTo.uid, { answered: true }).catch(() => {});
}

/**
 * Save a draft in the account's Drafts folder and remove the previous
 * version. Returns where the new version is stored ({ folder, uid }).
 * The uid may be null when the server cannot report it (no UIDPLUS); the
 * draft is then found again through its Message-ID.
 */
async function saveDraft(accountId, mail, previous) {
  const { account, backend } = open(accountId);
  const drafts = await folderByRole(accountId, 'drafts');
  if (!drafts) throw Object.assign(new Error('No drafts folder'), { code: 'NO_DRAFTS' });
  const message = buildMessage(account, mail);
  message.messageId = `<${require('node:crypto').randomUUID()}@mailspace.draft>`;
  const raw = await compile(message);
  let { uid } = await backend.append(account, drafts.path, raw, { seen: true, draft: true });
  if (uid == null) uid = await backend.findByMessageId(account, drafts.path, message.messageId).catch(() => null);
  if (previous?.uid != null) await backend.expunge(account, previous.folder, previous.uid).catch(() => {});
  return { folder: drafts.path, uid };
}

/** Delete a saved draft (when a message is discarded). */
async function deleteDraft(accountId, draft) {
  if (!draft || draft.uid == null) return;
  const { account, backend } = open(accountId);
  await backend.expunge(account, draft.folder, draft.uid);
}

/* ------------------------------------------------------------------ */
/* Folders                                                             */
/* ------------------------------------------------------------------ */

async function createFolder(accountId, parent, name) {
  const { account, backend } = open(accountId);
  return backend.createFolder(account, parent || '', name);
}

async function renameFolder(accountId, folder, name) {
  const { account, backend } = open(accountId);
  return backend.renameFolder(account, folder, name);
}

async function deleteFolder(accountId, folder) {
  const { account, backend } = open(accountId);
  return backend.deleteFolder(account, folder);
}

/** Return the path of a top-level folder with this name, creating it if needed. */
async function ensureFolder(accountId, name) {
  const existing = (await listFolders(accountId)).find((f) => !f.depth && f.name === name);
  return existing ? existing.path : createFolder(accountId, '', name);
}

/* ------------------------------------------------------------------ */
/* Import and export                                                   */
/* ------------------------------------------------------------------ */

/**
 * Export a folder into an mbox file.
 * @param {(done:number, total:number) => void} [progress]
 * @returns {Promise<number>} number of exported messages
 */
async function exportFolder(accountId, folder, file, progress = () => {}) {
  const out = fs.openSync(file, 'w', 0o600);
  let count = 0;
  try {
    for (let page = 0; ; page++) {
      const { total, messages } = await listMessages(accountId, folder, page);
      for (const m of messages) {
        const raw = await rawMessage(accountId, folder, m.uid);
        fs.writeSync(out, impex.toMboxEntry(raw, { from: m.from?.address, date: m.date }));
        progress(++count, total);
      }
      if (messages.length < PAGE_SIZE || count >= total) break;
    }
  } finally {
    fs.closeSync(out);
  }
  return count;
}

/**
 * Import messages from files or folders (.eml, .emlx, mbox, Apple Mail
 * export folders) into a folder of an account.
 * @returns {Promise<number>} number of imported messages
 */
async function importFiles(accountId, folder, files, progress = () => {}) {
  const { account, backend } = open(accountId);
  const raws = files.flatMap((f) => impex.readImport(f));
  let count = 0;
  for (const raw of raws) {
    await backend.append(account, folder, raw, { seen: true });
    progress(++count, raws.length);
  }
  return count;
}

/* ------------------------------------------------------------------ */
/* Accounts                                                            */
/* ------------------------------------------------------------------ */

/** Verify that the account's servers (or API) accept the credentials. */
async function testAccount(accountId) {
  const { account, backend } = open(accountId);
  try {
    await backend.test(account);
  } catch (err) {
    if (account.authType === 'oauth2') oauth.invalidate(accountId);
    throw explain(err, account);
  }
  return true;
}

/** Close the connections of an account (e.g. after editing it). */
async function disconnect(accountId) {
  await Promise.all(Object.values(BACKENDS).map((b) => b.close(accountId).catch(() => {})));
}

/** Remove the local cache of an account. */
function purgeLocal(accountId) {
  BACKENDS.pop3.purge(accountId);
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

const api = {
  listFolders, listMessages, getMessage, getAttachment, extractAttachments, setFlags, moveMessage,
  deleteMessage, findByMessageId, sendMail, saveDraft, deleteDraft, createFolder, renameFolder,
  deleteFolder, ensureFolder, exportFolder, importFiles, testAccount
};
for (const [k, fn] of Object.entries(api)) api[k] = robust(fn);

module.exports = { ...api, disconnect, purgeLocal, explain, backendName, PAGE_SIZE, SNOOZE_FOLDER };
