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
 *
 * Since 2.2.0 the work itself runs in background processes (see
 * workers/host.js): every account has its own process for its
 * connections, requests and downloads; the cache, the search and
 * import/export have one process each. This module stays in the main
 * process, decides what to do and talks to those processes. The backends
 * are reached through a small stand-in object per account (backendFor),
 * so the logic below reads as before.
 */
const fs = require('node:fs');
const { parsedPriority } = require('./backends/msginfo');
const path = require('node:path');
const crypto = require('node:crypto');
const { safeFileName } = require('./filenames');
const MailComposer = require('nodemailer/lib/mail-composer');
const { EventEmitter } = require('node:events');
const { simpleParser } = require('mailparser');
const store = require('./store');
const oauth = require('./oauth');
const host = require('./workers/host');
const { backendName, META } = require('./backends/names');
const { DEFAULT_PAGE_SIZE, PAGE_SIZES } = require('./backends/paging');
const { senderCheck } = require('./authresults');
const rules = require('./rules');
const mdn = require('./mdn');
const contacts = require('./contacts');
const unsubscribe = require('./unsubscribe');
const lookalike = require('./lookalike');
const pst = require('./pst');
const mimecrypt = require('./mimecrypt');
const attachrisk = require('./attachrisk');
const mailcrypt = require('./mailcrypt');

/** Name of the folder that holds snoozed messages until they return. */
const SNOOZE_FOLDER = 'Snoozed';

/**
 * Messages per page of an account's lists (account dialog: 25, 50, 100,
 * 200 or 'all'); the default for accounts created before 2.2.0.
 */
function pageSizeOf(account) {
  return PAGE_SIZES.includes(account?.pageSize) ? account.pageSize : DEFAULT_PAGE_SIZE;
}

/**
 * Events for the main process: 'offline' (accountId, isOffline) when an
 * account loses or regains its connection.
 */
const events = new EventEmitter();

// What the account processes may ask the main process: OAuth access
// tokens (refresh tokens and secrets never leave the main process).
host.setMainHandlers({
  token: (accountId) => oauth.getAccessToken(store.getAccount(accountId)),
  invalidate: (accountId) => { oauth.invalidate(accountId); return true; }
});

/** Backend methods, carried out in the account's own process. */
const BACKEND_METHODS = ['listFolders', 'listMessages', 'rawMessage', 'setFlags', 'setTags', 'moveMessage', 'expunge', 'append',
  'findByMessageId', 'createFolder', 'renameFolder', 'deleteFolder', 'send', 'purgeOlder', 'quota', 'test', 'close'];

/**
 * Stand-in for an account's backend: every method is sent to the
 * account's process (workers/account-service.js) together with the
 * account's current settings.
 */
function backendFor(account) {
  const kind = backendName(account);
  const backend = { ...META[kind] };
  for (const m of BACKEND_METHODS) {
    backend[m] = (acc, ...args) => host.account(account.id).call('backend', m, acc, ...args);
  }
  return backend;
}

/** Load an account (with secret) and its backend. */
function open(accountId) {
  const account = store.getAccount(accountId);
  return { account, backend: backendFor(account) };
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

/**
 * Call the cache process (workers/cache-service.js). A broken cache must
 * never break mail access, so failures give `fallback`.
 */
function cached(method, args, fallback = null) {
  return host.cache().call(method, ...args).then((v) => v ?? fallback, () => fallback);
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

/** Store a message source in the cache (parsed and indexed by the cache process). */
function storeRaw(accountId, folder, uid, raw) {
  return cached('storeRaw', [accountId, folder, uid, raw], false);
}

/**
 * Download the sources of listed messages in the background, so they can
 * be read offline and searched in full. The account's process does it
 * (one queue per account; cached and very large messages are skipped) and
 * hands the sources directly to the cache process.
 */
function prefetch(account, folder, messages) {
  if (store.getSettings().offlineDownload === false || !messages.length) return null;
  return host.account(account.id).call('prefetch', account, folder, messages).catch(() => {});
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
function syncFolders(account, folders) {
  if (store.getSettings().offlineDownload === false) return null;
  if (Date.now() - (lastSync.get(account.id) || 0) < SYNC_INTERVAL) return null;
  lastSync.set(account.id, Date.now());
  return host.account(account.id).call('syncFolders', account, folders).catch(() => {});
}

/** Minimum time between two complete syncs of the offline folders of an account. */
const OFFLINE_INTERVAL = 10 * 60 * 1000;
const lastOffline = new Map();
/** Running or last state of the offline folders: "accountId\u0000folder" -> progress. */
const offlineState = new Map();
host.events.on('offlineProgress', (p) => {
  if (!p?.accountId) return;
  offlineState.set(`${p.accountId}\u0000${p.folder}`, p);
  events.emit('offlineProgress', p);
});

/**
 * Folders the user keeps completely available offline (point 28): every
 * message with its attachments is downloaded into the cache, at most every
 * OFFLINE_INTERVAL (or at once with `force`, after the folder was chosen).
 * Needs the cache (not for POP3 accounts: their mail is local anyway).
 * @param {object} account
 * @param {Array<{path: string}>} [folders] existing folders (others are ignored)
 */
function syncOffline(account, folders, force = false) {
  if (!account || !cacheOn(account)) return null;
  const paths = (account.offlineFolders || []).filter((p) => !folders || folders.some((f) => f.path === p));
  if (!paths.length) return null;
  if (!force && Date.now() - (lastOffline.get(account.id) || 0) < OFFLINE_INTERVAL) return null;
  lastOffline.set(account.id, Date.now());
  return host.account(account.id).call('syncOffline', account, paths).catch(() => {});
}

/** Keep a folder available offline or not; starts the download at once. */
async function setOfflineFolder(accountId, folder, on) {
  const list = store.setOfflineFolder(accountId, folder, on);
  const account = store.getAccount(accountId);
  if (on) {
    if (!cacheOn(account)) throw Object.assign(new Error('The offline cache is switched off.'), { code: 'CACHE_OFF' });
    host.account(accountId).call('syncOffline', account, [folder]).catch(() => {});
  } else {
    offlineState.delete(`${accountId}\u0000${folder}`);
  }
  return list;
}

/**
 * State of the offline folders of an account, for the sidebar:
 * { [folder]: { count, cached, bytes, state, done, total } }.
 */
async function offlineStatus(accountId) {
  const account = store.getAccount(accountId);
  const out = {};
  for (const folder of account?.offlineFolders || []) {
    const stats = cacheOn(account) ? await cached('folderStats', [accountId, folder], { count: 0, cached: 0, bytes: 0 }) : { count: 0, cached: 0, bytes: 0 };
    const p = offlineState.get(`${accountId}\u0000${folder}`);
    out[folder] = { ...stats, state: p?.state || 'idle', done: p?.done || 0, total: p?.total || 0, cacheOff: !cacheOn(account) };
  }
  return out;
}

/**
 * Background steps started here that have not reached the account's
 * process yet (storing a list, then asking for the downloads).
 */
const starting = new Map();
function background(accountId, promise) {
  if (!starting.has(accountId)) starting.set(accountId, new Set());
  const set = starting.get(accountId);
  const p = promise.catch(() => {}).finally(() => set.delete(p));
  set.add(p);
}

/** Wait until the background downloads of an account are done (tests). */
async function prefetchDone(accountId) {
  while (starting.get(accountId)?.size) await Promise.all([...starting.get(accountId)]);
  await host.account(accountId).call('idle').catch(() => {});
}

/** Cached folder list of an account (instant start), or null. */
async function cachedFolders(accountId) {
  const account = store.getAccount(accountId);
  return cacheOn(account) ? cached('getFolders', [accountId]) : null;
}

/** Number for the cache's LIMIT: -1 means no limit ("all"). */
const limitOf = (size) => (size === 'all' ? -1 : size);

/** Cached first page of a folder (instant start), or null. */
async function cachedList(accountId, folder) {
  const account = store.getAccount(accountId);
  if (!cacheOn(account)) return null;
  return cached('getList', [accountId, folder, 0, limitOf(pageSizeOf(account))]);
}

/** Full-text search in the cache, in the search process (workers/search-service.js). */
function searchCache(accountIds, query, opts) {
  return host.search().call('search', accountIds, query, opts).catch(() => []);
}

/**
 * Full-text search in the cache across all folders of the given accounts.
 * POP3 accounts are searched in their local store instead.
 */
async function searchAll(accountIds, query) {
  const accounts = [];
  for (const id of accountIds) {
    try { accounts.push(store.getAccount(id)); } catch { /* removed meanwhile */ }
  }
  const results = await searchCache(accounts.filter(cacheOn).map((a) => a.id), query);
  for (const account of accounts.filter((a) => backendName(a) === 'pop3')) {
    const backend = backendFor(account);
    for (const f of await backend.listFolders(account)) {
      const res = await backend.listMessages(account, f.path, 0, query, { pageSize: 'all' }).catch(() => ({ messages: [] }));
      results.push(...res.messages.map((m) => ({ ...m, accountId: account.id, folder: f.path })));
    }
  }
  results.sort((a, b) => b.date.localeCompare(a.date));
  return { total: results.length, messages: results.slice(0, 200) };
}

/** Size of the cache and number of messages in it (settings dialog). */
function cacheStats() {
  return cached('stats', [], { messages: 0, offline: 0, bytes: 0 });
}

/**
 * Delete the whole cache. The search process closes its connection first:
 * Windows cannot delete a database file that is still open.
 */
async function clearCache() {
  await host.search().call('close').catch(() => {});
  await host.cache().call('clear');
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
  if (before && id(before) !== id(after)) return cached('purge', [after.id]);
  return Promise.resolve();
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
    const saved = cacheOn(account) && isOffline(err) ? await cached('getFolders', [accountId]) : null;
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
    // In the background: the folder list is shown without waiting for the cache.
    background(accountId, cached('saveFolders', [accountId, folders])
      .then(() => cached('pruneFolders', [accountId, folders.map((f) => f.path)]))
      .then(() => syncFolders(account, folders))
      .then(() => syncOffline(account, folders)));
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
 * The number of messages per page is the account's choice (pageSizeOf).
 */
async function listMessages(accountId, folder, page = 0, query = '') {
  const { account, backend } = open(accountId);
  const useCache = cacheOn(account);
  const pageSize = pageSizeOf(account);
  let res;
  try {
    res = await backend.listMessages(account, folder, page, query, { pageSize });
  } catch (err) {
    if (!useCache || !isOffline(err)) throw err;
    setOffline(accountId, true);
    if (query) {
      const found = page === 0 ? await searchCache([accountId], query, { folder }) : [];
      return { total: found.length, messages: found, offline: true };
    }
    const empty = { total: 0, messages: [] };
    const saved = page > 0 && pageSize === 'all' ? empty : await cached('getList', [accountId, folder, page, limitOf(pageSize)], empty);
    return { ...saved, offline: true };
  }
  setOffline(accountId, false);
  if (page === 0 && !query) await runRulesOn(account, folder, res);
  if (!useCache) return res;
  if (query) {
    if (page === 0) {
      const known = new Set(res.messages.map((m) => String(m.uid)));
      const extra = (await searchCache([accountId], query, { folder })).filter((m) => !known.has(String(m.uid)));
      if (extra.length) {
        res.messages = res.messages.concat(extra).sort((a, b) => b.date.localeCompare(a.date));
        res.total += extra.length;
      }
    }
  } else {
    // Stored first, so the downloads find the messages in the cache.
    background(accountId, cached('saveList', [accountId, folder, page, res])
      .then(() => { if (page === 0) return prefetch(account, folder, res.messages); return null; }));
  }
  return res;
}

/* ------------------------------------------------------------------ */
/* .eml files opened with MailSpace                                    */
/* ------------------------------------------------------------------ */

/**
 * Pseudo account of messages that are shown from a file (an .eml file
 * opened with MailSpace, e.g. a hit of the system search whose account is
 * gone). Such a message is read from its file; it has no folder and
 * cannot be moved, flagged or deleted. The message window gets only a
 * random token, never the path: the window cannot make MailSpace read
 * other files.
 */
const FILE_ACCOUNT = '@file';
/** Largest .eml file that is opened. */
const MAX_FILE = 50 * 1024 * 1024;
/** token -> path of the opened files. */
const openedFiles = new Map();

/** Remember an opened .eml file; returns the token for the message window. */
function registerFile(file) {
  const token = crypto.randomUUID();
  openedFiles.set(token, file);
  return token;
}

/** The source of an opened file. */
function fileRaw(token) {
  const file = openedFiles.get(String(token));
  if (!file) throw Object.assign(new Error('The file is no longer available.'), { code: 'NOT_FOUND' });
  if (fs.statSync(file).size > MAX_FILE) throw new Error('The file is too large.');
  return fs.readFileSync(file);
}

/** Source of a message: from the cache when available, else from the server (and cached). */
async function rawMessage(accountId, folder, uid) {
  if (accountId === FILE_ACCOUNT) return fileRaw(uid);
  const { account, backend } = open(accountId);
  const useCache = cacheOn(account);
  if (useCache) {
    const hit = await cached('getRaw', [accountId, folder, uid]);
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
 * Read and parse a message, decrypting it and checking its signature first
 * (OpenPGP / S/MIME, see mailcrypt.js). The decrypted content stays in
 * memory; the cache keeps the message as it came from the server.
 * @returns {Promise<{parsed:object, security:object|null}>}
 *   security: { encrypted, signature, error, inline? } or null (not protected)
 */
async function parseMessage(accountId, folder, uid) {
  const raw = await rawMessage(accountId, folder, uid);
  // The sender is needed for "signed by the sender?": read from the outer headers.
  const outer = mimecrypt.looksProtected(raw) ? await simpleParser(headerBlock(raw)) : null;
  const from = outer?.from?.value?.[0]?.address || '';
  const unwrapped = await mailcrypt.unwrap(raw, { from, date: (outer?.date || new Date()).toISOString() }).catch((err) => ({
    raw, security: { encrypted: null, signature: null, error: 'decryptFailed', errorDetail: String(err.message || err) }
  }));
  const parsed = await simpleParser(unwrapped.raw);
  let security = unwrapped.security;
  // Inline OpenPGP inside a plain text body.
  if (!security?.encrypted && parsed.text && /-----BEGIN PGP (SIGNED )?MESSAGE-----/.test(parsed.text)) {
    const inline = await mailcrypt.unwrapInline(parsed.text, parsed.from?.value?.[0]?.address || '');
    if (inline) {
      parsed.text = inline.text;
      // The HTML version only repeated the armored block.
      parsed.html = false;
      security = { ...inline.security, signature: inline.security.signature || security?.signature || null };
    }
  }
  return { parsed, security };
}

/** The header block of a message (to read From / Date without the body). */
function headerBlock(raw) {
  const s = Buffer.from(raw).subarray(0, 256 * 1024).toString('latin1');
  const end = s.search(/\r?\n\r?\n/);
  return Buffer.from(`${end < 0 ? s : s.slice(0, end)}\r\n\r\n`, 'latin1');
}

/**
 * Fetch and parse a full message. Attachments are returned as metadata; the
 * content is fetched separately when the user saves or previews one.
 */
async function getMessage(accountId, folder, uid, { markSeen = true } = {}) {
  const { parsed, security } = await parseMessage(accountId, folder, uid);
  const fromAddress = parsed.from?.value?.[0]?.address || '';
  // Autocrypt: the sender's OpenPGP key travels in a header of every message.
  const autocryptHeader = parsed.headers?.get('autocrypt');
  if (autocryptHeader && accountId !== FILE_ACCOUNT) {
    await mailcrypt.learnAutocrypt(String(autocryptHeader), fromAddress, (parsed.date || new Date()).toISOString()).catch(() => {});
  }
  // Marking as read runs in the background: the message must be shown even
  // when the server is slow to confirm it (or its connection hangs).
  if (markSeen && accountId !== FILE_ACCOUNT) setFlags(accountId, folder, uid, { seen: true }).catch(() => {});
  const attachments = (parsed.attachments || [])
    // Inline images of HTML mails are part of the body, not attachments.
    .map((a, i) => ({
      index: i, filename: a.filename || `attachment-${i + 1}`, contentType: a.contentType, size: a.size, related: !!a.related,
      // Programs, macros, disguised files... (attachrisk.js); null = nothing found.
      risk: attachrisk.assess(a.filename, a.content, a.contentType)
    }))
    .filter((a) => !a.related);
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
    // First contact from a domain that looks like a known one (see lookalike.js).
    lookalike: phishingHint(parsed.from?.value?.[0]),
    // Encryption and signature (OpenPGP / S/MIME, see mailcrypt.js).
    security,
    // Public OpenPGP keys attached to the message (can be taken over).
    keys: await mailcrypt.keysInAttachments(parsed.attachments).catch(() => []),
    // A draft remembers whether it was to be signed / encrypted.
    draftSecurity: draftSecurityOf(parsed.headers?.get('x-mailspace-security')),
    priority: parsedPriority(parsed),
    // The sender asks for a read receipt (and it was not answered yet).
    mdnTo: await receiptRequest(accountId, folder, parsed),
    // Newsletter or mailing list that can be left (see unsubscribe.js):
    // only which way, the addresses stay in the main process.
    unsubscribe: unsubscribeKind(unsubscribe.parse(parsed.headerLines)),
    // Name of the newsletter/list (List-Id or sender) for "hide this note
    // for all messages of this newsletter".
    listKey: unsubscribe.listKey(parsed.headerLines, parsed.from?.value?.[0]?.address),
    attachments
  };
}

/** { sign, encrypt } of a draft's X-MailSpace-Security header, or null. */
function draftSecurityOf(value) {
  if (!value) return null;
  const v = String(value);
  return { sign: /\bsign=1\b/.test(v), encrypt: /\bencrypt=1\b/.test(v) };
}

/**
 * Domains the user knows: those of the address book and of the own
 * accounts and sender addresses.
 */
function knownDomains() {
  const out = new Set();
  const add = (address) => { const at = String(address || '').lastIndexOf('@'); if (at > 0) out.add(String(address).slice(at + 1).toLowerCase()); };
  for (const c of contacts.all()) if (!c.deleted) for (const e of c.emails || []) add(e.value);
  for (const a of store.listAccounts()) {
    add(a.email);
    for (const i of a.identities || []) add(i.email);
  }
  return out;
}

/**
 * Phishing hint for a first contact (point 20): the sender is not in the
 * address book and writes from a domain that looks very much like a known
 * one. Can be switched off in the settings.
 */
function phishingHint(from) {
  if (store.getSettings().phishingHint === false || !from?.address) return null;
  try {
    return lookalike.firstContactHint(from, { isContact: (a) => !!contacts.byEmail(a), knownDomains });
  } catch {
    return null;
  }
}

/** 'oneClick' | 'mailto' | 'web' | '' - how a message can be unsubscribed from. */
function unsubscribeKind(info) {
  if (!info) return '';
  return info.oneClick ? 'oneClick' : info.mailto ? 'mailto' : 'web';
}

/**
 * Leave the newsletter or mailing list a message came from. The ways are
 * read from the message again (not taken from the window).
 * @returns {Promise<{done: boolean, method: string, url?: string, host?: string}>}
 *   done=false with method 'web': the page must be opened in the browser
 */
async function unsubscribeFrom(accountId, folder, uid) {
  const { parsed } = await parseMessage(accountId, folder, uid);
  const info = unsubscribe.parse(parsed.headerLines);
  if (!info) throw Object.assign(new Error('This message names no way to unsubscribe.'), { code: 'NO_UNSUBSCRIBE' });
  if (info.oneClick) {
    await unsubscribe.oneClick(info.oneClick);
    return { done: true, method: 'oneClick', host: new URL(info.oneClick).host };
  }
  if (info.mailto) {
    const m = unsubscribe.parseMailto(info.mailto);
    // From the address the newsletter was sent to (if it is an alias).
    const { account } = open(accountId);
    const addressed = [...(parsed.to?.value || []), ...(parsed.cc?.value || [])].map((a) => String(a.address || '').toLowerCase());
    const identity = identitiesOf(account).find((i) => i.id && addressed.includes(i.email.toLowerCase()))?.id || '';
    await sendMail(accountId, { to: m.to, subject: m.subject, text: `${m.text}\n`, identity, noContacts: true });
    return { done: true, method: 'mailto', host: m.to.split('@')[1] || m.to };
  }
  return { done: false, method: 'web', url: info.web, host: new URL(info.web).host };
}

/**
 * Attachments of several messages, for the overview of a folder (point 15):
 * [{ accountId, folder, uid, index, filename, contentType, size, subject,
 * from, date }]. Messages come from the cache when they are stored for
 * offline reading, else from the server; a few are read at the same time.
 * Pictures inside HTML mails (related parts) are no attachments.
 * @param {Array<{accountId, folder, uid}>} items
 * @param {Function} [onProgress] (done, total)
 */
async function attachmentList(items, onProgress = () => {}) {
  const list = (items || []).slice(0, ATTACHMENT_LIST_MAX);
  const out = [];
  let done = 0;
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const it = list[next++];
      try {
        const { parsed } = await parseMessage(it.accountId, it.folder, it.uid);
        (parsed.attachments || []).forEach((a, index) => {
          if (a.related) return;
          out.push({
            accountId: it.accountId, folder: it.folder, uid: it.uid, index,
            filename: a.filename || `attachment-${index + 1}`, contentType: a.contentType, size: a.size,
            risk: attachrisk.assess(a.filename, a.content, a.contentType),
            subject: parsed.subject || '', from: parsed.from?.value?.[0] || {}, date: (parsed.date || new Date()).toISOString()
          });
        });
      } catch { /* a message that cannot be read is left out */ }
      done++;
      if (list.length > 10 && (done % 10 === 0 || done === list.length)) onProgress(done, list.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, list.length) }, worker));
  return out.sort((a, b) => (a.date < b.date ? 1 : -1));
}
/** Most messages read for the attachment overview at once. */
const ATTACHMENT_LIST_MAX = 500;

/**
 * Save attachments into a folder: either all of some messages
 * ([{ accountId, folder, uid }]) or single ones (with `index`). Names that
 * already exist get a number ("report (2).pdf"); nothing is overwritten.
 * @returns {Promise<string[]>} the written files
 */
async function saveAttachmentsTo(items, dir) {
  const written = [];
  const taken = new Set(fs.readdirSync(dir).map((n) => n.toLowerCase()));
  // Messages are read once, even when several of their attachments are saved.
  const byMessage = new Map();
  for (const it of items) {
    const key = `${it.accountId}\u0000${it.folder}\u0000${it.uid}`;
    if (!byMessage.has(key)) byMessage.set(key, { ...it, indexes: [] });
    if (it.index != null) byMessage.get(key).indexes.push(Number(it.index));
  }
  for (const m of byMessage.values()) {
    const { parsed } = await parseMessage(m.accountId, m.folder, m.uid);
    (parsed.attachments || []).forEach((a, index) => {
      if (m.indexes.length ? !m.indexes.includes(index) : a.related) return;
      const name = freeName(safeFileName(a.filename, `attachment-${index + 1}`), taken);
      taken.add(name.toLowerCase());
      const file = path.join(dir, name);
      fs.writeFileSync(file, a.content, { flag: 'wx' });
      // "Downloaded from the internet" for Windows / macOS (attachrisk.js).
      attachrisk.markDownloaded(file);
      written.push(file);
    });
  }
  return written;
}

/** A file name not in `taken` (lower case): "name.ext", "name (2).ext", ... */
function freeName(name, taken) {
  if (!taken.has(name.toLowerCase())) return name;
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let i = 2; ; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/** Return the content of one attachment. */
async function getAttachment(accountId, folder, uid, index) {
  const { parsed } = await parseMessage(accountId, folder, uid);
  const a = parsed.attachments[index];
  if (!a) throw Object.assign(new Error('Attachment not found'), { code: 'ATTACHMENT_GONE' });
  return { filename: a.filename || `attachment-${index + 1}`, contentType: a.contentType, content: a.content };
}

/** Write all attachments of a message to a directory (used when a draft is reopened). */
async function extractAttachments(accountId, folder, uid, dir) {
  const { parsed } = await parseMessage(accountId, folder, uid);
  fs.mkdirSync(dir, { recursive: true });
  return (parsed.attachments || []).filter((a) => !a.related).map((a, i) => {
    const name = safeFileName(a.filename, `attachment-${i + 1}`);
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
  await cached('setFlags', [accountId, folder, uid, flags]);
}

/**
 * Add and remove tags of a message. A tag is {name, keyword}: IMAP servers
 * keep the keyword, Gmail, Outlook and Microsoft 365 the name (as label or
 * category). See the backends' setTags.
 * @returns {Promise<string[]>} the message's tags afterwards (as the server has them)
 */
async function setTags(accountId, folder, uid, add = [], remove = []) {
  const { account, backend } = open(accountId);
  const clean = (list) => (Array.isArray(list) ? list : []).filter((x) => x && typeof x === 'object')
    .map((x) => ({ name: String(x.name || '').slice(0, 100), keyword: cleanKeyword(x.keyword) }))
    .filter((x) => x.name || x.keyword);
  const tags = await backend.setTags(account, folder, uid, clean(add), clean(remove));
  await cached('setTags', [accountId, folder, uid, tags]);
  return tags;
}

/**
 * An IMAP keyword is an atom: printable ASCII without spaces, brackets,
 * quotes, % or *, and without a backslash (that would make it a system
 * flag such as \Deleted).
 */
function cleanKeyword(k) {
  // Only printable ASCII; atom-specials and the backslash become "_".
  return String(k || '').replace(/[^\x21-\x7e]|[(){}%*"\\\]]/g, '_').slice(0, 64);
}

/**
 * Move a message to another folder of the same account. Returns its uid in
 * the target folder when the server reports it (else null/undefined).
 */
async function moveMessage(accountId, folder, uid, target) {
  const { account, backend } = open(accountId);
  if (folder === target) return uid;
  const newUid = await backend.moveMessage(account, folder, uid, target);
  await cached('moveMessage', [accountId, folder, uid, target, newUid ?? null]);
  return newUid;
}

/** Delete permanently (also from the cache). */
async function expungeMessage(account, backend, folder, uid) {
  await backend.expunge(account, folder, uid);
  await cached('removeMessage', [account.id, folder, uid]);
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
  if (trash && trash.path !== folder) {
    const newUid = await moveMessage(accountId, folder, uid, trash.path);
    return { folder: trash.path, uid: newUid ?? null };
  }
  await expungeMessage(account, backend, folder, uid);
  return { permanent: true };
}

/**
 * Undo a move (also delete to the trash and marking as spam): move the
 * message from where it is now back to `target`. When the server did not
 * report the new uid, the message is found through its Message-ID.
 */
async function restoreMessage(accountId, folder, uid, target, messageId) {
  const { account, backend } = open(accountId);
  let current = uid;
  if (current == null && messageId) current = await backend.findByMessageId(account, folder, messageId);
  if (current == null) throw Object.assign(new Error('The message was not found any more.'), { code: 'UNDO_GONE', explained: true });
  if (folder === target) return { folder, uid: current };
  if (messageId) store.takeSpamOrigin(accountId, messageId);
  const newUid = await moveMessage(accountId, folder, current, target);
  return { folder: target, uid: newUid ?? null };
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
  const from = identityOf(account, mail.identity);
  const message = {
    from: { name: from.name || '', address: from.email },
    to: mail.to || undefined, cc: mail.cc || undefined, bcc: mail.bcc || undefined,
    subject: mail.subject || '', text: mail.text || '', html: mail.html || undefined,
    inReplyTo: mail.inReplyTo || undefined,
    references: mail.references?.length ? mail.references : undefined,
    attachments: (mail.attachments || []).map((a) => ({ path: a.path, filename: a.name || path.basename(a.path) }))
  };
  // Images placed into the text (pasted or inserted in the composer) arrive
  // as data: URLs. Most mail programs do not show those, so they are sent as
  // inline parts of the message that the HTML refers to by Content-ID.
  if (message.html) {
    const inline = inlineDataImages(message.html);
    message.html = inline.html;
    message.attachments.push(...inline.attachments);
  }
  // Importance: Nodemailer writes X-Priority, X-MSMail-Priority and Importance.
  if (mail.priority === 'high' || mail.priority === 'low') message.priority = mail.priority;
  // Ask for a read receipt (the recipient's program decides whether to send one).
  if (mail.receipt) message.headers = { 'Disposition-Notification-To': from.email };
  return message;
}

/** Largest single inline image that is embedded (larger ones are dropped). */
const MAX_INLINE_IMAGE = 15 * 1024 * 1024;

/**
 * Replace the data: URLs of <img> elements in an HTML body by cid: links and
 * return the images as inline attachments (related parts) for Nodemailer.
 * Only base64 image types are taken: anything else in a data: URL is left
 * out of the message instead of being sent in an unknown form.
 * The same image used twice is attached once.
 * @param {string} html
 * @returns {{html: string, attachments: Array<object>}}
 */
function inlineDataImages(html) {
  const attachments = [];
  const seen = new Map();
  const out = String(html).replace(/(<img\b[^>]*?\bsrc\s*=\s*)(["'])data:([^;,"']*);base64,([^"']*)\2/gi,
    (match, prefix, quote, type, data) => {
      const mime = type.trim().toLowerCase();
      if (!/^image\/(png|jpe?g|gif|webp|bmp|svg\+xml)$/.test(mime)) return `${prefix}${quote}${quote}`;
      const content = Buffer.from(data.replace(/\s+/g, ''), 'base64');
      if (!content.length || content.length > MAX_INLINE_IMAGE) return `${prefix}${quote}${quote}`;
      const key = `${mime}:${data.length}:${data.slice(0, 64)}:${data.slice(-64)}`;
      let cid = seen.get(key);
      if (!cid) {
        cid = `${require('node:crypto').randomUUID()}@mailspace`;
        seen.set(key, cid);
        const ext = mime.split('/')[1].replace('jpeg', 'jpg').replace('svg+xml', 'svg');
        attachments.push({ cid, content, contentType: mime, filename: `image-${attachments.length + 1}.${ext}`, contentDisposition: 'inline' });
      }
      return `${prefix}${quote}cid:${cid}${quote}`;
    });
  return { html: out, attachments };
}

/**
 * Sender identities of an account: the account's own address first, then
 * the aliases from the account settings. Each: { id, name, email, signature }.
 */
function identitiesOf(account) {
  return [
    { id: '', name: account.name || '', email: account.email, signature: account.signature || '' },
    ...(account.identities || []).map((i) => ({ id: i.id, name: i.name || account.name || '', email: i.email, signature: i.signature || '' }))
  ];
}

/**
 * The identity a message is sent from. Only addresses configured for the
 * account can be chosen: the window cannot make MailSpace send from any
 * address it likes.
 */
function identityOf(account, id) {
  return identitiesOf(account).find((i) => i.id === (id || '')) || identitiesOf(account)[0];
}

/** Compile a message object into a MIME source (keeping Bcc for own copies). */
function compile(message) {
  return new MailComposer({ ...message, keepBcc: true }).compile().build();
}

/**
 * Sign / encrypt a compiled message as the user chose (mailcrypt.js). The
 * message object then carries the finished source for SMTP: Nodemailer
 * sends `raw` as it is, to the envelope's recipients (Bcc stays hidden).
 * @returns {Promise<{message:object, raw:Buffer}>}
 */
async function secure(accountId, message, raw, security, opts = {}) {
  if (!security?.sign && !security?.encrypt) return { message, raw };
  const recipients = recipientsOf(message).map((r) => r.address);
  const protectedRaw = await mailcrypt.protect(accountId, raw, security, recipients, opts);
  const from = message.from?.address || '';
  return {
    raw: protectedRaw,
    message: { ...message, raw: withoutBcc(protectedRaw), envelope: { from, to: recipients } }
  };
}

/** A message source without its Bcc header (what the recipients get). */
function withoutBcc(raw) {
  const text = Buffer.from(raw).toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  if (end < 0) return Buffer.from(raw);
  const head = text.slice(0, end).replace(/^Bcc:[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*\r?\n?/gim, '');
  return Buffer.from(head + text.slice(end), 'latin1');
}

/** Send a message; a saved draft of it is removed afterwards. */
async function sendMail(accountId, mail) {
  const { account, backend } = open(accountId);
  const built = buildMessage(account, mail);
  // Autocrypt: the own OpenPGP key goes along in a header, so recipients
  // with Thunderbird, K-9, Delta Chat ... can answer encrypted.
  const autocrypt = await mailcrypt.autocryptFor(accountId, built.from.address).catch(() => '');
  if (autocrypt) built.headers = { ...(built.headers || {}), Autocrypt: { prepared: true, value: autocrypt } };
  const { message, raw } = await secure(accountId, built, await compile(built), mail.security);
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
  // Remember the people one writes to in the address book (if wanted).
  if (store.getSettings().collectRecipients && !mail.noContacts) {
    try { contacts.collect(recipientsOf(message)); } catch { /* the address book must not break sending */ }
  }
}

/** Recipients of a message object (to, cc, bcc) as [{ name, address }]. */
function recipientsOf(message) {
  const out = [];
  for (const field of [message.to, message.cc, message.bcc]) {
    for (const part of [].concat(field || [])) {
      if (typeof part === 'object' && part?.address) { out.push({ name: part.name || '', address: part.address }); continue; }
      for (const a of require('nodemailer/lib/addressparser')(String(part || ''), { flatten: true })) {
        if (a.address) out.push({ name: a.name || '', address: a.address });
      }
    }
  }
  return out;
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
  // Whether the message is to be signed / encrypted is kept with the draft;
  // a draft of an encrypted message is itself encrypted (for the own key).
  if (mail.security?.sign || mail.security?.encrypt) {
    message.headers = { ...(message.headers || {}), 'X-MailSpace-Security': `sign=${mail.security.sign ? 1 : 0}; encrypt=${mail.security.encrypt ? 1 : 0}` };
  }
  let raw = await compile(message);
  if (mail.security?.encrypt) raw = (await secure(accountId, message, raw, { encrypt: true }, { draft: true })).raw;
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
/* Read receipts                                                       */
/* ------------------------------------------------------------------ */

/**
 * The address a read receipt would go to, or '' when none is asked for,
 * it was answered already, or the message is in the junk, sent or drafts
 * folder (a receipt there would confirm the address to a spammer, or
 * answer oneself).
 */
async function receiptRequest(accountId, folder, parsed) {
  const to = mdn.receiptAddress(parsed.headers?.get('disposition-notification-to'));
  if (!to || store.mdnHandled(accountId, parsed.messageId)) return '';
  const role = (await folderByRole(accountId, 'junk').catch(() => null))?.path === folder ? 'junk'
    : ((knownFolders.get(accountId)?.folders || []).find((f) => f.path === folder)?.role || '');
  if (['junk', 'sent', 'drafts'].includes(role)) return '';
  const account = store.getAccount(accountId);
  if (identitiesOf(account).some((i) => i.email.toLowerCase() === to.toLowerCase())) return '';
  return to;
}

/**
 * Answer the read receipt request of a message.
 * @param {boolean} send true: send the receipt; false: refuse (never ask again)
 * @param {{text:string, subjectPrefix:string}} texts in the user's language
 */
async function answerReceipt(accountId, folder, uid, send, texts = {}) {
  const raw = await rawMessage(accountId, folder, uid);
  const parsed = await simpleParser(raw);
  const to = mdn.receiptAddress(parsed.headers?.get('disposition-notification-to'));
  const { account, backend } = open(accountId);
  if (send && to) {
    // From the identity the message was addressed to (alias), else the account.
    const addressed = [...(parsed.to?.value || []), ...(parsed.cc?.value || [])].map((a) => String(a.address || '').toLowerCase());
    const from = identitiesOf(account).find((i) => addressed.includes(i.email.toLowerCase())) || identitiesOf(account)[0];
    const receipt = mdn.buildReceipt({
      from: { name: from.name, address: from.email }, to,
      original: { subject: parsed.subject || '', messageId: parsed.messageId || '', headerText: mdn.headerBlock(raw) },
      text: String(texts.text || 'The message was displayed.'), subjectPrefix: String(texts.subjectPrefix || 'Read:')
    });
    try {
      // sentFolder null: a receipt is not filed as sent mail.
      await backend.send(account, { raw: receipt.raw, envelope: receipt.envelope }, receipt.raw, null);
    } catch (err) {
      if (account.authType === 'oauth2') oauth.invalidate(accountId);
      throw explain(err, account);
    }
  }
  store.setMdnHandled(accountId, parsed.messageId);
  await backend.setFlags(account, folder, uid, { mdnSent: true }).catch(() => {});
  return true;
}

/* ------------------------------------------------------------------ */
/* Rules and blocked senders                                           */
/* ------------------------------------------------------------------ */

/** The operations rules.apply() carries out, for one account and folder. */
function ruleOps(accountId, folder) {
  return {
    move: (uid, target) => moveMessage(accountId, folder, uid, target),
    flags: (uid, flags) => setFlags(accountId, folder, uid, flags),
    tag: (uid, tag) => setTags(accountId, folder, uid, [{ name: tag.name || tag.keyword, keyword: tag.keyword }], []),
    trash: (uid) => deleteMessage(accountId, folder, uid),
    junk: (uid, msg) => markSpam(accountId, folder, uid, { messageId: msg.messageId })
  };
}

/**
 * Run the rules on new messages of the inbox listing `res` (first page);
 * messages that leave the inbox are taken out of the listing.
 * @param {boolean} [all] run on every listed message, also those checked before
 */
async function runRulesOn(account, folder, res, all = false) {
  const inbox = await folderByRole(account.id, 'inbox').catch(() => null);
  if ((inbox?.path || 'INBOX') !== folder) return 0;
  const settings = store.getSettings();
  const seen = store.getRuleSeen(account.id);
  const config = { rules: settings.rules, blocked: settings.blockedSenders, tags: settings.tags };
  const result = await rules.apply(account.id, folder, res.messages, config, ruleOps(account.id, folder), { seen, all });
  if (result.checked.length || !seen) store.addRuleSeen(account.id, result.checked);
  if (result.removed.size) {
    res.messages = res.messages.filter((m) => !result.removed.has(String(m.uid)));
    res.total = Math.max(0, res.total - result.removed.size);
  }
  return result.changed;
}

/**
 * "Apply rules now": run the rules on the messages in the inbox (first
 * page), including those that were checked before.
 * @returns {Promise<number>} number of messages a rule changed
 */
async function applyRules(accountId) {
  const { account, backend } = open(accountId);
  const inbox = (await folderByRole(accountId, 'inbox'))?.path || 'INBOX';
  const res = await backend.listMessages(account, inbox, 0, '', { pageSize: pageSizeOf(account) });
  return runRulesOn(account, inbox, res, true);
}

/* ------------------------------------------------------------------ */
/* Smart mailboxes                                                     */
/* ------------------------------------------------------------------ */

const SMART_KINDS = ['unread', 'flagged', 'today', 'attachments', 'tag'];
/** Roles of folders a smart mailbox leaves out. */
const SMART_SKIP = new Set(['trash', 'junk', 'drafts', 'sent', 'snoozed']);

/** Does a summary belong in a smart mailbox? (POP3 accounts, see smartList) */
function smartMatch(kind, m, since, tag) {
  if (kind === 'tag') {
    const want = [tag?.keyword, tag?.name].filter(Boolean).map((x) => String(x).toLowerCase());
    return (m.tags || []).some((x) => want.includes(String(x).toLowerCase()));
  }
  if (kind === 'unread') return !m.seen;
  if (kind === 'flagged') return !!m.flagged;
  if (kind === 'today') return m.date >= since;
  return !!m.hasAttachments;
}

/**
 * Messages of a smart mailbox ("Unread", "Flagged", "Today", "With
 * attachments") over several accounts, newest first. Messages in the trash,
 * junk, drafts, sent and snooze folders are left out. Cached accounts are
 * answered from the cache (cache.js smartList), POP3 accounts from their
 * local store.
 * @param {string[]} accountIds
 * @param {string} kind one of SMART_KINDS
 * @param {string} [since] ISO time of the start of "today" (the window's time zone)
 * @param {{name:string, keyword:string}} [tag] for kind 'tag': the tag to look for
 */
async function smartList(accountIds, kind, since = '', tag = null) {
  if (!SMART_KINDS.includes(kind)) return [];
  const cachedAccounts = [];
  const results = [];
  for (const id of accountIds) {
    let account;
    try { account = store.getAccount(id); } catch { continue; }
    const folders = knownFolders.get(id)?.folders || await cached('getFolders', [id], []) || [];
    const exclude = folders.filter((f) => SMART_SKIP.has(f.role)).map((f) => f.path);
    if (backendName(account) === 'pop3') {
      const backend = backendFor(account);
      for (const f of await backend.listFolders(account).catch(() => [])) {
        if (SMART_SKIP.has(f.role) || exclude.includes(f.path)) continue;
        const { messages } = await backend.listMessages(account, f.path, 0, '', { pageSize: 'all' });
        for (const m of messages) if (smartMatch(kind, m, since, tag)) results.push({ ...m, accountId: id, folder: f.path });
      }
    } else if (cacheOn(account)) {
      cachedAccounts.push({ id, exclude });
    }
  }
  if (cachedAccounts.length) results.push(...await cached('smartList', [cachedAccounts, kind, { since, tag }], []));
  return results.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 500);
}

/* ------------------------------------------------------------------ */
/* History of a contact                                                */
/* ------------------------------------------------------------------ */

/** Folders the history leaves out (deleted and junk messages). */
const HISTORY_SKIP = new Set(['trash', 'junk']);

/**
 * All messages from and to a person over all accounts, from the local
 * cache (and the local store of POP3 accounts), newest first. A message
 * kept in two folders (Gmail labels, "All Mail") is listed once.
 * @param {string[]} accountIds
 * @param {string[]} addresses the contact's e-mail addresses
 * @returns {Promise<{messages: object[], last: string, received: number, sent: number, total: number}>}
 *          messages carry `incoming` (true: from the person); `last` is
 *          the date of the newest message; counts are over all found
 */
async function contactHistory(accountIds, addresses) {
  const wanted = new Set((addresses || []).map((a) => String(a || '').trim().toLowerCase()).filter((a) => a.includes('@')));
  const empty = { messages: [], last: '', received: 0, sent: 0, total: 0 };
  if (!wanted.size) return empty;
  const found = [];
  const cachedAccounts = [];
  for (const id of accountIds || []) {
    let account;
    try { account = store.getAccount(id); } catch { continue; }
    const folders = knownFolders.get(id)?.folders || await cached('getFolders', [id], []) || [];
    const exclude = folders.filter((f) => HISTORY_SKIP.has(f.role)).map((f) => f.path);
    if (backendName(account) === 'pop3') {
      const backend = backendFor(account);
      for (const f of await backend.listFolders(account).catch(() => [])) {
        if (HISTORY_SKIP.has(f.role)) continue;
        const { messages } = await backend.listMessages(account, f.path, 0, '', { pageSize: 'all' }).catch(() => ({ messages: [] }));
        for (const m of messages) {
          const people = [m.from?.address, ...(m.to || []).map((x) => x.address)].map((x) => String(x || '').toLowerCase());
          if (people.some((x) => wanted.has(x))) found.push({ ...m, accountId: id, folder: f.path });
        }
      }
    } else if (cacheOn(account)) {
      cachedAccounts.push({ id, exclude });
    }
  }
  if (cachedAccounts.length) found.push(...await cached('contactHistory', [cachedAccounts, [...wanted], { limit: 1000 }], []));
  // Newest first; the same message in several folders only once.
  found.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const seen = new Set();
  const messages = [];
  for (const m of found) {
    const key = m.messageId ? `${m.accountId}|${m.messageId}` : `${m.accountId}|${m.folder}|${JSON.stringify(m.uid)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    messages.push({ ...m, incoming: wanted.has(String(m.from?.address || '').toLowerCase()) });
  }
  const received = messages.filter((m) => m.incoming).length;
  return { messages: messages.slice(0, 300), last: messages[0]?.date || '', received, sent: messages.length - received, total: messages.length };
}

/* ------------------------------------------------------------------ */
/* Cleaning up and storage space                                       */
/* ------------------------------------------------------------------ */

/**
 * Empty the trash and junk folders of old messages, as configured for the
 * account (account.cleanup = { trash: days, junk: days }; 0 = never).
 * @returns {Promise<number>} number of deleted messages
 */
async function cleanup(accountId) {
  const { account, backend } = open(accountId);
  const days = account.cleanup || {};
  let count = 0;
  for (const role of ['trash', 'junk']) {
    if (!(days[role] > 0)) continue;
    const folder = await folderByRole(accountId, role).catch(() => null);
    if (!folder) continue;
    count += await backend.purgeOlder(account, folder.path, days[role]);
    // The cache learns about the removed messages with the next listing;
    // until then the folder's cached listing is dropped.
    await cached('removeFolder', [accountId, folder.path]);
  }
  return count;
}

/**
 * "Empty trash": delete every message of the account's trash folder
 * permanently. Only the folder with the trash role (or the fixed trash of
 * the Gmail/Graph APIs) can be emptied this way, so a wrong folder name
 * from the window can never wipe another folder.
 * @returns {Promise<number>} number of deleted messages
 */
async function emptyTrash(accountId, folder) {
  const { account, backend } = open(accountId);
  const trash = await folderByRole(accountId, 'trash').catch(() => null) || (backend.TRASH ? { path: backend.TRASH } : null);
  if (!trash || trash.path !== folder) {
    throw Object.assign(new Error('Only the trash folder can be emptied.'), { code: 'NOT_TRASH', explained: true });
  }
  const count = await backend.purgeOlder(account, trash.path, 0);
  // The cached listing of the folder is dropped; it is rebuilt (empty) on
  // the next listing.
  await cached('removeFolder', [accountId, trash.path]);
  return count;
}

/** Storage used on the server: { used, limit } in bytes, or null. */
async function quota(accountId) {
  const { account, backend } = open(accountId);
  return backend.quota(account);
}

/* ------------------------------------------------------------------ */
/* Address book helpers                                                */
/* ------------------------------------------------------------------ */

/**
 * People one wrote to, from the newest messages of the "Sent" folder.
 * @returns {Promise<Array<{name:string, address:string}>>}
 */
async function sentRecipients(accountId, max = 2000) {
  const { account, backend } = open(accountId);
  const sent = await folderByRole(accountId, 'sent');
  if (!sent) return [];
  const out = new Map();
  for (let page = 0, count = 0; count < max; page++) {
    const { messages } = await backend.listMessages(account, sent.path, page, '', { pageSize: 200 });
    if (!messages.length) break;
    count += messages.length;
    for (const m of messages) {
      for (const a of [].concat(m.to || [])) if (a?.address && !out.has(a.address.toLowerCase())) out.set(a.address.toLowerCase(), { name: a.name || '', address: a.address });
    }
    if (messages.length < 200) break;
  }
  return [...out.values()];
}

/** Store a raw message in a folder (address book synchronisation). */
async function appendRaw(accountId, folder, raw) {
  const { account, backend } = open(accountId);
  return backend.append(account, folder, raw, { seen: true });
}

/** Delete a message permanently (address book synchronisation). */
async function expungeRaw(accountId, folder, uid) {
  const { account, backend } = open(accountId);
  return expungeMessage(account, backend, folder, uid);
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
  await cached('removeFolder', [accountId, folder]);
  knownFolders.delete(accountId);
  return target;
}

async function deleteFolder(accountId, folder) {
  const { account, backend } = open(accountId);
  await backend.deleteFolder(account, folder);
  await cached('removeFolder', [accountId, folder]);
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

/** Set by cancelExport(): the running export stops after the current message. */
let exportCancelled = false;

/** Stop a running export after the current message; the unfinished file is removed. */
function cancelExport() {
  exportCancelled = true;
  return true;
}

/**
 * Copy every message of one folder into an open export.
 * @param {object} ctx { impex, handle, pstFolder, done, progress, total }
 */
async function exportMessages(accountId, folder, ctx) {
  let count = 0;
  for (let page = 0; ; page++) {
    const { total, messages } = await listMessages(accountId, folder, page);
    if (page === 0) ctx.total += total;
    count += messages.length;
    for (const m of messages) {
      if (exportCancelled) throw Object.assign(new Error('Export cancelled'), { code: 'CANCELLED' });
      const raw = await rawMessage(accountId, folder, m.uid);
      const flags = { seen: !!m.seen, flagged: !!m.flagged, answered: !!m.answered, draft: !!m.draft };
      await ctx.impex.call('exportWrite', ctx.handle, [{ raw, from: m.from?.address, date: m.date, flags }], ctx.pstFolder);
      ctx.progress(++ctx.done, ctx.total);
    }
    if (!messages.length || count >= total) break;
  }
}

/**
 * Export a folder into an mbox file or an Outlook data file (.pst). The
 * messages come from the account's process (or the cache); the file is
 * written by the import/export process.
 * @param {(done:number, total:number) => void} [progress]
 * @param {{ format?: 'mbox'|'pst', name?: string }} [options] name: folder name shown in the PST
 * @returns {Promise<number>} number of exported messages
 */
async function exportFolder(accountId, folder, file, progress = () => {}, options = {}) {
  const impex = host.impex();
  const pst = options.format === 'pst';
  const name = options.name || folder;
  exportCancelled = false;
  const handle = await impex.call('exportOpen', file, { format: pst ? 'pst' : 'mbox', storeName: name });
  const ctx = { impex, handle, pstFolder: null, done: 0, total: 0, progress };
  let ok = false;
  try {
    if (pst) ctx.pstFolder = await impex.call('exportFolder', handle, null, name);
    await exportMessages(accountId, folder, ctx);
    ok = true;
  } finally {
    await impex.call('exportClose', handle, !ok).catch(() => {});
  }
  return ctx.done;
}

/**
 * Export every folder of an account, keeping the folder structure:
 *  - pst: one Outlook data file; the folders sit in a top folder named
 *    after the account.
 *  - mbox: a directory with one .mbox file per folder; subfolders go
 *    into a directory with the parent's name ("Inbox.mbox", "Inbox/Work.mbox").
 * @param {string} target the .pst file, or the directory for mbox files
 * @returns {Promise<{count:number, folders:number}>}
 */
async function exportAccount(accountId, target, progress = () => {}, options = {}) {
  const { account } = open(accountId);
  const label = options.name || account.name || account.email || 'MailSpace';
  const folders = await listFolders(accountId);
  const impex = host.impex();
  const pst = options.format === 'pst';
  exportCancelled = false;
  const ctx = { impex, handle: null, pstFolder: null, done: 0, total: 0, progress };
  /* The names along a folder's path ("INBOX/Work" -> ["INBOX", "Work"]). */
  const segments = (f) => (f.delimiter ? f.path.split(f.delimiter) : [f.path]).filter(Boolean);
  const nameOf = new Map(folders.map((f) => [segments(f).join('\u0000'), f.name]));
  let ok = false;
  if (pst) {
    ctx.handle = await impex.call('exportOpen', target, { format: 'pst', storeName: label });
    try {
      const top = await impex.call('exportFolder', ctx.handle, null, label);
      const ids = new Map();
      /* A PST folder for each path, creating missing parents (folders that
       * cannot hold messages are not listed, but their children are). */
      const folderFor = async (parts) => {
        const key = parts.join('\u0000');
        if (!ids.has(key)) {
          const parent = parts.length > 1 ? await folderFor(parts.slice(0, -1)) : top;
          ids.set(key, await impex.call('exportFolder', ctx.handle, parent, nameOf.get(key) || parts[parts.length - 1]));
        }
        return ids.get(key);
      };
      for (const f of folders) {
        ctx.pstFolder = await folderFor(segments(f));
        await exportMessages(accountId, f.path, ctx);
      }
      ok = true;
    } finally {
      await impex.call('exportClose', ctx.handle, !ok).catch(() => {});
    }
  } else {
    const dir = path.join(target, safeFileName(label, 'MailSpace'));
    fs.mkdirSync(dir, { recursive: true });
    for (const f of folders) {
      const parts = segments(f).map((p) => safeFileName(p, 'folder'));
      const file = path.join(dir, ...parts.slice(0, -1), `${parts[parts.length - 1]}.mbox`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      ctx.handle = await impex.call('exportOpen', file, { format: 'mbox' });
      ok = false;
      try {
        await exportMessages(accountId, f.path, ctx);
        ok = true;
      } finally {
        await impex.call('exportClose', ctx.handle, !ok).catch(() => {});
      }
    }
  }
  return { count: ctx.done, folders: folders.length };
}

/**
 * Import messages from files or folders (.eml, .emlx, mbox, Apple Mail
 * export folders) into a folder of an account. The import/export process
 * reads the files; the messages are handed over in small portions and
 * uploaded by the account's process.
 * @returns {Promise<number>} number of imported messages
 */
async function importFiles(accountId, folder, files, progress = () => {}) {
  const { account, backend } = open(accountId);
  const impex = host.impex();
  const { handle, count: total } = await impex.call('importOpen', files);
  let count = 0;
  try {
    for (;;) {
      const raws = await impex.call('importNext', handle);
      if (!raws.length) break;
      for (const raw of raws) {
        await backend.append(account, folder, raw, { seen: true });
        progress(++count, total);
      }
    }
  } finally {
    await impex.call('importClose', handle).catch(() => {});
  }
  return count;
}

/* ------------------------------------------------------------------ */
/* Outlook data files (.pst / .ost)                                    */
/* ------------------------------------------------------------------ */

/**
 * Open an Outlook data file in the import/export process (see pst.js).
 * @returns {Promise<{handle: number, name: string, folders: Array<{id, path, count}>, contacts: number}>}
 */
function pstOpen(file) {
  return host.impex().call('pstOpen', file);
}

function pstClose(handle) {
  return host.impex().call('pstClose', handle).catch(() => false);
}

/**
 * Import an opened Outlook data file into an account: the chosen folders
 * are created below a new folder (`plan.target`, e.g. "Outlook import")
 * with the same tree, the messages are uploaded with their state (read,
 * flagged, answered) and date, the contacts go into the address book.
 * Folders that already exist are used again and messages already in them
 * (same Message-ID) are skipped, so an interrupted import can simply be
 * started once more.
 * @param {number} handle from pstOpen
 * @param {string} accountId
 * @param {{target: string, folders: Array<{id: string, path: string[], count: number}>, contacts: boolean}} plan
 * @param {(done: number, total: number, folder: string) => void} progress
 * @param {() => boolean} cancelled asked between messages
 * @returns {Promise<{messages: number, duplicates: number, failed: number, contacts: number, cancelled: boolean}>}
 */
async function importPst(handle, accountId, plan, progress = () => {}, cancelled = () => false) {
  const { account, backend } = open(accountId);
  const impex = host.impex();
  const result = { messages: 0, duplicates: 0, failed: 0, contacts: 0, cancelled: false };
  const chosen = (plan.folders || []).filter((f) => Array.isArray(f.path) && f.path.length && f.path.every((n) => typeof n === 'string' && n.trim()));
  const total = chosen.reduce((n, f) => n + (Number(f.count) || 0), 0);

  // Folders: created on demand, existing ones are used again.
  let folders = await backend.listFolders(account);
  const created = new Map();
  const ensure = async (names) => {
    const key = names.join('\u0000');
    if (created.has(key)) return created.get(key);
    const parent = names.length > 1 ? await ensure(names.slice(0, -1)) : '';
    const name = names[names.length - 1].replace(/[/\\]/g, '-').trim().slice(0, 200) || '?';
    let p = pst.childFolder(folders, parent, name);
    if (!p) {
      try {
        p = await backend.createFolder(account, parent, name);
      } catch (err) {
        // Created in the meantime, or the server reports "exists".
        folders = await backend.listFolders(account);
        p = pst.childFolder(folders, parent, name);
        if (!p) throw err;
      }
      folders = await backend.listFolders(account);
    }
    created.set(key, p);
    return p;
  };
  const top = String(plan.target || '').replace(/[/\\]/g, '-').trim().slice(0, 200) || 'Outlook';
  await ensure([top]);

  let done = 0;
  for (const f of chosen) {
    if (cancelled()) { result.cancelled = true; break; }
    const target = await ensure([top, ...f.path]);
    // Message-IDs already in the folder (an earlier, interrupted import).
    const known = new Set();
    try {
      const listing = await backend.listMessages(account, target, 0, '', { pageSize: 'all' });
      for (const m of listing.messages) if (m.messageId) known.add(m.messageId);
    } catch { /* an empty or new folder */ }
    let skippedBefore = 0;
    for (;;) {
      if (cancelled()) { result.cancelled = true; break; }
      const { messages, skipped } = await impex.call('pstNext', handle, f.id, 20);
      result.failed += skipped - skippedBefore;
      skippedBefore = skipped;
      if (!messages.length) break;
      for (const m of messages) {
        done++;
        if (m.messageId && known.has(m.messageId)) {
          result.duplicates++;
        } else {
          try {
            await backend.append(account, target, Buffer.from(m.raw), m.flags || {});
            result.messages++;
            if (m.messageId) known.add(m.messageId);
          } catch (err) {
            if (isOffline(err)) throw err;
            result.failed++;
          }
        }
        progress(Math.min(done, total), total, f.path[f.path.length - 1]);
      }
    }
  }
  if (plan.contacts && !result.cancelled) {
    const list = await impex.call('pstContacts', handle);
    if (list.length) {
      const r = contacts.importContacts(list);
      result.contacts = (r?.added || 0) + (r?.updated || 0);
    }
  }
  return result;
}

/** Thunderbird profile folders on this computer (read by the import/export process). */
function thunderbirdProfiles() {
  return host.impex().call('thunderbirdProfiles');
}

/** Account settings found in a Thunderbird profile (no passwords). */
function thunderbirdAccounts(profilePath) {
  return host.impex().call('thunderbirdAccounts', profilePath);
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

/**
 * Close the connections of an account (e.g. after editing it). A process
 * that is not running has no connections - none is started for this.
 */
async function disconnect(accountId) {
  const worker = host.account(accountId);
  if (worker.running) await worker.call('closeAll', accountId).catch(() => {});
}

/**
 * Remove the local data of an account (POP3 store and message cache) and
 * end its process (the account was removed).
 */
async function purgeLocal(accountId) {
  await host.account(accountId).call('purgeLocal', accountId).catch(() => {});
  host.stopAccount(accountId);
  await cached('purge', [accountId]);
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
  listFolders, listMessages, getMessage, getAttachment, extractAttachments, attachmentList, saveAttachmentsTo, setFlags, setTags, cleanKeyword, moveMessage,
  deleteMessage, findByMessageId, sendMail, unsubscribeFrom, saveDraft, deleteDraft, createFolder, renameFolder,
  deleteFolder, ensureFolder, exportFolder, exportAccount, cancelExport, importFiles, testAccount, markSpam, unmarkSpam,
  restoreMessage, answerReceipt, applyRules, cleanup, emptyTrash, quota, sentRecipients, appendRaw, expungeRaw, rawMessage
};
for (const [k, fn] of Object.entries(api)) api[k] = robust(fn);

module.exports = {
  ...api, disconnect, purgeLocal, explain, SNOOZE_FOLDER,
  pstOpen, pstClose, importPst, setOfflineFolder, offlineStatus,
  events, cachedFolders, cachedList, searchAll, cacheStats, clearCache, accountChanged, prefetchDone,
  thunderbirdProfiles, thunderbirdAccounts, smartList, contactHistory, identitiesOf, SMART_KINDS, buildMessage, inlineDataImages, freeName,
  registerFile, FILE_ACCOUNT
};
