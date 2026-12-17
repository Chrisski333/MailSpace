'use strict';
/**
 * Microsoft Graph backend (Outlook.com, Hotmail, Live, Microsoft 365).
 *
 * An alternative to IMAP for Microsoft accounts: Graph uses HTTPS and the
 * Mail.ReadWrite / Mail.Send permissions, so it keeps working when
 * Outlook.com refuses IMAP sessions ("User is authenticated but not
 * connected"). Messages are always exchanged as complete MIME sources, so
 * the rest of the program does not need to know about Graph's JSON format.
 *
 * Folder "paths" are Graph folder ids, message "uids" are Graph message ids.
 */
const env = require('./env');
const { timedFetch } = require('./http');
const { pageSize } = require('./paging');
const SearchQuery = require('../../shared/search-query');

const BASE = 'https://graph.microsoft.com/v1.0/me';
/** Largest $top Graph accepts for messages. */
const MAX_TOP = 1000;
const SELECT = 'id,subject,from,toRecipients,receivedDateTime,isRead,flag,internetMessageId,conversationId,hasAttachments,importance,categories';

/** Well-known folder names of Graph and the roles the UI uses. */
const WELL_KNOWN = { inbox: 'inbox', sentitems: 'sent', drafts: 'drafts', deleteditems: 'trash', junkemail: 'junk', archive: 'archive' };

/**
 * Call the Graph API. Retries once with a fresh token after 401 and once
 * after a 429/503 throttling answer.
 * @returns {Promise<any>} parsed JSON, a Buffer (binary) or null (no content)
 */
async function call(account, method, url, { json, mime, binary } = {}, attempt = 0) {
  const token = await env.getAccessToken(account);
  const headers = { Authorization: `Bearer ${token}` };
  let body;
  if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  if (mime !== undefined) { headers['Content-Type'] = 'text/plain'; body = Buffer.from(mime).toString('base64'); }
  // Time limits for hanging connections, never for slow ones (see http.js).
  const res = await timedFetch(url.startsWith('http') ? url : BASE + url, { method, headers, body });
  if (res.status === 401 && attempt === 0) {
    await env.invalidate(account.id);
    return call(account, method, url, { json, mime, binary }, 1);
  }
  if ((res.status === 429 || res.status === 503) && attempt === 0) {
    const wait = Math.min(Number(res.headers.get('retry-after')) || 2, 30);
    await new Promise((r) => setTimeout(r, wait * 1000));
    return call(account, method, url, { json, mime, binary }, 1);
  }
  if (!res.ok) {
    const info = await res.json().catch(() => ({}));
    const err = new Error(`Microsoft Graph: ${info.error?.message || res.statusText} (${res.status})`);
    // Codes with a translated text in the window (ERROR_TEXTS in app.js).
    err.code = res.status === 401 || res.status === 403 ? 'REAUTH'
      : res.status === 404 ? 'NOT_FOUND' : res.status === 429 || res.status === 503 ? 'THROTTLED' : 'GRAPH';
    err.vars = { email: account.email || '', detail: ` (${info.error?.message || res.statusText})` };
    err.explained = true;
    throw err;
  }
  if (binary) return Buffer.from(await res.arrayBuffer());
  if (res.status === 204 || res.status === 202) return null;
  return res.json();
}

/** Follow @odata.nextLink pages and collect all values. */
async function all(account, url) {
  const out = [];
  let next = url;
  while (next) {
    const page = await call(account, 'GET', next);
    out.push(...(page.value || []));
    next = page['@odata.nextLink'];
  }
  return out;
}

/** Ids of the well-known folders, cached per account. */
const roleCache = new Map();
async function roles(account) {
  if (roleCache.has(account.id)) return roleCache.get(account.id);
  const map = new Map();
  await Promise.all(Object.entries(WELL_KNOWN).map(async ([name, role]) => {
    try { map.set((await call(account, 'GET', `/mailFolders/${name}?$select=id`)).id, role); } catch { /* not present */ }
  }));
  roleCache.set(account.id, map);
  return map;
}

async function listFolders(account) {
  const roleMap = await roles(account);
  const result = [];
  // Walk the folder tree depth-first so that subfolders follow their parent.
  async function walk(url, depth) {
    for (const f of await all(account, url)) {
      result.push({ path: f.id, name: f.displayName, role: roleMap.get(f.id) || 'folder', unseen: f.unreadItemCount || 0, depth });
      if (f.childFolderCount) await walk(`/mailFolders/${f.id}/childFolders?$top=100`, depth + 1);
    }
  }
  await walk('/mailFolders?$top=100', 0);
  return result;
}

/** Convert a Graph address object. */
const addr = (a) => ({ name: a?.emailAddress?.name || '', address: a?.emailAddress?.address || '' });

function summary(m) {
  return {
    uid: m.id,
    subject: m.subject || '',
    from: addr(m.from),
    to: (m.toRecipients || []).map(addr),
    date: m.receivedDateTime || new Date().toISOString(),
    seen: !!m.isRead,
    flagged: m.flag?.flagStatus === 'flagged',
    answered: false,
    size: 0,
    hasAttachments: !!m.hasAttachments,
    priority: m.importance === 'high' || m.importance === 'low' ? m.importance : '',
    messageId: m.internetMessageId || '',
    inReplyTo: '',
    threadId: m.conversationId || '',
    // Outlook categories serve as tags (by name).
    tags: Array.isArray(m.categories) ? m.categories.map(String) : []
  };
}

/**
 * One page of a folder, newest first.
 * @param {{pageSize?: number|'all'}} [opts] messages per page (see paging.js)
 */
async function listMessages(account, folder, page = 0, query = '', opts = {}) {
  const f = encodeURIComponent(folder);
  const size = pageSize(opts);
  const plan = query ? SearchQuery.toGraph(SearchQuery.parse(query)) : null;
  // Conditions Graph cannot check itself are checked on the results.
  const keep = (list) => (plan?.post ? list.filter((m) => SearchQuery.matches(m, plan.post)) : list);
  if (plan?.search) {
    // Words: $search (KQL), which supports neither $skip nor $orderby;
    // only one page is offered.
    if (page > 0) return { total: 0, messages: [] };
    const q = encodeURIComponent(`"${plan.search}"`);
    const res = await call(account, 'GET', `/mailFolders/${f}/messages?$search=${q}&$top=100&$select=${SELECT}`);
    const messages = keep((res.value || []).map(summary)).sort((a, b) => b.date.localeCompare(a.date));
    return { total: messages.length, messages };
  }
  if (plan?.filter) {
    // Only flags, dates and attachments: $filter, sorted and paged.
    const flt = `$filter=${encodeURIComponent(plan.filter)}&$orderby=receivedDateTime desc&$count=true&$select=${SELECT}`;
    if (size === Infinity) {
      if (page > 0) return { total: 0, messages: [] };
      const list = keep((await all(account, `/mailFolders/${f}/messages?$top=${MAX_TOP}&${flt}`)).map(summary));
      return { total: list.length, messages: list };
    }
    const res = await call(account, 'GET', `/mailFolders/${f}/messages?$top=${size}&$skip=${page * size}&${flt}`);
    const messages = keep((res.value || []).map(summary));
    const count = Number(res['@odata.count']);
    return { total: Number.isFinite(count) && !plan.post ? count : page * size + messages.length + (res['@odata.nextLink'] ? size : 0), messages };
  }
  const order = `$orderby=receivedDateTime desc&$select=${SELECT}`;
  if (size === Infinity) {
    // "All": Graph returns at most 1000 messages per request; the
    // following parts are fetched through @odata.nextLink.
    if (page > 0) return { total: 0, messages: [] };
    const list = await all(account, `/mailFolders/${f}/messages?$top=${MAX_TOP}&${order}`);
    return { total: list.length, messages: list.map(summary) };
  }
  const [box, res] = await Promise.all([
    call(account, 'GET', `/mailFolders/${f}?$select=totalItemCount`),
    call(account, 'GET', `/mailFolders/${f}/messages?$top=${size}&$skip=${page * size}&${order}`)
  ]);
  return { total: box.totalItemCount || 0, messages: (res.value || []).map(summary) };
}

async function rawMessage(account, folder, uid) {
  return call(account, 'GET', `/messages/${encodeURIComponent(uid)}/$value`, { binary: true });
}

async function setFlags(account, folder, uid, flags) {
  const patch = {};
  if ('seen' in flags) patch.isRead = !!flags.seen;
  if ('flagged' in flags) patch.flag = { flagStatus: flags.flagged ? 'flagged' : 'notFlagged' };
  if (Object.keys(patch).length) await call(account, 'PATCH', `/messages/${encodeURIComponent(uid)}`, { json: patch });
}

/**
 * Add and remove tags as Outlook categories (by name; Outlook and the web
 * app show them with the colour of the user's category list, if any).
 * Graph replaces the whole list, so it is read first.
 * @returns {Promise<string[]>} the message's categories afterwards
 */
async function setTags(account, folder, uid, add = [], remove = []) {
  const id = encodeURIComponent(uid);
  const cur = await call(account, 'GET', `/messages/${id}?$select=categories`);
  const lower = (x) => String(x).toLowerCase();
  const drop = new Set(remove.map((tag) => lower(tag.name)));
  const list = (cur?.categories || []).filter((c) => !drop.has(lower(c)));
  for (const tag of add) if (tag.name && !list.some((c) => lower(c) === lower(tag.name))) list.push(tag.name);
  await call(account, 'PATCH', `/messages/${id}`, { json: { categories: list } });
  return list;
}

/** Move a message; Graph gives the moved message a new id, which is returned. */
async function moveMessage(account, folder, uid, target) {
  const moved = await call(account, 'POST', `/messages/${encodeURIComponent(uid)}/move`, { json: { destinationId: target } });
  return moved?.id;
}

async function expunge(account, folder, uid) {
  await call(account, 'DELETE', `/messages/${encodeURIComponent(uid)}`);
}

/**
 * Store a MIME message in a folder. Graph can only create messages from MIME
 * as drafts (in the Drafts folder); for other folders the new message is
 * moved afterwards. Imported messages therefore keep Graph's draft marker.
 */
async function append(account, folder, raw, flags = {}) {
  const created = await call(account, 'POST', '/messages', { mime: raw });
  let id = created.id;
  const roleMap = await roles(account);
  if (roleMap.get(folder) !== 'drafts') id = await moveMessage(account, '', id, folder);
  if (flags.seen === false) await setFlags(account, folder, id, { seen: false });
  return { uid: id };
}

async function findByMessageId(account, folder, messageId) {
  const filter = encodeURIComponent(`internetMessageId eq '${messageId.replace(/'/g, "''")}'`);
  const res = await call(account, 'GET', `/mailFolders/${encodeURIComponent(folder)}/messages?$filter=${filter}&$select=id`);
  return res.value?.[0]?.id || null;
}

async function createFolder(account, parent, name) {
  const url = parent ? `/mailFolders/${encodeURIComponent(parent)}/childFolders` : '/mailFolders';
  return (await call(account, 'POST', url, { json: { displayName: name } })).id;
}

async function renameFolder(account, folder, name) {
  await call(account, 'PATCH', `/mailFolders/${encodeURIComponent(folder)}`, { json: { displayName: name } });
  return folder;
}

async function deleteFolder(account, folder) {
  await call(account, 'DELETE', `/mailFolders/${encodeURIComponent(folder)}`);
}

/** Send a complete MIME message; Graph files it in "Sent Items" itself. */
async function send(account, message, raw) {
  await call(account, 'POST', '/sendMail', { mime: raw });
}

/** Delete messages received more than `days` days ago (permanently). */
async function purgeOlder(account, folder, days) {
  // days <= 0 takes every message of the folder ("Empty trash"): no filter.
  const before = new Date(Date.now() - days * 86400000).toISOString();
  const filter = days > 0 ? `$filter=${encodeURIComponent(`receivedDateTime lt ${before}`)}&` : '';
  const url = `/mailFolders/${encodeURIComponent(folder)}/messages?${filter}$select=id&$top=100`;
  let count = 0;
  // The first page is asked for again after each round: following a
  // nextLink taken before the deletions would skip messages. The round
  // limit guards against a server that keeps returning the same ids.
  for (let round = 0; round < 1000; round++) {
    const res = await call(account, 'GET', url);
    const list = res.value || [];
    if (!list.length) break;
    for (const m of list) {
      // permanentDelete skips "Recoverable Items"; plain DELETE as fallback.
      await call(account, 'POST', `/messages/${encodeURIComponent(m.id)}/permanentDelete`)
        .catch(() => call(account, 'DELETE', `/messages/${encodeURIComponent(m.id)}`));
      count++;
    }
  }
  return count;
}

/** Graph has no mailbox quota for delegated mail permissions. */
async function quota() { return null; }

async function test(account) {
  roleCache.delete(account.id);
  await call(account, 'GET', '/mailFolders/inbox?$select=id');
}

async function close(accountId) { roleCache.delete(accountId); }

/**
 * Cheap change detection for the watcher (see watcher.js): two tiny
 * requests (counters of the inbox and the id of its newest message)
 * instead of the message list. A new, deleted or read message changes
 * this fingerprint.
 * @param {string|null} cursor fingerprint of the previous call (null at first)
 * @returns {Promise<{cursor:string, changed:boolean}>}
 */
async function changes(account, cursor) {
  const [box, latest] = await Promise.all([
    call(account, 'GET', '/mailFolders/inbox?$select=totalItemCount,unreadItemCount'),
    call(account, 'GET', '/mailFolders/inbox/messages?$top=1&$select=id&$orderby=receivedDateTime desc')
  ]);
  const fingerprint = `${box?.totalItemCount}|${box?.unreadItemCount}|${latest?.value?.[0]?.id || ''}`;
  return { cursor: fingerprint, changed: cursor != null && cursor !== fingerprint };
}

module.exports = {
  changes,
  name: 'graph', TRASH: 'deleteditems',
  listFolders, listMessages, rawMessage, setFlags, setTags, moveMessage, expunge, append,
  findByMessageId, createFolder, renameFolder, deleteFolder, send, purgeOlder, quota, test, close
};
