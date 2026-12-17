'use strict';
/**
 * IMAP backend (Gmail, Outlook.com, Exchange, iCloud and any IMAP server).
 *
 * Every backend in this folder implements the same interface, so that
 * mail.js can treat them alike:
 *
 *   name                                         -> 'imap' | 'pop3' | 'graph' | 'gmail' | 'jmap'
 *   listFolders(account)                         -> [{ path, name, role, unseen, depth }]
 *   listMessages(account, folder, page, query, { pageSize })
 *                                                -> { total, messages: [summary] }
 *                                                   (pageSize: see paging.js, 'all' = one page)
 *   rawMessage(account, folder, uid)             -> Buffer (RFC 822 source)
 *   setFlags(account, folder, uid, flags)        -> flags: { seen?, flagged?, answered? }
 *   moveMessage(account, folder, uid, target)
 *   expunge(account, folder, uid)                -> delete permanently
 *   append(account, folder, raw, flags)          -> { uid } (uid may be null)
 *   findByMessageId(account, folder, messageId)  -> uid | null
 *   createFolder(account, parent, name) / renameFolder(account, path, name) / deleteFolder(account, path)
 *   send(account, message, raw, sentFolder)      -> deliver a message (and file it in
 *                                                   sentFolder when the server does not)
 *   purgeOlder(account, folder, days)            -> delete messages older than `days`
 *                                                   permanently (0 = all, "Empty trash");
 *                                                   returns how many
 *   quota(account)                               -> { used, limit } in bytes, or null
 *   test(account)                                -> throws when the account does not work
 *   close(accountId)                             -> drop cached connections
 *   rawMany(account, folder, uids, onMessage)    -> optional: bulk download for the cache
 *   changes(account, cursor)                     -> Graph/Gmail/JMAP only: cheap change check (watch.js)
 *   purge(accountId)                             -> POP3 only: remove the local store
 *
 * The backends run in a separate process per account (see
 * workers/account-service.js); OAuth tokens and the user data directory
 * come through env.js.
 *
 * A "summary" is { uid, subject, from, to, date, seen, flagged, answered,
 * size, hasAttachments, priority ('high' | 'low' | ''), messageId,
 * inReplyTo, threadId } (hasAttachments and priority: see msginfo.js).
 * `uid` is a number for IMAP and POP3 and a string id for the Graph and
 * Gmail APIs and JMAP.
 */
const { ImapFlow } = require('imapflow');
const smtp = require('./smtp');
const { authFor } = require('./auth');
const env = require('./env');
const { pageSize, pageRange } = require('./paging');
const { PRIORITY_HEADERS, priorityOf, headerLookup, structureHasAttachments } = require('./msginfo');
const SearchQuery = require('../../shared/search-query');

/** Uids per FETCH command when a page is large. */
const FETCH_CHUNK = 500;

/** Open IMAP connections, keyed by account id. */
const pool = new Map();

/**
 * Create (but do not connect) an ImapFlow client for an account.
 * @param {object} [extra] additional ImapFlow options
 */
async function createClient(account, extra = {}) {
  return new ImapFlow({
    ...extra,
    host: account.incoming.host,
    port: Number(account.incoming.port),
    secure: !!account.incoming.secure,
    auth: await authFor(account),
    // Give up on unreachable servers after 20 s instead of 90 s, so that
    // MailSpace switches to the local cache quickly when offline.
    connectionTimeout: 20 * 1000,
    greetingTimeout: 15 * 1000,
    logger: false,               // never log message content or credentials
    emitLogs: false
  });
}

/** A pooled connection unused for longer than this is checked before use. */
const IDLE_CHECK = 30 * 1000;
/**
 * How long the check (NOOP) may take before the connection counts as dead.
 * Generous: on a slow or mobile connection a NOOP can take several seconds.
 */
const CHECK_TIMEOUT = 30 * 1000;

/** Reject when a promise takes longer than `ms`. */
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('Connection timed out'), { code: 'ETIMEDOUT' })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Return a connected ImapFlow client for an account (re-using it).
 * After a network change (Wi-Fi off, sleep, VPN) a kept connection can look
 * usable while nothing arrives any more, and every command would hang. So a
 * connection that was idle for a while must answer a NOOP quickly;
 * otherwise it is dropped and a new one is opened, which fails at once when
 * there is no network (MailSpace then shows the local cache).
 */
async function connection(account) {
  const existing = pool.get(account.id);
  if (existing && existing.usable) {
    // `lastUse` is only updated when a command has completed, so a hung
    // connection is checked even while the user keeps clicking.
    if (Date.now() - (existing.lastUse || 0) < IDLE_CHECK) return existing;
    try {
      await withTimeout(existing.noop(), CHECK_TIMEOUT);
      existing.lastUse = Date.now();
      return existing;
    } catch {
      pool.delete(account.id);
      try { existing.close(); } catch { /* already closed */ }
    }
  }
  const client = await createClient(account);
  client.on('error', () => pool.delete(account.id));
  client.on('close', () => pool.delete(account.id));
  try {
    await client.connect();
  } catch (err) {
    // An expired or revoked access token: drop it so the next attempt
    // fetches a fresh one with the refresh token.
    if (account.authType === 'oauth2') await env.invalidate(account.id);
    throw err;
  }
  client.lastUse = Date.now();
  pool.set(account.id, client);
  return client;
}

/** Drop a connection from the pool and close it (its pending commands fail). */
function drop(accountId, client) {
  if (pool.get(accountId) === client) pool.delete(accountId);
  try { client.close(); } catch { /* already closed */ }
}

/*
 * Time limits. They only catch connections that hang (no answer at all) -
 * they must never cut off work that is merely slow (bad mobile connection,
 * large mailbox, big attachment):
 *  - COMMAND_TIMEOUT: a normal command (list, flags, move, delete, ...).
 *  - SEARCH_TIMEOUT: a full-text search, which the server may need long for.
 *  - IDLE_TIMEOUT: a download is cancelled only when NO data arrived for
 *    this long; there is no limit for the whole download.
 *  - Uploads (APPEND) get a limit that grows with the size of the message
 *    (UPLOAD_MIN_RATE bytes per second, at least COMMAND_TIMEOUT).
 */
const COMMAND_TIMEOUT = 60 * 1000;
const SEARCH_TIMEOUT = 180 * 1000;
const IDLE_TIMEOUT = 60 * 1000;
const UPLOAD_MIN_RATE = 10 * 1024;

/**
 * Run a reading operation; when its connection hung (ETIMEDOUT) or was
 * closed meanwhile (NoConnection, e.g. replaced because another command
 * hung), try once more on a new connection. Only for reading: a change
 * could otherwise be applied twice.
 */
async function readRetry(op) {
  try {
    return await op();
  } catch (err) {
    if (err.code === 'ETIMEDOUT' || err.code === 'NoConnection') return op();
    throw err;
  }
}

/** Run a command outside a mailbox lock with a time limit (see withBox). */
async function limited(account, client, promise, timeout = COMMAND_TIMEOUT) {
  try {
    return await withTimeout(promise, timeout);
  } catch (err) {
    if (err.code === 'ETIMEDOUT') drop(account.id, client);
    throw err;
  } finally {
    client.lastUse = Date.now();
  }
}

/**
 * Run `fn` with the given mailbox selected (and locked against other calls).
 *
 * A command that hangs (the server or the network stopped answering) would
 * keep the mailbox lock forever. So the command is limited in time
 * (`timeout`, 0 = the caller watches it itself, see rawMessage): the
 * connection is then replaced and the call fails with ETIMEDOUT (mail.js
 * uses the local cache, reads are tried once more).
 *
 * Waiting for the lock has no limit of its own: the holder is limited
 * itself, and when its connection is dropped ImapFlow rejects every waiting
 * lock request ("NoConnection"). A slow but working command of another
 * call is therefore never cut off just because this one waits. The waiting
 * call was never sent, so it is safely tried again on a new connection.
 * @param {{timeout?: number, retry?: boolean}} [opts]
 */
async function withBox(account, folder, fn, { timeout = COMMAND_TIMEOUT, retry = true } = {}) {
  const client = await connection(account);
  let lock;
  try {
    lock = await client.getMailboxLock(folder);
  } catch (err) {
    if (retry && err.code === 'NoConnection') return withBox(account, folder, fn, { timeout, retry: false });
    throw err;
  }
  try {
    return await (timeout ? withTimeout(fn(client), timeout) : fn(client));
  } catch (err) {
    if (err.code === 'ETIMEDOUT') drop(account.id, client);
    throw err;
  } finally {
    lock.release();
    client.lastUse = Date.now();
  }
}

/** Map special-use flags to a stable role name the UI can use for icons. */
function roleOf(box) {
  const map = { '\\Inbox': 'inbox', '\\Sent': 'sent', '\\Drafts': 'drafts', '\\Trash': 'trash',
    '\\Junk': 'junk', '\\Archive': 'archive', '\\Flagged': 'flagged', '\\All': 'all' };
  if (box.path.toUpperCase() === 'INBOX') return 'inbox';
  return map[box.specialUse] || 'folder';
}

/** Convert an ImapFlow message into the common summary format. */
function summary(msg) {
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
    size: msg.size || 0,
    // Paper clip and priority mark in the list (see msginfo.js).
    hasAttachments: structureHasAttachments(msg.bodyStructure),
    priority: priorityOf(headerLookup(msg.headers)),
    messageId: env.messageId || '',
    inReplyTo: env.inReplyTo || '',
    threadId: msg.threadId || '',         // only set by servers with OBJECTID/X-GM-EXT
    // Tags: IMAP keywords (Thunderbird's $label1… and own words) and, on
    // Gmail, its labels (X-GM-LABELS). The window shows those it knows.
    tags: tagsOf(msg)
  };
}

/**
 * Keywords and Gmail labels of a fetched message (no system flags such
 * as \Seen or Gmail's \Important).
 */
function tagsOf(msg) {
  const out = [];
  for (const f of msg.flags || []) if (!String(f).startsWith('\\')) out.push(String(f));
  for (const l of msg.labels || []) if (!String(l).startsWith('\\')) out.push(String(l));
  return out;
}

async function listFolders(account) {
  const boxes = await readRetry(async () => {
    const client = await connection(account);
    return limited(account, client, client.list({ statusQuery: { unseen: true } }));
  });
  return boxes
    .filter((b) => !b.flags?.has('\\Noselect'))
    .map((b) => ({
      path: b.path, name: b.name, role: roleOf(b), unseen: b.status?.unseen || 0,
      delimiter: b.delimiter, depth: b.delimiter ? b.path.split(b.delimiter).length - 1 : 0
    }));
}

/**
 * One page of a folder, newest first.
 * @param {{pageSize?: number|'all'}} [opts] messages per page (see paging.js)
 */
async function listMessages(account, folder, page = 0, query = '', opts = {}) {
  const [start, end] = pageRange(page, pageSize(opts));
  return readRetry(() => withBox(account, folder, async (client) => {
    // NOOP collects the server's pending updates for the open mailbox (new
    // messages announced by EXISTS). Without it a cached connection may still
    // believe the mailbox is empty and answer without asking the server.
    if (page === 0) await client.noop();
    // The search text may use operators (from:, is:unread, after:, …;
    // see shared/search-query.js); plain words are looked for in the
    // subject, sender, recipients and text.
    let uids = query
      ? await client.search(SearchQuery.toImap(SearchQuery.parse(query)), { uid: true })
      : await client.search({ all: true }, { uid: true });
    uids = (uids || []).sort((a, b) => b - a);
    const slice = uids.slice(start, end);
    const messages = [];
    // The MIME structure (no content) shows whether files are attached;
    // a few header lines carry the priority.
    const fields = { envelope: true, flags: true, size: true, internalDate: true, threadId: true, bodyStructure: true, headers: PRIORITY_HEADERS,
      // Gmail: its labels serve as tags (see setTags).
      labels: client.capabilities.has('X-GM-EXT-1') };
    // Large pages ("all") are fetched in parts: a FETCH command listing
    // thousands of uids could exceed the line length servers accept.
    for (let i = 0; i < slice.length; i += FETCH_CHUNK) {
      for await (const msg of client.fetch(slice.slice(i, i + FETCH_CHUNK), fields, { uid: true })) messages.push(summary(msg));
    }
    messages.sort((a, b) => b.uid - a.uid);
    // UIDVALIDITY: uids are only valid together with it (see cache.js).
    const validity = client.mailbox?.uidValidity != null ? String(client.mailbox.uidValidity) : null;
    return { total: uids.length, messages, validity };
  }, { timeout: query ? SEARCH_TIMEOUT : COMMAND_TIMEOUT }));
}

/**
 * Download several message sources in one FETCH for the offline cache. A
 * separate, read-only (EXAMINE) connection is used, so background downloads
 * neither wait for nor delay what the user does, and never mark messages
 * as read.
 * @param {(uid:number, raw:Buffer) => Promise<void>|void} onMessage
 */
async function rawMany(account, folder, uids, onMessage) {
  if (!uids.length) return;
  const client = await createClient(account);
  client.on('error', () => {});
  try {
    await client.connect();
    await client.mailboxOpen(folder, { readOnly: true });
    const received = [];
    for await (const msg of client.fetch(uids.map(Number), { source: true }, { uid: true })) {
      if (msg.source) received.push([msg.uid, msg.source]);
    }
    for (const [uid, raw] of received) await onMessage(uid, raw);
  } finally {
    await client.logout().catch(() => {});
  }
}

/**
 * Download a message. The server must start answering within
 * COMMAND_TIMEOUT, and the download is only given up when no data arrived
 * for IDLE_TIMEOUT - however long the whole download takes on a slow
 * connection. A stuck connection is replaced and the download tried once
 * more on a new one.
 */
async function rawMessage(account, folder, uid) {
  return readRetry(() => withBox(account, folder, async (client) => {
    const { content } = await limited(account, client, client.download(String(uid), undefined, { uid: true }), COMMAND_TIMEOUT);
    // ImapFlow answers an unknown uid (message deleted or moved meanwhile)
    // with an empty result instead of an error.
    if (!content) throw Object.assign(new Error('Message not found'), { code: 'NOT_FOUND', explained: true });
    const chunks = [];
    let timer;
    // Watchdog: restarted with every piece of data that arrives.
    const watch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        drop(account.id, client);
        content.destroy(Object.assign(new Error('Connection timed out'), { code: 'ETIMEDOUT' }));
      }, IDLE_TIMEOUT);
    };
    try {
      watch();
      for await (const c of content) { chunks.push(c); watch(); }
    } finally {
      clearTimeout(timer);
    }
    return Buffer.concat(chunks);
  }, { timeout: 0 }));
}

// mdnSent: keyword of RFC 3503 - a read receipt was sent (or refused), so
// other mail programs do not ask again.
const FLAG_NAMES = { seen: '\\Seen', flagged: '\\Flagged', answered: '\\Answered', mdnSent: '$MDNSent' };

/**
 * Junk keywords. Thunderbird uses Junk/NonJunk, Apple Mail and many servers
 * $Junk/$NotJunk; spam filters of servers like Dovecot (antispam plugins)
 * and Fastmail learn from them.
 */
const JUNK = ['$Junk', 'Junk'];
const NOT_JUNK = ['$NotJunk', 'NonJunk'];

async function setFlags(account, folder, uid, flags) {
  return withBox(account, folder, async (client) => {
    for (const [k, v] of Object.entries(flags)) {
      if (k === 'mdnSent') {
        // A keyword: servers without free keywords refuse it (harmless).
        if (v) await client.messageFlagsAdd(String(uid), [FLAG_NAMES.mdnSent], { uid: true }).catch(() => {});
        continue;
      }
      if (k === 'junk') {
        // Servers that do not allow keywords refuse this; the message is
        // moved anyway, so the error is ignored.
        await client.messageFlagsAdd(String(uid), v ? JUNK : NOT_JUNK, { uid: true }).catch(() => {});
        await client.messageFlagsRemove(String(uid), v ? NOT_JUNK : JUNK, { uid: true }).catch(() => {});
        continue;
      }
      if (!FLAG_NAMES[k]) continue;
      if (v) await client.messageFlagsAdd(String(uid), [FLAG_NAMES[k]], { uid: true });
      else await client.messageFlagsRemove(String(uid), [FLAG_NAMES[k]], { uid: true });
    }
  });
}

/**
 * Add and remove tags. Plain IMAP servers store them as keywords
 * (tag.keyword, e.g. "$label1" like Thunderbird); Gmail stores them as
 * labels (tag.name), which Gmail's web interface and apps show as well.
 * @param {Array<{name:string, keyword:string}>} add
 * @param {Array<{name:string, keyword:string}>} remove
 * @returns {Promise<string[]>} the message's tags afterwards
 */
async function setTags(account, folder, uid, add = [], remove = []) {
  return withBox(account, folder, async (client) => {
    const gmail = client.capabilities.has('X-GM-EXT-1');
    // A server that does not keep free keywords (no "\\*" in PERMANENTFLAGS)
    // would accept them for this session only: say so instead.
    const permanent = client.mailbox?.permanentFlags;
    if (!gmail && permanent && !permanent.has('\\*')) {
      throw Object.assign(new Error('The server does not store tags (keywords).'), { code: 'TAGS_UNSUPPORTED' });
    }
    const pick = (list) => [...new Set(list.map((tag) => (gmail ? tag.name : tag.keyword)).filter(Boolean))];
    const opts = { uid: true, useLabels: gmail };
    if (add.length) await client.messageFlagsAdd(String(uid), pick(add), opts);
    if (remove.length) await client.messageFlagsRemove(String(uid), pick(remove), opts);
    const msg = await client.fetchOne(String(uid), { flags: true, labels: gmail }, { uid: true });
    return tagsOf(msg || {});
  });
}

/** Move a message; returns its uid in the target folder when the server tells it (UIDPLUS). */
async function moveMessage(account, folder, uid, target) {
  return withBox(account, folder, async (client) => {
    const res = await client.messageMove(String(uid), target, { uid: true });
    return res?.uidMap?.get(Number(uid)) ?? null;
  });
}

async function expunge(account, folder, uid) {
  return withBox(account, folder, (client) => client.messageDelete(String(uid), { uid: true }));
}

/** Store a message in a folder (APPEND). Servers with UIDPLUS return its uid. */
async function append(account, folder, raw, flags = {}) {
  const list = [];
  if (flags.seen) list.push('\\Seen');
  if (flags.draft) list.push('\\Draft');
  if (flags.flagged) list.push('\\Flagged');
  const client = await connection(account);
  const timeout = Math.max(COMMAND_TIMEOUT, Math.round((raw.length / UPLOAD_MIN_RATE) * 1000));
  const res = await limited(account, client, client.append(folder, raw, list, flags.date), timeout);
  return { uid: res?.uid ?? null };
}

async function findByMessageId(account, folder, messageId) {
  return withBox(account, folder, async (client) => {
    const uids = await client.search({ header: { 'message-id': messageId } }, { uid: true });
    return uids?.length ? uids[uids.length - 1] : null;
  });
}

/** Delimiter of the account's folder hierarchy ("/" or "."). */
async function delimiterOf(account) {
  const boxes = await (await connection(account)).list();
  return boxes.find((b) => b.delimiter)?.delimiter || '/';
}

async function createFolder(account, parent, name) {
  const client = await connection(account);
  const path = parent ? parent + (await delimiterOf(account)) + name : name;
  await client.mailboxCreate(path);
  return path;
}

async function renameFolder(account, path, name) {
  const delim = await delimiterOf(account);
  const parts = path.split(delim);
  parts[parts.length - 1] = name;
  const target = parts.join(delim);
  await (await connection(account)).mailboxRename(path, target);
  return target;
}

async function deleteFolder(account, path) {
  await (await connection(account)).mailboxDelete(path);
}

/** Send via SMTP. Providers that do not file sent mail themselves get an APPEND. */
async function send(account, message, raw, sentFolder) {
  await smtp.send(account, message);
  const autoFiles = account.provider === 'gmail' || /office365|outlook/.test(account.smtp?.host || '');
  if (!autoFiles && sentFolder) await append(account, sentFolder, raw, { seen: true });
}

/**
 * Delete all messages of a folder that arrived more than `days` days ago
 * (IMAP SEARCH BEFORE compares the internal date, i.e. the arrival day).
 */
async function purgeOlder(account, folder, days) {
  // days <= 0 selects every message of the folder ("Empty trash").
  const query = days > 0 ? { before: new Date(Date.now() - days * 86400000) } : { all: true };
  return withBox(account, folder, async (client) => {
    const uids = await client.search(query, { uid: true });
    if (!uids?.length) return 0;
    await client.messageDelete(uids.join(','), { uid: true });
    return uids.length;
  }, { timeout: COMMAND_TIMEOUT * 4 });
}

/**
 * Storage used on the server (RFC 2087 QUOTA), or null when the server
 * does not report it.
 */
async function quota(account) {
  const client = await connection(account);
  if (!client.capabilities?.has?.('QUOTA')) return null;
  const q = await limited(account, client, client.getQuota('INBOX')).catch(() => null);
  if (!q?.storage?.limit) return null;
  return { used: q.storage.usage ?? q.storage.used ?? 0, limit: q.storage.limit };
}

async function test(account) {
  await close(account.id);
  // Open the inbox as well: Outlook.com accepts the login and only fails
  // on the first mailbox access ("User is authenticated but not connected").
  await (await connection(account)).status('INBOX', { messages: true });
  await smtp.verify(account);
}

async function close(accountId) {
  const c = pool.get(accountId);
  pool.delete(accountId);
  if (c) await c.logout().catch(() => {});
}

module.exports = {
  name: 'imap', createClient,
  listFolders, listMessages, rawMessage, rawMany, setFlags, setTags, moveMessage, expunge, append,
  findByMessageId, createFolder, renameFolder, deleteFolder, send, purgeOlder, quota, test, close
};
