'use strict';
/**
 * Gmail API backend.
 *
 * An alternative to IMAP for Google accounts. It uses the same OAuth scope
 * (https://mail.google.com/), so switching between IMAP and the API needs
 * no new sign-in. Gmail has labels instead of folders: every label is shown
 * as a folder, "moving" a message replaces one label with another.
 *
 * Folder "paths" are label ids (INBOX, SENT, Label_123, ...), message "uids"
 * are Gmail message ids.
 */
const env = require('./env');
const { timedFetch } = require('./http');
const { pageSize } = require('./paging');
const { priorityOf } = require('./msginfo');
const addressparser = require('nodemailer/lib/addressparser');
const libmime = require('libmime');
const SearchQuery = require('../../shared/search-query');

const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
/** Largest maxResults Gmail accepts for a message list. */
const MAX_RESULTS = 500;

/** System labels shown as folders, with the role the UI uses. */
const SYSTEM = { INBOX: 'inbox', STARRED: 'flagged', SENT: 'sent', DRAFT: 'drafts', SPAM: 'junk', TRASH: 'trash' };

/** Call the Gmail API (retries once after 401 and after rate limiting). */
async function call(account, method, url, json, attempt = 0) {
  const token = await env.getAccessToken(account);
  const headers = { Authorization: `Bearer ${token}` };
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  // Time limits for hanging connections, never for slow ones (see http.js).
  const res = await timedFetch(BASE + url, { method, headers, body: json !== undefined ? JSON.stringify(json) : undefined });
  if (res.status === 401 && attempt === 0) {
    await env.invalidate(account.id);
    return call(account, method, url, json, 1);
  }
  if ((res.status === 429 || res.status === 503) && attempt === 0) {
    await new Promise((r) => setTimeout(r, 2000));
    return call(account, method, url, json, 1);
  }
  if (!res.ok) {
    const info = await res.json().catch(() => ({}));
    const err = new Error(`Gmail API: ${info.error?.message || res.statusText} (${res.status})`);
    // Codes with a translated text in the window (ERROR_TEXTS in app.js).
    err.code = res.status === 401 ? 'REAUTH'
      : res.status === 404 ? 'NOT_FOUND' : res.status === 429 || res.status === 503 ? 'THROTTLED' : 'GMAIL';
    err.vars = { email: account.email || '', detail: ` (${info.error?.message || res.statusText})` };
    err.explained = true;
    throw err;
  }
  return res.status === 204 ? null : res.json().catch(() => null);
}

/** Run async tasks with limited parallelism (the API limits concurrent calls). */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const n = i++; out[n] = await fn(items[n]); }
  }));
  return out;
}

async function listFolders(account) {
  const { labels = [] } = await call(account, 'GET', '/labels');
  const shown = labels.filter((l) => SYSTEM[l.id] || l.type === 'user');
  const details = await mapLimit(shown, 5, (l) => call(account, 'GET', `/labels/${encodeURIComponent(l.id)}`));
  const order = Object.keys(SYSTEM);
  return details
    .map((l) => ({
      path: l.id,
      name: SYSTEM[l.id] ? l.id : l.name.split('/').pop(),
      fullName: l.name,
      role: SYSTEM[l.id] || 'folder',
      unseen: l.id === 'SENT' || l.id === 'DRAFT' ? 0 : l.messagesUnread || 0,
      total: l.messagesTotal || 0,
      depth: SYSTEM[l.id] ? 0 : l.name.split('/').length - 1
    }))
    .sort((a, b) => {
      const ra = order.indexOf(a.path), rb = order.indexOf(b.path);
      if (ra >= 0 || rb >= 0) return (ra < 0 ? 99 : ra) - (rb < 0 ? 99 : rb);
      return a.fullName.localeCompare(b.fullName);
    });
}

/** Read one header from a metadata response. */
const header = (msg, name) => msg.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value || '';
const decode = (s) => { try { return libmime.decodeWords(s); } catch { return s; } };
const parseAddr = (s) => addressparser(decode(s)).map((a) => ({ name: a.name || '', address: a.address || '' }));

/**
 * Names of the account's own labels (id -> name), for tags. Asked again
 * after a minute, or at once when a label was created.
 */
const labelNames = new Map();
async function userLabels(account, fresh = false) {
  const known = labelNames.get(account.id);
  if (known && !fresh && Date.now() - known.at < 60 * 1000) return known.map;
  const { labels = [] } = await call(account, 'GET', '/labels');
  const map = new Map(labels.filter((l) => l.type === 'user').map((l) => [l.id, l.name]));
  labelNames.set(account.id, { map, at: Date.now() });
  return map;
}

function summary(msg, names = new Map()) {
  const labels = new Set(msg.labelIds || []);
  return {
    uid: msg.id,
    subject: decode(header(msg, 'subject')),
    from: parseAddr(header(msg, 'from'))[0] || {},
    to: parseAddr(header(msg, 'to')),
    date: new Date(Number(msg.internalDate) || Date.now()).toISOString(),
    seen: !labels.has('UNREAD'),
    flagged: labels.has('STARRED'),
    answered: false,
    size: msg.sizeEstimate || 0,
    // The metadata answer has no parts, only the top-level type: messages
    // with files are multipart/mixed (an HTML mail with pictures is
    // multipart/related or /alternative).
    hasAttachments: /^multipart\/mixed$/i.test(msg.payload?.mimeType || ''),
    priority: priorityOf((name) => header(msg, name)),
    messageId: header(msg, 'message-id'),
    inReplyTo: header(msg, 'in-reply-to'),
    threadId: msg.threadId || '',
    // The user's own labels serve as tags (by name).
    tags: [...labels].filter((id) => names.has(id)).map((id) => names.get(id))
  };
}

/**
 * Gmail pages with tokens instead of offsets. The tokens of every listing
 * are remembered so that "page n" can be requested like with IMAP.
 */
const pageTokens = new Map();

/**
 * One page of a folder (label), newest first.
 * @param {{pageSize?: number|'all'}} [opts] messages per page (see paging.js)
 */
async function listMessages(account, folder, page = 0, query = '', opts = {}) {
  const size = pageSize(opts);
  const all = size === Infinity;
  if (all && page > 0) return { total: 0, messages: [] };
  // Gmail's own search language has the same operators as MailSpace's
  // search field (from:, has:attachment, after:, …): translated, so that
  // dates and flags follow MailSpace's rules (see shared/search-query.js).
  if (query) query = SearchQuery.toGmail(SearchQuery.parse(query));
  const base = `/messages?maxResults=${all ? MAX_RESULTS : Math.min(size, MAX_RESULTS)}&labelIds=${encodeURIComponent(folder)}` +
    (query ? `&q=${encodeURIComponent(query)}` : '') +
    (folder === 'TRASH' || folder === 'SPAM' ? '&includeSpamTrash=true' : '');
  let res;
  let ids = [];
  if (all) {
    // "All": follow the page tokens to the end.
    let token = '';
    do {
      res = await call(account, 'GET', base + (token ? `&pageToken=${token}` : ''));
      ids.push(...(res.messages || []).map((m) => m.id));
      token = res.nextPageToken || '';
    } while (token);
  } else {
    // The page tokens depend on the page size, so it is part of the key.
    const key = `${account.id}|${folder}|${query}|${size}`;
    const tokens = pageTokens.get(key) || [''];
    pageTokens.set(key, tokens);
    // Walk forward to the requested page if its token is not known yet.
    for (let p = page === 0 ? 0 : Math.min(page, tokens.length - 1); p <= page; p++) {
      if (p > 0 && !tokens[p]) return { total: 0, messages: [] };
      res = await call(account, 'GET', base + (tokens[p] ? `&pageToken=${tokens[p]}` : ''));
      tokens[p + 1] = res.nextPageToken || '';
    }
    ids = (res.messages || []).map((m) => m.id);
  }
  const meta = '?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To' +
    '&metadataHeaders=Message-ID&metadataHeaders=In-Reply-To' +
    '&metadataHeaders=X-Priority&metadataHeaders=Importance&metadataHeaders=Priority&metadataHeaders=X-MSMail-Priority';
  const messages = await mapLimit(ids, 8, (id) => call(account, 'GET', `/messages/${id}${meta}`));
  let total = res.resultSizeEstimate || messages.length;
  if (all) {
    total = messages.length;
  } else if (!query) {
    const label = await call(account, 'GET', `/labels/${encodeURIComponent(folder)}`).catch(() => null);
    if (label?.messagesTotal != null) total = label.messagesTotal;
  }
  const names = await userLabels(account).catch(() => new Map());
  return { total, messages: messages.map((m) => summary(m, names)) };
}

async function rawMessage(account, folder, uid) {
  const msg = await call(account, 'GET', `/messages/${encodeURIComponent(uid)}?format=raw`);
  return Buffer.from(msg.raw, 'base64url');
}

async function modify(account, uid, add = [], remove = []) {
  await call(account, 'POST', `/messages/${encodeURIComponent(uid)}/modify`, { addLabelIds: add, removeLabelIds: remove });
}

async function setFlags(account, folder, uid, flags) {
  const add = [], remove = [];
  if ('seen' in flags) (flags.seen ? remove : add).push('UNREAD');
  if ('flagged' in flags) (flags.flagged ? add : remove).push('STARRED');
  if (add.length || remove.length) await modify(account, uid, add, remove);
}

/**
 * Add and remove tags as Gmail labels (by name). A label that does not
 * exist yet is created, so the tag also appears in Gmail itself.
 * @returns {Promise<string[]>} the message's tags afterwards
 */
async function setTags(account, folder, uid, add = [], remove = []) {
  const lower = (x) => String(x).toLowerCase();
  let names = await userLabels(account, true);
  const idOf = (name) => [...names].find(([, n]) => lower(n) === lower(name))?.[0];
  const addIds = [];
  for (const tag of add) {
    if (!tag.name) continue;
    let id = idOf(tag.name);
    if (!id) {
      const created = await call(account, 'POST', '/labels', { name: tag.name, labelListVisibility: 'labelShow', messageListVisibility: 'show' });
      id = created.id;
      names = await userLabels(account, true);
    }
    addIds.push(id);
  }
  const removeIds = remove.map((tag) => idOf(tag.name)).filter(Boolean);
  if (addIds.length || removeIds.length) await modify(account, uid, addIds, removeIds);
  const msg = await call(account, 'GET', `/messages/${encodeURIComponent(uid)}?format=minimal`);
  return (msg.labelIds || []).filter((id) => names.has(id)).map((id) => names.get(id));
}

/** "Move" = swap labels. Trash has its own calls in the Gmail API. */
async function moveMessage(account, folder, uid, target) {
  const id = encodeURIComponent(uid);
  if (target === 'TRASH') { await call(account, 'POST', `/messages/${id}/trash`); return uid; }
  if (folder === 'TRASH') await call(account, 'POST', `/messages/${id}/untrash`);
  const removable = folder && !['TRASH', 'STARRED', 'SENT', 'DRAFT'].includes(folder) ? [folder] : [];
  await modify(account, uid, target === 'STARRED' ? ['STARRED'] : [target], removable);
  return uid; // Gmail message ids do not change when labels change
}

async function expunge(account, folder, uid) {
  await call(account, 'DELETE', `/messages/${encodeURIComponent(uid)}`);
}

async function append(account, folder, raw, flags = {}) {
  const data = Buffer.from(raw).toString('base64url');
  if (folder === 'DRAFT') {
    const draft = await call(account, 'POST', '/drafts', { message: { raw: data } });
    return { uid: draft.message?.id || null };
  }
  const labelIds = [folder];
  if (!flags.seen) labelIds.push('UNREAD');
  const msg = await call(account, 'POST', '/messages?internalDateSource=dateHeader', { raw: data, labelIds });
  return { uid: msg.id };
}

async function findByMessageId(account, folder, messageId) {
  const q = encodeURIComponent(`rfc822msgid:${messageId.replace(/[<>]/g, '')}`);
  const res = await call(account, 'GET', `/messages?q=${q}&labelIds=${encodeURIComponent(folder)}&includeSpamTrash=true`);
  return res.messages?.[0]?.id || null;
}

/** Full name of a label ("Parent/Child"), needed for nested labels. */
async function labelName(account, id) {
  return (await call(account, 'GET', `/labels/${encodeURIComponent(id)}`)).name;
}

async function createFolder(account, parent, name) {
  const full = parent ? `${await labelName(account, parent)}/${name}` : name;
  const label = await call(account, 'POST', '/labels', { name: full, labelListVisibility: 'labelShow', messageListVisibility: 'show' });
  return label.id;
}

async function renameFolder(account, folder, name) {
  const parts = (await labelName(account, folder)).split('/');
  parts[parts.length - 1] = name;
  await call(account, 'PATCH', `/labels/${encodeURIComponent(folder)}`, { name: parts.join('/') });
  return folder;
}

async function deleteFolder(account, folder) {
  await call(account, 'DELETE', `/labels/${encodeURIComponent(folder)}`);
}

/** Send a complete MIME message (Gmail removes the Bcc header itself). */
async function send(account, message, raw) {
  await call(account, 'POST', '/messages/send', { raw: Buffer.from(raw).toString('base64url') });
}

/** Delete messages of a label older than `days` days (permanently). */
async function purgeOlder(account, folder, days) {
  // days <= 0 takes every message with the label ("Empty trash"): no query.
  const q = days > 0 ? `&q=${encodeURIComponent(`older_than:${Math.max(1, Math.round(days))}d`)}` : '';
  const spamTrash = folder === 'TRASH' || folder === 'SPAM' ? '&includeSpamTrash=true' : '';
  let count = 0;
  // Always ask for the first page again: the deleted messages are gone from
  // the result, and a page token taken before a deletion would skip
  // messages. The round limit only guards against a server that keeps
  // returning the same ids.
  for (let round = 0; round < 1000; round++) {
    const res = await call(account, 'GET', `/messages?maxResults=500&labelIds=${encodeURIComponent(folder)}${q}${spamTrash}`);
    const ids = (res.messages || []).map((m) => m.id);
    if (!ids.length) break;
    await call(account, 'POST', '/messages/batchDelete', { ids });
    count += ids.length;
  }
  return count;
}

/** The Gmail API does not report the storage quota. */
async function quota() { return null; }

async function test(account) { await call(account, 'GET', '/profile'); }

async function close(accountId) {
  for (const key of pageTokens.keys()) if (key.startsWith(accountId + '|')) pageTokens.delete(key);
}

/**
 * Cheap change detection for the watcher (see watcher.js): Gmail numbers
 * every change of a mailbox with a growing "historyId". Only the changes
 * since the last known id are asked for, never the message list itself.
 * @param {string|null} cursor historyId of the previous call (null at first)
 * @returns {Promise<{cursor:string, changed:boolean}>}
 */
async function changes(account, cursor) {
  if (cursor) {
    try {
      const res = await call(account, 'GET', `/history?startHistoryId=${encodeURIComponent(cursor)}&maxResults=50`);
      return { cursor: String(res?.historyId || cursor), changed: (res?.history || []).length > 0 };
    } catch (err) {
      // 404: the id is too old (Gmail keeps about a week) - start anew.
      if (!/\(404\)/.test(err.message)) throw err;
    }
  }
  const profile = await call(account, 'GET', '/profile');
  return { cursor: String(profile.historyId), changed: !!cursor };
}

module.exports = {
  changes,
  name: 'gmail', TRASH: 'TRASH',
  listFolders, listMessages, rawMessage, setFlags, setTags, moveMessage, expunge, append,
  findByMessageId, createFolder, renameFolder, deleteFolder, send, purgeOlder, quota, test, close
};
