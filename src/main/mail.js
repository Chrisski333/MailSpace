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
 * MIME, trash handling, drafts, spam, folder helpers, import/export,
 * helpful error messages and the local cache (cache.js) that makes the
 * start fast, keeps messages readable offline and powers full-text search.
 */
const fs = require('node:fs');
const path = require('node:path');
const MailComposer = require('nodemailer/lib/mail-composer');
const { EventEmitter } = require('node:events');
const { simpleParser } = require('mailparser');
const store = require('./store');
const cache = require('./cache');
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

/** Messages larger than this are not downloaded in the background. */
const PREFETCH_MAX = 10 * 1024 * 1024;

/**
 * Events for the main process: 'offline' (accountId, isOffline) when an
 * account loses or regains its connection.
 */
const events = new EventEmitter();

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
  // `code` and `vars` let the window show the message in the user's
  // language (ERROR_TEXTS in app.js); the English text is the fallback.
  const make = (message, code, vars) => Object.assign(new Error(message), { code, vars, explained: true });

  // Outlook.com: the sign-in was accepted, but the mailbox refuses the IMAP
  // session. Known causes: IMAP is switched off in the Outlook.com settings,
  // Microsoft wants the new sign-in confirmed on account.live.com/activity,
  // or the XOAUTH2 user name differs from the account chosen in the browser.
  if (/authenticated but not connected/i.test(server + err.message)) {
    return make(`Outlook.com accepted the sign-in for ${account.email} but refused the mailbox connection.`, 'NOT_CONNECTED', { email: account.email });
  }
  const authFailed = err.authenticationFailed || err.code === 'EAUTH' || /AUTHENTICATE failed|LOGIN failed|535/i.test(server + err.message);
  // Outlook.com with a password / app password: Microsoft rejects these for
  // IMAP/SMTP since basic authentication was switched off (16 Sept 2024).
  if (authFailed && account.provider === 'outlook' && account.authType !== 'oauth2') {
    return make(`Outlook.com rejected the password for ${account.email}` + (server ? ` (${String(server).trim()})` : '') + '.', 'OUTLOOK_PASSWORD', { email: account.email });
  }
  if (authFailed) {
    const detail = server ? ` (${String(server).trim()})` : '';
    return make(`Authentication failed for ${account.email}${detail}` +
      (account.authType === 'oauth2' ? ' – please sign in again.' : ' – please check user name and password.'),
    account.authType === 'oauth2' ? 'REAUTH' : 'AUTH', { email: account.email, detail });
  }
  // Time limit of MailSpace itself (a command got no answer), not a failed
  // connection attempt (those carry the system call, e.g. "connect").
  if (err.code === 'ETIMEDOUT' && !err.syscall) return make(err.message, 'ETIMEDOUT');
  if (err.code === 'ENOTFOUND') return make(`Server not found: ${err.hostname || ''}`, 'SERVER_NOT_FOUND', { host: err.hostname || '' });
  if (err.code === 'ECONNREFUSED' || err.code === 'ETIMEDOUT' || err.code === 'ESOCKET') {
    return make(`Cannot connect to the server (${err.code}). Please check host, port and encryption.`, 'CONNECT', { detail: err.code });
  }
  return err;
}

/* ------------------------------------------------------------------ */
/* Local cache and offline state                                       */
/* ------------------------------------------------------------------ */

/**
 * Is the cache used for this account? POP3 accounts keep their messages
 * locally anyway; the user can switch the cache off in the settings.
 */
function cacheOn(account) {
  return store.getSettings().offlineCache !== false && backendName(account) !== 'pop3';
}

/** Run a cache operation; a broken cache must never break mail access. */
function safe(fn, fallback = null) {
  try { return fn(); } catch { return fallback; }
}

/** Errors that mean "no connection" (as opposed to a refused login etc.). */
const OFFLINE_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH',
  'EHOSTUNREACH', 'ENETDOWN', 'EPIPE', 'ESOCKET', 'ETIMEOUT', 'NoConnection', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);
function isOffline(err) {
  const code = err?.code || err?.cause?.code;
  return OFFLINE_CODES.has(code) || err?.name === 'TimeoutError' ||
    /fetch failed|getaddrinfo|socket hang up|network is unreachable|connection (?:closed|not available|timed out)/i.test(`${err?.message || ''} ${err?.cause?.message || ''}`);
}

/** Accounts currently without connection. */
const offlineAccounts = new Set();
function setOffline(accountId, offline) {
  if (offline === offlineAccounts.has(accountId)) return;
  if (offline) offlineAccounts.add(accountId); else offlineAccounts.delete(accountId);
  events.emit('offline', accountId, offline);
}

/** Error for a message that is neither reachable nor cached. */
function offlineError() {
  return Object.assign(new Error('No connection - this message is not available offline.'), { code: 'OFFLINE', explained: true });
}

/** Parse a message source and store it (with its text) in the cache. */
async function storeRaw(accountId, folder, uid, raw) {
  const parsed = await simpleParser(raw).catch(() => null);
  if (parsed) safe(() => cache.saveRaw(accountId, folder, uid, raw, parsed));
}

/**
 * Download the sources of listed messages in the background, so they can
 * be read offline and searched in full. One queue per account; messages
 * already cached or very large ones are skipped.
 */
const prefetchQueues = new Map();
function prefetch(account, backend, folder, messages) {
  if (store.getSettings().offlineDownload === false) return;
  const wanted = messages.filter((m) => !m.size || m.size <= PREFETCH_MAX).map((m) => m.uid);
  if (!wanted.length) return;
  const run = async () => {
    const missing = safe(() => cache.missingRaw(account.id, folder, wanted), []);
    if (!missing.length) return;
    const save = (uid, raw) => storeRaw(account.id, folder, uid, raw);
    if (backend.rawMany) await backend.rawMany(account, folder, missing, save);
    else for (const uid of missing) await save(uid, await backend.rawMessage(account, folder, uid));
  };
  const chain = (prefetchQueues.get(account.id) || Promise.resolve()).then(run).catch(() => {});
  prefetchQueues.set(account.id, chain);
}

/** Minimum time between two background syncs of all folders of an account. */
const SYNC_INTERVAL = 30 * 60 * 1000;
const lastSync = new Map();

/**
 * Keep every folder of an account available offline and searchable: list
 * the newest page of each folder and download those messages. Runs in the
 * background queue of the account, at most every SYNC_INTERVAL. Gmail's
 * "All Mail" is skipped (it repeats all other folders).
 */
function syncFolders(account, backend, folders) {
  if (store.getSettings().offlineDownload === false) return;
  if (Date.now() - (lastSync.get(account.id) || 0) < SYNC_INTERVAL) return;
  lastSync.set(account.id, Date.now());
  const run = async () => {
    for (const f of folders) {
      if (f.role === 'all') continue;
      try {
        const res = await backend.listMessages(account, f.path, 0, '');
        safe(() => cache.saveList(account.id, f.path, 0, res));
        prefetch(account, backend, f.path, res.messages);
      } catch (err) {
        if (isOffline(err)) return; // try again with the next sync
      }
    }
  };
  const chain = (prefetchQueues.get(account.id) || Promise.resolve()).then(run).catch(() => {});
  prefetchQueues.set(account.id, chain);
}

/** Wait until the background downloads of an account are done (tests). */
function prefetchDone(accountId) {
  return prefetchQueues.get(accountId) || Promise.resolve();
}

/** Cached folder list of an account (instant start), or null. */
function cachedFolders(accountId) {
  const account = store.getAccount(accountId);
  return cacheOn(account) ? safe(() => cache.getFolders(accountId)) : null;
}

/** Cached first page of a folder (instant start), or null. */
function cachedList(accountId, folder) {
  const account = store.getAccount(accountId);
  if (!cacheOn(account) || !safe(() => cache.hasList(accountId, folder), false)) return null;
  return safe(() => cache.getList(accountId, folder, 0, PAGE_SIZE));
}

/**
 * Full-text search in the cache across all folders of the given accounts.
 * POP3 accounts are searched in their local store instead.
 */
async function searchAll(accountIds, query) {
  const ids = accountIds.filter((id) => safe(() => !!store.getAccount(id), false));
  const accounts = ids.map((id) => store.getAccount(id));
  const results = safe(() => cache.search(accounts.filter(cacheOn).map((a) => a.id), query), []);
  for (const account of accounts.filter((a) => backendName(a) === 'pop3')) {
    const backend = BACKENDS.pop3;
    for (const f of await backend.listFolders(account)) {
      const res = await backend.listMessages(account, f.path, 0, query).catch(() => ({ messages: [] }));
      results.push(...res.messages.map((m) => ({ ...m, accountId: account.id, folder: f.path })));
    }
  }
  results.sort((a, b) => b.date.localeCompare(a.date));
  return { total: results.length, messages: results.slice(0, 200) };
}

/** Size of the cache and number of messages in it (settings dialog). */
function cacheStats() {
  return safe(() => cache.stats(), { messages: 0, offline: 0, bytes: 0 });
}

/** Delete the whole cache. */
function clearCache() {
  cache.clear();
}

/**
 * Folder lists fetched recently, per account. Looking up the trash or spam
 * folder for every deleted message must not list all folders on the
 * server again each time: with Outlook/Gmail that costs several requests
 * per message and quickly runs into the API's request limits.
 */
const knownFolders = new Map();
const FOLDERS_FRESH = 10 * 60 * 1000;

/**
 * An account was edited. When it now points to another mailbox (address,
 * server, user name or API), its cached messages no longer belong to it.
 */
function accountChanged(before, after) {
  const id = (a) => [a?.email, a?.incoming?.host, a?.username, a?.api, a?.protocol].join('|').toLowerCase();
  knownFolders.delete(after.id);
  if (before && id(before) !== id(after)) safe(() => cache.purge(after.id));
}

/* ------------------------------------------------------------------ */
/* Reading                                                             */
/* ------------------------------------------------------------------ */

/**
 * List the folders of an account; the snooze folder gets its own role.
 * Without a connection the cached list is returned.
 */
async function listFolders(accountId) {
  const { account, backend } = open(accountId);
  let folders;
  try {
    folders = await backend.listFolders(account);
  } catch (err) {
    const saved = cacheOn(account) && isOffline(err) ? safe(() => cache.getFolders(accountId)) : null;
    if (!saved) throw err;
    setOffline(accountId, true);
    return saved;
  }
  setOffline(accountId, false);
  for (const f of folders) {
    if (f.role === 'folder' && !f.depth && f.name === SNOOZE_FOLDER) f.role = 'snoozed';
  }
  knownFolders.set(accountId, { at: Date.now(), folders });
  if (cacheOn(account)) {
    safe(() => cache.saveFolders(accountId, folders));
    safe(() => cache.pruneFolders(accountId, folders.map((f) => f.path)));
    syncFolders(account, backend, folders);
  }
  return folders;
}

/**
 * List the messages of a folder, newest first.
 *  - The listing is stored in the cache and the sources of the listed
 *    messages are downloaded in the background (offline reading).
 *  - A search asks the server and adds what the local full-text index
 *    finds (the index also covers the message text of cached messages).
 *  - Without a connection the answer comes from the cache ({offline: true}).
 * @param {string} accountId
 * @param {string} folder folder path (or id)
 * @param {number} page 0-based page number
 * @param {string} [query] optional search text (subject/from/body)
 */
async function listMessages(accountId, folder, page = 0, query = '') {
  const { account, backend } = open(accountId);
  const useCache = cacheOn(account);
  let res;
  try {
    res = await backend.listMessages(account, folder, page, query);
  } catch (err) {
    if (!useCache || !isOffline(err)) throw err;
    setOffline(accountId, true);
    if (query) {
      const found = page === 0 ? safe(() => cache.search([accountId], query, { folder }), []) : [];
      return { total: found.length, messages: found, offline: true };
    }
    return { ...safe(() => cache.getList(accountId, folder, page, PAGE_SIZE), { total: 0, messages: [] }), offline: true };
  }
  setOffline(accountId, false);
  if (!useCache) return res;
  if (query) {
    if (page === 0) {
      const known = new Set(res.messages.map((m) => String(m.uid)));
      const extra = safe(() => cache.search([accountId], query, { folder }), []).filter((m) => !known.has(String(m.uid)));
      if (extra.length) {
        res.messages = res.messages.concat(extra).sort((a, b) => b.date.localeCompare(a.date));
        res.total += extra.length;
      }
    }
  } else {
    safe(() => cache.saveList(accountId, folder, page, res));
    if (page === 0) prefetch(account, backend, folder, res.messages);
  }
  return res;
}

/** Source of a message: from the cache when available, else from the server (and cached). */
async function rawMessage(accountId, folder, uid) {
  const { account, backend } = open(accountId);
  const useCache = cacheOn(account);
  if (useCache) {
    const hit = safe(() => cache.getRaw(accountId, folder, uid));
    if (hit) return hit;
  }
  let raw;
  try {
    raw = await backend.rawMessage(account, folder, uid);
  } catch (err) {
    if (useCache && isOffline(err)) { setOffline(accountId, true); throw offlineError(); }
    throw err;
  }
  if (useCache) storeRaw(accountId, folder, uid, raw);
  return raw;
}

/**
 * Fetch and parse a full message. Attachments are returned as metadata; the
 * content is fetched separately when the user saves or previews one.
 */
async function getMessage(accountId, folder, uid, { markSeen = true } = {}) {
  const parsed = await simpleParser(await rawMessage(accountId, folder, uid));
  // Marking as read runs in the background: the message must be shown even
  // when the server is slow to confirm it (or its connection hangs).
  if (markSeen) setFlags(accountId, folder, uid, { seen: true }).catch(() => {});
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
  if (!a) throw Object.assign(new Error('Attachment not found'), { code: 'ATTACHMENT_GONE' });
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
  await backend.setFlags(account, folder, uid, flags);
  safe(() => cache.setFlags(accountId, folder, uid, flags));
}

/**
 * Move a message to another folder of the same account. Returns its uid in
 * the target folder when the server reports it (else null/undefined).
 */
async function moveMessage(accountId, folder, uid, target) {
  const { account, backend } = open(accountId);
  if (folder === target) return uid;
  const newUid = await backend.moveMessage(account, folder, uid, target);
  safe(() => cache.moveMessage(accountId, folder, uid, target, newUid ?? null));
  return newUid;
}

/** Delete permanently (also from the cache). */
async function expungeMessage(account, backend, folder, uid) {
  await backend.expunge(account, folder, uid);
  safe(() => cache.removeMessage(account.id, folder, uid));
}

/* ------------------------------------------------------------------ */
/* Spam                                                                */
/* ------------------------------------------------------------------ */

/** The account's spam folder (the APIs have fixed names as a safety net). */
async function junkFolder(accountId, backend) {
  const junk = await folderByRole(accountId, 'junk');
  if (junk) return junk.path;
  if (backend.name === 'gmail') return 'SPAM';
  if (backend.name === 'graph') return 'junkemail';
  throw Object.assign(new Error('This account has no junk folder.'), { code: 'NO_JUNK', explained: true });
}

/**
 * Mark a message as spam: tell the server (IMAP keywords $Junk/Junk, which
 * server-side spam filters learn from) and move it to the spam folder. The
 * folder it came from is remembered, so "Not spam" can move it back.
 * @param {{messageId?: string}} [info] Message-ID of the message
 * @returns {Promise<{folder: string, uid: any}>} where the message is now
 */
async function markSpam(accountId, folder, uid, info = {}) {
  const { account, backend } = open(accountId);
  const target = await junkFolder(accountId, backend);
  if (folder === target) return { folder, uid };
  await backend.setFlags(account, folder, uid, { junk: true }).catch(() => {});
  const newUid = await moveMessage(accountId, folder, uid, target);
  store.rememberSpamOrigin(accountId, info.messageId, folder);
  return { folder: target, uid: newUid ?? null };
}

/**
 * "Not spam": clear the spam mark and move the message back to the folder
 * it came from (the inbox when that is unknown or no longer exists).
 */
async function unmarkSpam(accountId, folder, uid, info = {}) {
  const { account, backend } = open(accountId);
  const folders = await listFolders(accountId);
  const origin = store.takeSpamOrigin(accountId, info.messageId);
  const inbox = folders.find((f) => f.role === 'inbox')?.path || 'INBOX';
  const target = origin && origin !== folder && folders.some((f) => f.path === origin) ? origin : inbox;
  await backend.setFlags(account, folder, uid, { junk: false }).catch(() => {});
  const newUid = await moveMessage(accountId, folder, uid, target);
  return { folder: target, uid: newUid ?? null };
}

/** Folder with a given role ('trash', 'drafts', ...) or undefined. */
async function folderByRole(accountId, role) {
  const known = knownFolders.get(accountId);
  const recent = known && Date.now() - known.at < FOLDERS_FRESH ? known.folders.find((f) => f.role === role) : null;
  return recent || (await listFolders(accountId)).find((f) => f.role === role);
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
  if (trash && trash.path !== folder) return moveMessage(accountId, folder, uid, trash.path);
  return expungeMessage(account, backend, folder, uid);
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
  if (mail.draft?.uid != null) await expungeMessage(account, backend, mail.draft.folder, mail.draft.uid).catch(() => {});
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
  if (!drafts) throw Object.assign(new Error('This account has no drafts folder.'), { code: 'NO_DRAFTS' });
  const message = buildMessage(account, mail);
  message.messageId = `<${require('node:crypto').randomUUID()}@mailspace.draft>`;
  const raw = await compile(message);
  let { uid } = await backend.append(account, drafts.path, raw, { seen: true, draft: true });
  if (uid == null) uid = await backend.findByMessageId(account, drafts.path, message.messageId).catch(() => null);
  if (previous?.uid != null) await expungeMessage(account, backend, previous.folder, previous.uid).catch(() => {});
  return { folder: drafts.path, uid };
}

/** Delete a saved draft (when a message is discarded). */
async function deleteDraft(accountId, draft) {
  if (!draft || draft.uid == null) return;
  const { account, backend } = open(accountId);
  await expungeMessage(account, backend, draft.folder, draft.uid);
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
  const target = await backend.renameFolder(account, folder, name);
  safe(() => cache.removeFolder(accountId, folder));
  knownFolders.delete(accountId);
  return target;
}

async function deleteFolder(accountId, folder) {
  const { account, backend } = open(accountId);
  await backend.deleteFolder(account, folder);
  safe(() => cache.removeFolder(accountId, folder));
  knownFolders.delete(accountId);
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

/** Remove the local data of an account (POP3 store and message cache). */
function purgeLocal(accountId) {
  BACKENDS.pop3.purge(accountId);
  safe(() => cache.purge(accountId));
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
  deleteFolder, ensureFolder, exportFolder, importFiles, testAccount, markSpam, unmarkSpam
};
for (const [k, fn] of Object.entries(api)) api[k] = robust(fn);

module.exports = {
  ...api, disconnect, purgeLocal, explain, backendName, isOffline, PAGE_SIZE, SNOOZE_FOLDER,
  events, cachedFolders, cachedList, searchAll, cacheStats, clearCache, accountChanged, prefetchDone
};
