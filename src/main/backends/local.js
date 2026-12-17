'use strict';
/**
 * POP3 backend with a local message store.
 *
 * POP3 only offers the inbox, so messages are downloaded into
 * <userData>/cache/<accountId>/ (one .eml file per message plus index.json)
 * and all folders - Drafts, Sent, Junk, Trash and the user's own folders - exist
 * only on this computer.
 */
const fs = require('node:fs');
const { parsedPriority } = require('./msginfo');
const path = require('node:path');
const env = require('./env');
const { simpleParser } = require('mailparser');
const { Pop3Client } = require('../pop3');
const smtp = require('./smtp');
const { authFor } = require('./auth');
const { pageSize, pageRange } = require('./paging');
const SearchQuery = require('../../shared/search-query');


/** Folders every POP3 account has. User folders are kept in index.folders. */
const BUILTIN = [
  { path: 'INBOX', name: 'Inbox', role: 'inbox' },
  { path: 'Drafts', name: 'Drafts', role: 'drafts' },
  { path: 'Sent', name: 'Sent', role: 'sent' },
  { path: 'Junk', name: 'Junk', role: 'junk' },
  { path: 'Trash', name: 'Trash', role: 'trash' }
];

/** Directory holding the downloaded messages of a POP3 account. */
function localDir(accountId) {
  const dir = storeDir(accountId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Path of an account's store. The id becomes a folder name, so it must be
 * a plain id (store.js only creates such ids) - never a path such as "../x".
 */
function storeDir(accountId) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(String(accountId))) throw new Error('Invalid account id');
  return path.join(env.userData(), 'cache', accountId);
}

function readIndex(accountId) {
  try {
    const index = JSON.parse(fs.readFileSync(path.join(localDir(accountId), 'index.json'), 'utf8'));
    index.folders ||= [];
    return index;
  } catch {
    return { nextUid: 1, messages: [], folders: [] };
  }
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
    hasAttachments: (parsed.attachments || []).some((a) => !a.related),
    priority: parsedPriority(parsed),
    messageId: parsed.messageId || '',
    inReplyTo: parsed.inReplyTo || '',
    ...extra
  });
  writeIndex(accountId, index);
  return uid;
}

/** Download new messages from the POP3 server. */
async function sync(account) {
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

async function listFolders(account) {
  const index = readIndex(account.id);
  const unseen = (p) => index.messages.filter((m) => m.folder === p && !m.seen).length;
  const own = index.folders.slice().sort().map((p) => ({
    path: p, name: p.split('/').pop(), role: 'folder', depth: p.split('/').length - 1
  }));
  return [...BUILTIN.map((f) => ({ ...f, depth: 0 })), ...own].map((f) => ({ ...f, unseen: unseen(f.path), delimiter: '/' }));
}

async function listMessages(account, folder, page = 0, query = '', opts = {}) {
  if (folder === 'INBOX' && page === 0 && !query) await sync(account);
  // Searched in the stored summaries (subject, people, flags, date, size;
  // body: terms are not checked here - the cache's full-text index has them).
  const q = query ? SearchQuery.parse(query) : null;
  const all = readIndex(account.id).messages
    .filter((m) => m.folder === folder)
    .filter((m) => !q || SearchQuery.matches(m, q))
    .sort((a, b) => b.date.localeCompare(a.date));
  const [start, end] = pageRange(page, pageSize(opts));
  return { total: all.length, messages: all.slice(start, end) };
}

async function rawMessage(account, folder, uid) {
  try {
    return fs.readFileSync(path.join(localDir(account.id), `${Number(uid)}.eml`));
  } catch (err) {
    if (err.code === 'ENOENT') throw Object.assign(new Error('Message not found'), { code: 'NOT_FOUND', explained: true });
    throw err;
  }
}

/** Change one indexed message. */
function update(accountId, uid, fn) {
  const index = readIndex(accountId);
  const m = index.messages.find((x) => x.uid === Number(uid));
  if (m) fn(m, index);
  writeIndex(accountId, index);
}

async function setFlags(account, folder, uid, flags) {
  update(account.id, uid, (m) => {
    for (const k of ['seen', 'flagged', 'answered']) if (k in flags) m[k] = !!flags[k];
  });
}

/**
 * Tags of POP3 messages are kept in the local index (by keyword, like
 * IMAP; POP3 has no way to store them on the server).
 * @returns {Promise<string[]>} the message's tags afterwards
 */
async function setTags(account, folder, uid, add = [], remove = []) {
  let tags = [];
  update(account.id, uid, (m) => {
    const lower = (x) => String(x).toLowerCase();
    const drop = new Set(remove.flatMap((tag) => [tag.keyword, tag.name]).filter(Boolean).map(lower));
    const list = (m.tags || []).filter((x) => !drop.has(lower(x)));
    for (const tag of add) {
      const k = tag.keyword || tag.name;
      if (k && !list.some((x) => lower(x) === lower(k))) list.push(k);
    }
    m.tags = list;
    tags = list;
  });
  return tags;
}

async function moveMessage(account, folder, uid, target) {
  update(account.id, uid, (m) => { m.folder = target; });
  return Number(uid); // local messages keep their uid
}

async function expunge(account, folder, uid) {
  const index = readIndex(account.id);
  index.messages = index.messages.filter((m) => m.uid !== Number(uid));
  writeIndex(account.id, index);
  fs.rmSync(path.join(localDir(account.id), `${Number(uid)}.eml`), { force: true });
}

async function append(account, folder, raw, flags = {}) {
  const uid = await storeLocal(account.id, folder, raw);
  await setFlags(account, folder, uid, { seen: !!flags.seen, flagged: !!flags.flagged });
  return { uid };
}

async function findByMessageId(account, folder, messageId) {
  const m = readIndex(account.id).messages.find((x) => x.folder === folder && x.messageId === messageId);
  return m ? m.uid : null;
}

async function createFolder(account, parent, name) {
  const index = readIndex(account.id);
  const p = parent ? `${parent}/${name}` : name;
  if (BUILTIN.some((f) => f.path === p) || index.folders.includes(p)) throw Object.assign(new Error('Folder exists'), { code: 'FOLDER_EXISTS' });
  index.folders.push(p);
  writeIndex(account.id, index);
  return p;
}

async function renameFolder(account, folderPath, name) {
  const index = readIndex(account.id);
  const parts = folderPath.split('/');
  parts[parts.length - 1] = name;
  const target = parts.join('/');
  // Rename the folder itself and all its subfolders.
  const swap = (p) => (p === folderPath ? target : p.startsWith(folderPath + '/') ? target + p.slice(folderPath.length) : p);
  index.folders = index.folders.map(swap);
  for (const m of index.messages) m.folder = swap(m.folder);
  writeIndex(account.id, index);
  return target;
}

/** Delete a local folder; its messages (and those of subfolders) go to the trash. */
async function deleteFolder(account, folderPath) {
  const index = readIndex(account.id);
  const inside = (p) => p === folderPath || p.startsWith(folderPath + '/');
  index.folders = index.folders.filter((p) => !inside(p));
  for (const m of index.messages) if (inside(m.folder)) m.folder = 'Trash';
  writeIndex(account.id, index);
}

/** Send via SMTP and keep a copy in "Sent" (not for sentFolder === null, e.g. read receipts). */
async function send(account, message, raw, sentFolder) {
  await smtp.send(account, message);
  if (sentFolder !== null) await storeLocal(account.id, 'Sent', raw);
}

/** Delete local messages of a folder older than `days` days (0 = all of them). */
async function purgeOlder(account, folder, days) {
  // days <= 0 empties the folder completely ("Empty trash").
  const limit = days > 0 ? Date.now() - days * 86400000 : Infinity;
  const old = readIndex(account.id).messages.filter((m) => m.folder === folder && Date.parse(m.date) < limit);
  for (const m of old) await expunge(account, folder, m.uid);
  return old.length;
}

/** Local storage has no server quota. */
async function quota() { return null; }

async function test(account) {
  const c = new Pop3Client(account.incoming);
  try {
    await c.connect();
    const auth = await authFor(account);
    await c.login(auth.user, auth.pass);
  } finally {
    await c.quit();
  }
  await smtp.verify(account);
}

async function close() { /* POP3 connections are not kept open */ }

/** Remove the local store of an account. */
function purge(accountId) {
  fs.rmSync(storeDir(accountId), { recursive: true, force: true });
}

module.exports = {
  name: 'pop3',
  listFolders, listMessages, rawMessage, setFlags, setTags, moveMessage, expunge, append,
  findByMessageId, createFolder, renameFolder, deleteFolder, send, purgeOlder, quota, test, close, purge
};
