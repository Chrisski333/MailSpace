'use strict';
/**
 * Local message cache with full-text search.
 *
 * What it is for:
 *  - a fast start: the folder lists and the newest messages of every folder
 *    are shown from the cache at once, the server is asked afterwards;
 *  - offline reading: message sources are kept on disk, so messages that
 *    were opened or downloaded in the background can be read without a
 *    connection;
 *  - full-text search: subject, sender, recipients and the text of every
 *    cached message are indexed (SQLite FTS5), so a search answers
 *    instantly, offline as well, and across all folders.
 *
 * Storage: one SQLite database, <userData>/mailcache/mailcache.db, created
 * with permissions 0600 (like the account file). SQLite is part of
 * Electron's Node.js (node:sqlite), so no native module has to be built for
 * each platform. The cache only holds what the servers already hold; it can
 * be switched off and deleted in the settings and is removed together with
 * an account. POP3 accounts are not cached here: their messages are stored
 * locally anyway (backends/local.js).
 *
 * Processes: the cache process (workers/cache-service.js) is the only
 * writer; the search process (workers/search-service.js) reads through a
 * connection of its own and calls searchIn().
 *
 * Message identity: (account, folder, uid). IMAP uids are only unique
 * together with the folder's UIDVALIDITY, so a folder whose UIDVALIDITY
 * changed is emptied before new entries are stored. Uids are stored as JSON
 * text, because they are numbers for IMAP and strings for Graph and Gmail.
 */
const fs = require('node:fs');
const { parsedPriority } = require('./backends/msginfo');
const SearchQuery = require('../shared/search-query');
const path = require('node:path');
const electron = require('electron');

/** Largest message source kept in the cache (bigger ones are fetched live). */
const MAX_RAW = 50 * 1024 * 1024;
/** Characters of a message's text that go into the search index. */
const MAX_TEXT = 200 * 1024;

let db = null;
let dbDir = null;

/**
 * Choose the directory of the database. main.js passes the user data
 * directory; tests pass a temporary one. Closes an open database.
 */
function setDirectory(dir) {
  close();
  dbDir = dir;
}

/** Directory used when none was set: Electron's user data directory. */
function defaultDir() {
  return path.join(electron.app.getPath('userData'), 'mailcache');
}

/**
 * node:sqlite is marked experimental in Node.js and prints a warning when
 * it is loaded. The warning is harmless and would only confuse users who
 * start MailSpace from a terminal, so exactly this one is suppressed.
 */
function loadSqlite() {
  const original = process.emitWarning;
  process.emitWarning = function emitWarning(warning, ...rest) {
    if (String(warning?.message || warning).includes('SQLite')) return;
    original.call(process, warning, ...rest);
  };
  try {
    return require('node:sqlite');
  } finally {
    process.emitWarning = original;
  }
}

/** Open (and if necessary create) the database. */
function database() {
  if (db) return db;
  const dir = dbDir || defaultDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'mailcache.db');
  if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, 'w', 0o600));
  const { DatabaseSync } = loadSqlite();
  db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS folders (account TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS boxes (
      account TEXT NOT NULL, folder TEXT NOT NULL, validity TEXT,
      PRIMARY KEY (account, folder));
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY,
      account TEXT NOT NULL, folder TEXT NOT NULL, uid TEXT NOT NULL,
      date TEXT NOT NULL, summary TEXT NOT NULL, raw BLOB,
      UNIQUE (account, folder, uid));
    CREATE INDEX IF NOT EXISTS messages_by_date ON messages (account, folder, date);
    CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(
      subject, people, body, tokenize = 'unicode61 remove_diacritics 2');
  `);
  return db;
}

/** Close the database (tests, deleting the cache). */
function close() {
  if (db) { try { db.close(); } catch { /* already closed */ } }
  db = null;
}

const key = (uid) => JSON.stringify(uid);
const people = (s) => [s.from, ...(s.to || [])].filter(Boolean).map((a) => `${a.name || ''} ${a.address || ''}`).join(' ');

/* ------------------------------------------------------------------ */
/* Folders                                                             */
/* ------------------------------------------------------------------ */

function saveFolders(accountId, folders) {
  database().prepare('INSERT OR REPLACE INTO folders (account, json) VALUES (?, ?)').run(accountId, JSON.stringify(folders));
}

/** Cached folder list of an account, or null. */
function getFolders(accountId) {
  const row = database().prepare('SELECT json FROM folders WHERE account = ?').get(accountId);
  return row ? JSON.parse(row.json) : null;
}

/* ------------------------------------------------------------------ */
/* Message lists                                                       */
/* ------------------------------------------------------------------ */

/** Delete cached messages (and their index entries) matching a condition. */
function deleteWhere(where, ...params) {
  const d = database();
  const ids = d.prepare(`SELECT id FROM messages WHERE ${where}`).all(...params).map((r) => r.id);
  const delSearch = d.prepare('DELETE FROM search WHERE rowid = ?');
  const delMessage = d.prepare('DELETE FROM messages WHERE id = ?');
  for (const id of ids) { delSearch.run(id); delMessage.run(id); }
  return ids.length;
}

/** Run fn inside a transaction (much faster for many rows). */
function transaction(fn) {
  const d = database();
  d.exec('BEGIN');
  try {
    const result = fn();
    d.exec('COMMIT');
    return result;
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Store one page of a folder listing (as returned by a backend).
 *  - A changed UIDVALIDITY (IMAP) empties the folder first.
 *  - Summaries are inserted or updated (flags change); message sources
 *    already cached are kept.
 *  - Messages the server no longer lists are removed: on the first page
 *    everything at least as new as the oldest listed message must be in
 *    the listing; when the listing is complete, everything must be.
 */
function saveList(accountId, folder, page, res) {
  transaction(() => {
    const d = database();
    if (res.validity != null) {
      const box = d.prepare('SELECT validity FROM boxes WHERE account = ? AND folder = ?').get(accountId, folder);
      if (box && box.validity !== String(res.validity)) deleteWhere('account = ? AND folder = ?', accountId, folder);
      d.prepare('INSERT OR REPLACE INTO boxes (account, folder, validity) VALUES (?, ?, ?)').run(accountId, folder, String(res.validity));
    }
    const upsert = d.prepare(`INSERT INTO messages (account, folder, uid, date, summary) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (account, folder, uid) DO UPDATE SET date = excluded.date, summary = excluded.summary`);
    const find = d.prepare('SELECT id, raw IS NOT NULL AS has FROM messages WHERE account = ? AND folder = ? AND uid = ?');
    const inIndex = d.prepare('SELECT 1 FROM search WHERE rowid = ?');
    const index = d.prepare('INSERT INTO search (rowid, subject, people, body) VALUES (?, ?, ?, ?)');
    for (const m of res.messages) {
      upsert.run(accountId, folder, key(m.uid), m.date, JSON.stringify(m));
      // Messages whose source is not cached yet can still be found by
      // subject, sender and recipients.
      const row = find.get(accountId, folder, key(m.uid));
      if (!row.has && !inIndex.get(row.id)) index.run(row.id, m.subject || '', people(m), '');
    }

    if (page === 0) {
      const listed = new Set(res.messages.map((m) => key(m.uid)));
      const complete = res.messages.length >= res.total;
      const oldest = res.messages.reduce((min, m) => (m.date < min ? m.date : min), '￿');
      const rows = d.prepare('SELECT uid, date FROM messages WHERE account = ? AND folder = ?').all(accountId, folder);
      for (const r of rows) {
        if (listed.has(r.uid)) continue;
        if (complete || r.date >= oldest) deleteWhere('account = ? AND folder = ? AND uid = ?', accountId, folder, r.uid);
      }
    }
  });
}

/** One page of a cached folder, newest first: { total, messages, cached: true }. */
function getList(accountId, folder, page = 0, pageSize = 50) {
  const d = database();
  const total = d.prepare('SELECT COUNT(*) AS n FROM messages WHERE account = ? AND folder = ?').get(accountId, folder).n;
  const rows = d.prepare('SELECT summary FROM messages WHERE account = ? AND folder = ? ORDER BY date DESC LIMIT ? OFFSET ?')
    .all(accountId, folder, pageSize, page * pageSize);
  return { total, messages: rows.map((r) => JSON.parse(r.summary)), cached: true };
}

/**
 * How much of a folder is available offline: { count, cached, bytes }
 * (listed messages, messages whose source is stored, bytes of the sources).
 */
function folderStats(accountId, folder) {
  const row = database().prepare(`SELECT COUNT(*) AS count, COUNT(raw) AS cached, COALESCE(SUM(LENGTH(raw)), 0) AS bytes
    FROM messages WHERE account = ? AND folder = ?`).get(accountId, folder);
  return { count: Number(row.count), cached: Number(row.cached), bytes: Number(row.bytes) };
}

/** Is anything cached for this folder? */
function hasList(accountId, folder) {
  return !!database().prepare('SELECT 1 FROM messages WHERE account = ? AND folder = ? LIMIT 1').get(accountId, folder);
}

/* ------------------------------------------------------------------ */
/* Message sources                                                     */
/* ------------------------------------------------------------------ */

/** Cached RFC 822 source of a message, or null. */
function getRaw(accountId, folder, uid) {
  const row = database().prepare('SELECT raw FROM messages WHERE account = ? AND folder = ? AND uid = ?').get(accountId, folder, key(uid));
  return row?.raw ? Buffer.from(row.raw) : null;
}

/** Which of these uids have no cached source yet? */
function missingRaw(accountId, folder, uids) {
  const stmt = database().prepare('SELECT raw IS NOT NULL AS has FROM messages WHERE account = ? AND folder = ? AND uid = ?');
  return uids.filter((uid) => !stmt.get(accountId, folder, key(uid))?.has);
}

/**
 * Store the source of a message and index its text.
 * @param {object} parsed result of mailparser's simpleParser for `raw`
 * @param {object} [summary] list summary, used when the message was never listed
 */
function saveRaw(accountId, folder, uid, raw, parsed, summary) {
  if (!raw || raw.length > MAX_RAW) return;
  transaction(() => {
    const d = database();
    let row = d.prepare('SELECT id, summary FROM messages WHERE account = ? AND folder = ? AND uid = ?').get(accountId, folder, key(uid));
    if (!row) {
      const s = summary || {
        uid, subject: parsed.subject || '', from: parsed.from?.value?.[0] || {}, to: parsed.to?.value || [],
        date: (parsed.date || new Date()).toISOString(), seen: true, flagged: false, answered: false,
        size: raw.length, messageId: parsed.messageId || '', inReplyTo: parsed.inReplyTo || '', threadId: '',
        hasAttachments: (parsed.attachments || []).some((a) => !a.related),
        priority: parsedPriority(parsed)
      };
      const info = d.prepare('INSERT INTO messages (account, folder, uid, date, summary) VALUES (?, ?, ?, ?, ?)')
        .run(accountId, folder, key(uid), s.date, JSON.stringify(s));
      row = { id: Number(info.lastInsertRowid), summary: JSON.stringify(s) };
    }
    d.prepare('UPDATE messages SET raw = ? WHERE id = ?').run(raw, row.id);
    const s = JSON.parse(row.summary);
    const body = String(parsed.text || '').slice(0, MAX_TEXT);
    d.prepare('DELETE FROM search WHERE rowid = ?').run(row.id);
    d.prepare('INSERT INTO search (rowid, subject, people, body) VALUES (?, ?, ?, ?)').run(row.id, s.subject || parsed.subject || '', people(s), body);
  });
}

/* ------------------------------------------------------------------ */
/* Keeping the cache in step with changes                              */
/* ------------------------------------------------------------------ */

/** Apply flag changes ({seen, flagged, answered}) to a cached summary. */
function setFlags(accountId, folder, uid, flags) {
  const d = database();
  const row = d.prepare('SELECT id, summary FROM messages WHERE account = ? AND folder = ? AND uid = ?').get(accountId, folder, key(uid));
  if (!row) return;
  const s = JSON.parse(row.summary);
  for (const k of ['seen', 'flagged', 'answered']) if (k in flags) s[k] = !!flags[k];
  d.prepare('UPDATE messages SET summary = ? WHERE id = ?').run(JSON.stringify(s), row.id);
}

/** New tags of a cached message (see mail.setTags). */
function setTags(accountId, folder, uid, tags) {
  const d = database();
  const row = d.prepare('SELECT id, summary FROM messages WHERE account = ? AND folder = ? AND uid = ?').get(accountId, folder, key(uid));
  if (!row) return;
  const s = JSON.parse(row.summary);
  s.tags = Array.isArray(tags) ? tags.map(String) : [];
  d.prepare('UPDATE messages SET summary = ? WHERE id = ?').run(JSON.stringify(s), row.id);
}

/**
 * A message was moved. When the new uid is known, the entry (with its
 * source) moves along; otherwise it is dropped and listed again later.
 */
function moveMessage(accountId, folder, uid, target, newUid) {
  const d = database();
  const row = d.prepare('SELECT id, summary FROM messages WHERE account = ? AND folder = ? AND uid = ?').get(accountId, folder, key(uid));
  if (!row) return;
  if (newUid == null) { removeMessage(accountId, folder, uid); return; }
  const s = { ...JSON.parse(row.summary), uid: newUid };
  deleteWhere('account = ? AND folder = ? AND uid = ?', accountId, target, key(newUid));
  d.prepare('UPDATE messages SET folder = ?, uid = ?, summary = ? WHERE id = ?').run(target, key(newUid), JSON.stringify(s), row.id);
}

function removeMessage(accountId, folder, uid) {
  deleteWhere('account = ? AND folder = ? AND uid = ?', accountId, folder, key(uid));
}

/** Forget a folder (deleted or renamed on the server). */
function removeFolder(accountId, folder) {
  deleteWhere('account = ? AND folder = ?', accountId, folder);
  database().prepare('DELETE FROM boxes WHERE account = ? AND folder = ?').run(accountId, folder);
}

/** Forget cached folders that no longer exist on the server. */
function pruneFolders(accountId, existing) {
  const keep = new Set(existing);
  const folders = database().prepare('SELECT DISTINCT folder FROM messages WHERE account = ?').all(accountId).map((r) => r.folder);
  for (const f of folders) if (!keep.has(f)) removeFolder(accountId, f);
}

/** Forget everything of an account (account deleted or edited). */
function purge(accountId) {
  if (!db && !fs.existsSync(path.join(dbDir || defaultDir(), 'mailcache.db'))) return;
  transaction(() => {
    deleteWhere('account = ?', accountId);
    database().prepare('DELETE FROM boxes WHERE account = ?').run(accountId);
    database().prepare('DELETE FROM folders WHERE account = ?').run(accountId);
  });
}

/** Delete the whole cache (settings: "Delete cache"). */
function clear() {
  const dir = dbDir || defaultDir();
  close();
  // Retries: on Windows a file can stay locked for a moment after it was
  // closed (e.g. by a virus scanner).
  for (const f of ['mailcache.db', 'mailcache.db-wal', 'mailcache.db-shm']) {
    fs.rmSync(path.join(dir, f), { force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** Number of cached messages / sources and the size on disk (bytes). */
function stats() {
  const dir = dbDir || defaultDir();
  if (!db && !fs.existsSync(path.join(dir, 'mailcache.db'))) return { messages: 0, offline: 0, bytes: 0 };
  const d = database();
  const bytes = ['mailcache.db', 'mailcache.db-wal'].reduce((n, f) => {
    try { return n + fs.statSync(path.join(dir, f)).size; } catch { return n; }
  }, 0);
  return {
    messages: d.prepare('SELECT COUNT(*) AS n FROM messages').get().n,
    offline: d.prepare('SELECT COUNT(*) AS n FROM messages WHERE raw IS NOT NULL').get().n,
    bytes
  };
}

/* ------------------------------------------------------------------ */
/* Full-text search                                                    */
/* ------------------------------------------------------------------ */

/**
 * Turn what the user typed into an FTS5 query: every word must occur (as a
 * word beginning), in any column. Quotes protect FTS5 syntax characters, so
 * input can never be interpreted as a query expression.
 */
function ftsQuery(text) {
  const words = String(text || '').split(/\s+/).map((w) => w.replace(/"/g, '')).filter(Boolean).slice(0, 12);
  return words.map((w) => `"${w}"*`).join(' ');
}

/** A word or phrase as an FTS5 term: a prefix, protected by quotes. */
const ftsTerm = (w) => `"${String(w).replace(/"/g, '')}"*`;

/**
 * The FTS5 part of a parsed search (shared/search-query.js): plain words
 * in any column (a quoted phrase as a phrase), subject: and body: terms in
 * their column. Senders and recipients are compared in SQL instead, since
 * the "people" column holds both.
 */
function ftsOf(q) {
  const parts = [];
  for (const t of q.text) {
    // Plain words were split by the parser only at spaces outside quotes:
    // a phrase stays together as an FTS5 phrase.
    const words = t.split(/\s+/).filter(Boolean);
    if (words.length > 1) parts.push(`"${words.join(' ').replace(/"/g, '')}"`);
    else if (words.length) parts.push(ftsTerm(words[0]));
  }
  for (const w of q.subject) parts.push(`subject : ${ftsTerm(w)}`);
  for (const w of q.body) parts.push(`body : ${ftsTerm(w)}`);
  return parts.join(' ');
}

/** LIKE pattern for "contains" ( % and _ escaped). */
const like = (w) => `%${String(w).toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * SQL conditions on the stored summary for the rest of a parsed search
 * (sender, recipients, flags, attachments, dates, size).
 * @returns {{where: string[], params: Array}}
 */
function summaryConditions(q) {
  const where = [];
  const params = [];
  for (const w of q.from) {
    where.push(`lower(coalesce(json_extract(m.summary, '$.from.name'), '') || ' ' || coalesce(json_extract(m.summary, '$.from.address'), '')) LIKE ? ESCAPE '\\'`);
    params.push(like(w));
  }
  for (const w of q.to) {
    where.push(`EXISTS (SELECT 1 FROM json_each(m.summary, '$.to') WHERE lower(coalesce(json_extract(json_each.value, '$.name'), '') || ' ' || coalesce(json_extract(json_each.value, '$.address'), '')) LIKE ? ESCAPE '\\')`);
    params.push(like(w));
  }
  const flag = { seen: '$.seen', flagged: '$.flagged', answered: '$.answered' };
  for (const [k, v] of Object.entries(q.is)) where.push(`coalesce(json_extract(m.summary, '${flag[k]}'), 0) = ${v ? 1 : 0}`);
  if (q.attachment) where.push("json_extract(m.summary, '$.hasAttachments') = 1");
  const iso = (day) => { const [y, mo, d] = day.split('-').map(Number); return new Date(y, mo - 1, d).toISOString(); };
  if (q.after) { where.push('m.date >= ?'); params.push(iso(q.after)); }
  if (q.before) { where.push('m.date < ?'); params.push(iso(q.before)); }
  if (q.larger) { where.push("coalesce(json_extract(m.summary, '$.size'), 0) > ?"); params.push(q.larger); }
  if (q.smaller) { where.push("coalesce(json_extract(m.summary, '$.size'), 0) < ?"); params.push(q.smaller); }
  return { where, params };
}

/**
 * Search cached messages on a given database connection: the search
 * process (workers/search-service.js) uses its own read-only connection.
 * The text may use the search operators (from:, is:unread, after:, …;
 * see shared/search-query.js).
 * @param {import('node:sqlite').DatabaseSync} d the connection
 * @param {string[]} accountIds accounts to search in
 * @param {string} text what the user typed
 * @param {{folder?: string, limit?: number}} [opts] restrict to one folder
 * @returns {Array<object>} summaries, each with accountId and folder, newest first
 */
function searchIn(d, accountIds, text, { folder, limit = 200 } = {}) {
  const q = SearchQuery.parse(text);
  if (SearchQuery.isEmpty(q) || !accountIds.length) return [];
  const params = [...accountIds];
  const where = [`m.account IN (${accountIds.map(() => '?').join(',')})`];
  if (folder != null) { where.push('m.folder = ?'); params.push(folder); }
  const extra = summaryConditions(q);
  where.push(...extra.where);
  params.push(...extra.params);
  const match = ftsOf(q);
  const rows = match
    ? d.prepare(`
      SELECT m.account, m.folder, m.summary FROM search JOIN messages m ON m.id = search.rowid
        WHERE search MATCH ? AND ${where.join(' AND ')}
        ORDER BY m.date DESC LIMIT ?`).all(match, ...params, limit)
    : d.prepare(`SELECT m.account, m.folder, m.summary FROM messages m
        WHERE ${where.join(' AND ')} ORDER BY m.date DESC LIMIT ?`).all(...params, limit);
  return rows.map((r) => ({ ...JSON.parse(r.summary), accountId: r.account, folder: r.folder }));
}

/** Kinds of smart mailboxes and their condition on the stored summary. */
const SMART = {
  unread: "json_extract(summary, '$.seen') = 0",
  flagged: "json_extract(summary, '$.flagged') = 1",
  today: 'date >= ?',
  attachments: "json_extract(summary, '$.hasAttachments') = 1",
  // Messages with a tag (by keyword or name, case ignored; see mail.setTags).
  tag: "EXISTS (SELECT 1 FROM json_each(summary, '$.tags') WHERE lower(json_each.value) IN (?, ?))",
};

/**
 * Messages of a smart mailbox across accounts and folders ("Unread",
 * "Flagged", "Today", "With attachments"), newest first. Only cached
 * messages are found: the cache holds the newest messages of every folder.
 * @param {Array<{id:string, exclude?:string[]}>} accounts accounts, each with
 *        folders to leave out (trash, junk, drafts, sent - chosen by the window)
 * @param {'unread'|'flagged'|'today'|'attachments'} kind
 * @param {{since?: string, limit?: number}} [opts] since: ISO time for "today"
 * @returns {Array<object>} summaries with accountId and folder
 */
function smartList(accounts, kind, { since = '', limit = 500, tag = null } = {}) {
  const cond = SMART[kind];
  if (!cond || !accounts.length) return [];
  const parts = [];
  const params = [];
  for (const a of accounts) {
    const ex = (a.exclude || []).filter((f) => typeof f === 'string');
    parts.push(`(account = ?${ex.length ? ` AND folder NOT IN (${ex.map(() => '?').join(',')})` : ''})`);
    params.push(a.id, ...ex);
  }
  if (kind === 'today') params.push(String(since));
  if (kind === 'tag') params.push(String(tag?.keyword || '').toLowerCase(), String(tag?.name || '').toLowerCase());
  const rows = database().prepare(`SELECT account, folder, summary FROM messages
    WHERE (${parts.join(' OR ')}) AND ${cond} ORDER BY date DESC LIMIT ?`).all(...params, limit);
  return rows.map((r) => ({ ...JSON.parse(r.summary), accountId: r.account, folder: r.folder }));
}

/**
 * All cached messages from or to some addresses (history of a contact),
 * newest first, over several accounts and all their folders except the
 * ones left out (trash, junk).
 * @param {Array<{id:string, exclude?:string[]}>} accounts
 * @param {string[]} addresses the contact's addresses (case is ignored)
 * @param {{limit?: number}} [opts]
 * @returns {Array<object>} summaries with accountId and folder
 */
function contactHistory(accounts, addresses, { limit = 500 } = {}) {
  const wanted = [...new Set((addresses || []).map((a) => String(a || '').trim().toLowerCase()).filter((a) => a.includes('@')))].slice(0, 50);
  if (!accounts.length || !wanted.length) return [];
  const parts = [];
  const params = [];
  for (const a of accounts) {
    const ex = (a.exclude || []).filter((f) => typeof f === 'string');
    parts.push(`(account = ?${ex.length ? ` AND folder NOT IN (${ex.map(() => '?').join(',')})` : ''})`);
    params.push(a.id, ...ex);
  }
  const list = wanted.map(() => '?').join(',');
  const rows = database().prepare(`SELECT account, folder, summary FROM messages
    WHERE (${parts.join(' OR ')})
      AND (lower(json_extract(summary, '$.from.address')) IN (${list})
        OR EXISTS (SELECT 1 FROM json_each(summary, '$.to') WHERE lower(json_extract(json_each.value, '$.address')) IN (${list})))
    ORDER BY date DESC LIMIT ?`).all(...params, ...wanted, ...wanted, Math.max(1, Math.min(2000, Number(limit) || 500)));
  return rows.map((r) => ({ ...JSON.parse(r.summary), accountId: r.account, folder: r.folder }));
}

/**
 * Cached messages for the system search index (sysindex.js), newest first:
 * only their row ids, so that a large cache never has to be held in
 * memory at once (indexRow reads one message after the other).
 * @param {Array<{id:string, exclude?:string[]}>} accounts with folders to leave out
 * @param {number} limit most messages
 * @returns {number[]}
 */
function indexIds(accounts, limit) {
  if (!accounts.length) return [];
  const parts = [];
  const params = [];
  for (const a of accounts) {
    const ex = (a.exclude || []).filter((f) => typeof f === 'string');
    parts.push(`(account = ?${ex.length ? ` AND folder NOT IN (${ex.map(() => '?').join(',')})` : ''})`);
    params.push(a.id, ...ex);
  }
  return database().prepare(`SELECT id FROM messages WHERE ${parts.join(' OR ')} ORDER BY date DESC LIMIT ?`)
    .all(...params, Math.max(1, Number(limit) || 1)).map((r) => r.id);
}

/**
 * One message for the system search index: { account, folder, uid, summary,
 * body } (uid and summary as stored: JSON text; body '' when the source
 * was never downloaded), or null when it is gone meanwhile.
 */
function indexRow(id) {
  return database().prepare(`SELECT m.account, m.folder, m.uid, m.summary, s.body FROM messages m
    LEFT JOIN search s ON s.rowid = m.id WHERE m.id = ?`).get(id) || null;
}

/** Directory of the database. */
function directory() {
  return dbDir || defaultDir();
}

module.exports = {
  folderStats,
  directory, loadSqlite, searchIn, smartList, contactHistory, indexIds, indexRow,
  setDirectory, close, saveFolders, getFolders, saveList, getList, hasList, getRaw, missingRaw, saveRaw,
  setFlags, setTags, moveMessage, removeMessage, removeFolder, pruneFolders, purge, clear, stats, ftsQuery, MAX_RAW
};
