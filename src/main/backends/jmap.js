'use strict';
/**
 * JMAP backend (RFC 8620 core, RFC 8621 mail), e.g. Fastmail, Stalwart,
 * Cyrus IMAP 3.x and Apache James.
 *
 * JMAP is the modern successor of IMAP and SMTP: a single HTTPS endpoint
 * takes JSON requests for mailboxes, messages and sending. This backend
 * implements the same interface as the others (see imap.js), so the rest
 * of MailSpace does not need to know about JMAP:
 *
 *  - folder "paths" are JMAP Mailbox ids, message "uids" are JMAP Email ids
 *    (both strings that stay the same when a message is moved);
 *  - message sources are always exchanged as complete MIME (RFC 5322)
 *    blobs: download through the session's downloadUrl, upload through its
 *    uploadUrl followed by Email/import;
 *  - flags and tags are JMAP keywords ($seen, $flagged, $answered, $junk,
 *    and the user's own words, the same keywords IMAP servers use);
 *  - sending is an EmailSubmission: no SMTP server is needed.
 *
 * Connection settings: account.incoming.host is the server name (for
 * example api.fastmail.com) or the complete URL of the JMAP session
 * resource. A server name is completed to https://<host>/.well-known/jmap
 * (RFC 8620, section 2.2); with "encryption" switched off (local test
 * servers) http is used. Sign-in: user name and password (HTTP Basic) or an
 * API token (HTTP Bearer, required by Fastmail), see headers().
 */
const env = require('./env');
const { timedFetch } = require('./http');
const { pageSize } = require('./paging');
const { priorityOf } = require('./msginfo');
const addressparser = require('nodemailer/lib/addressparser');
const SearchQuery = require('../../shared/search-query');

/** Capabilities used in the requests. */
const CORE = 'urn:ietf:params:jmap:core';
const MAIL = 'urn:ietf:params:jmap:mail';
const SUBMISSION = 'urn:ietf:params:jmap:submission';
const QUOTA = 'urn:ietf:params:jmap:quota';
/** Fastmail's masked (disposable) e-mail addresses: https://www.fastmail.com/dev/maskedemail */
const MASKED = 'https://www.fastmail.com/dev/maskedemail';

/** Ids per Email/get and Email/set call (the RFC asks servers for at least 500). */
const CHUNK = 500;

/** Keywords that are flags, not tags (RFC 8621 section 4.1.1 and IANA registry). */
const SYSTEM_KEYWORDS = new Set(['$seen', '$flagged', '$answered', '$draft', '$forwarded', '$junk', '$notjunk',
  '$phishing', '$mdnsent', '$recent', '$deleted', '$important', '$muted', '$followed', '$memo', '$hasmemo',
  '$hasattachment', '$hasnoattachment', '$autosent', '$unsubscribed', '$canunsubscribe', '$imported', '$istrusted']);

/** Properties of an Email needed for the message list (a "summary"). */
const LIST_PROPERTIES = ['id', 'threadId', 'keywords', 'size', 'receivedAt', 'messageId', 'inReplyTo', 'from', 'to',
  'subject', 'hasAttachment', 'header:X-Priority:asText', 'header:Importance:asText', 'header:Priority:asText'];

/* ------------------------------------------------------------------ */
/* Session and requests                                                */
/* ------------------------------------------------------------------ */

/**
 * URL of the JMAP session resource of an account.
 *  - "https://…" or "http://…" in the host field is used as it is;
 *  - otherwise https://<host>[:port]/.well-known/jmap (http without
 *    encryption; the port only when it is not the default one).
 */
function sessionUrl(account) {
  const host = String(account.incoming?.host || '').trim();
  if (/^https?:\/\//i.test(host)) return host;
  const secure = account.incoming?.secure !== false;
  const port = Number(account.incoming?.port) || 0;
  const standard = secure ? 443 : 80;
  return `${secure ? 'https' : 'http'}://${host}${port && port !== standard ? `:${port}` : ''}/.well-known/jmap`;
}

/** Authorization header: Bearer for API tokens, Basic for passwords. */
function headers(account, extra = {}) {
  const secret = String(account.secret || '');
  const user = account.username || account.email || '';
  const auth = account.authType === 'token'
    ? `Bearer ${secret}`
    : `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}`;
  return { Authorization: auth, Accept: 'application/json', ...extra };
}

/**
 * Turn a failed HTTP answer or network error into an error mail.js
 * understands (see explain() there): authentication problems, server not
 * found, connection refused.
 */
function failure(res, detail) {
  const err = new Error(`JMAP: ${detail || res?.statusText || 'request failed'}${res ? ` (${res.status})` : ''}`);
  if (res && (res.status === 401 || res.status === 403)) {
    err.authenticationFailed = true;
    err.response = `${res.status} ${res.statusText || ''}`.trim();
  } else if (res?.status === 404) err.code = 'NOT_FOUND';
  return err;
}

/** fetch() with the time limits of http.js; network errors keep their code. */
async function request(url, init) {
  try {
    return await timedFetch(url, init);
  } catch (err) {
    // Node's fetch wraps the system error ("fetch failed", cause.code).
    if (err.cause?.code && !err.code) {
      err.code = err.cause.code;
      if (err.cause.hostname) err.hostname = err.cause.hostname;
    }
    throw err;
  }
}

/** Session per account id (fetched once, again after errors). */
const sessions = new Map();

/**
 * The account's JMAP session: URLs of the API, downloads and uploads, and
 * the id of the mail account inside it (the primary account for mail).
 */
async function session(account) {
  const known = sessions.get(account.id);
  if (known) return known;
  const res = await request(sessionUrl(account), { headers: headers(account) });
  if (!res.ok) throw failure(res, 'the session resource was not available');
  const data = await res.json().catch(() => null);
  if (!data?.apiUrl || !data.capabilities?.[MAIL]) throw failure(null, 'the server does not offer JMAP mail');
  const accountId = data.primaryAccounts?.[MAIL] || Object.keys(data.accounts || {})[0];
  if (!accountId) throw failure(null, 'no mail account in the JMAP session');
  // Relative URLs are allowed in the session resource (resolved against it).
  const base = res.url || sessionUrl(account);
  const abs = (u) => (u ? new URL(u, base).toString() : '');
  const s = {
    apiUrl: abs(data.apiUrl),
    downloadUrl: abs(data.downloadUrl).replace(/%7B/gi, '{').replace(/%7D/gi, '}'),
    uploadUrl: abs(data.uploadUrl).replace(/%7B/gi, '{').replace(/%7D/gi, '}'),
    accountId,
    submission: !!data.capabilities[SUBMISSION] && !!data.accounts?.[accountId]?.accountCapabilities?.[SUBMISSION],
    quota: !!data.capabilities[QUOTA],
    // Fastmail: the account holding the masked addresses (only when the
    // API token was created with the "Masked Email" permission).
    maskedAccountId: data.capabilities[MASKED]
      ? (data.primaryAccounts?.[MASKED] || (data.accounts?.[accountId]?.accountCapabilities?.[MASKED] ? accountId : ''))
      : '',
    maxObjects: Math.min(CHUNK, Number(data.capabilities[CORE]?.maxObjectsInGet) || CHUNK)
  };
  sessions.set(account.id, s);
  return s;
}

/** Fill a URL template of the session (RFC 6570 level 1, as JMAP uses). */
function fillTemplate(template, values) {
  return template.replace(/\{(\w+)\}/g, (m, k) => encodeURIComponent(values[k] ?? ''));
}

/**
 * Send method calls to the API and return their answers by call id.
 * A method error ("error" answer) fails the whole call with its type.
 * @param {Array<[string, object, string]>} calls [name, arguments, call id]
 * @returns {Promise<Map<string, object>>} call id -> arguments of the answer
 */
async function api(account, calls, using = [CORE, MAIL], attempt = 0) {
  const s = await session(account);
  // Every method works on the account's mail account.
  const methodCalls = calls.map(([name, args, id]) => [name, { accountId: s.accountId, ...args }, id]);
  const res = await request(s.apiUrl, {
    method: 'POST',
    headers: headers(account, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ using, methodCalls })
  });
  // A changed session (new URLs after a server move) is fetched again once.
  if (!res.ok && attempt === 0 && res.status !== 401 && res.status !== 403) {
    sessions.delete(account.id);
    return api(account, calls, using, 1);
  }
  if (!res.ok) {
    const info = await res.json().catch(() => ({}));
    throw failure(res, info.detail || info.title || info.type);
  }
  const data = await res.json();
  const out = new Map();
  for (const [name, args, id] of data.methodResponses || []) {
    if (name === 'error') {
      const err = new Error(`JMAP: ${args.description || args.type || 'method failed'}`);
      err.jmapType = args.type;
      if (args.type === 'notFound' || args.type === 'stateMismatch') err.code = 'NOT_FOUND';
      throw err;
    }
    // Results of one id may come in several parts (e.g. implicit calls).
    out.set(id, out.has(id) ? { ...out.get(id), ...args } : args);
  }
  return out;
}

/** Throw when an /set call did not do what was asked. */
function checkSet(result, what) {
  const problems = { ...(result?.notCreated || {}), ...(result?.notUpdated || {}), ...(result?.notDestroyed || {}) };
  const first = Object.values(problems)[0];
  if (first) {
    const err = new Error(`JMAP: ${what} failed (${first.description || first.type || 'error'})`);
    err.jmapType = first.type;
    if (first.type === 'notFound') err.code = 'NOT_FOUND';
    throw err;
  }
  return result;
}

/** Upload a blob (a MIME message) and return its blob id. */
async function upload(account, raw, type = 'message/rfc822') {
  const s = await session(account);
  const res = await request(fillTemplate(s.uploadUrl, { accountId: s.accountId }), {
    method: 'POST', headers: headers(account, { 'Content-Type': type }), body: Buffer.from(raw)
  });
  if (!res.ok) throw failure(res, 'upload failed');
  return (await res.json()).blobId;
}

/* ------------------------------------------------------------------ */
/* Folders                                                             */
/* ------------------------------------------------------------------ */

/** JMAP mailbox roles (RFC 8621 / IANA) and the roles the window knows. */
const ROLES = { inbox: 'inbox', sent: 'sent', drafts: 'drafts', trash: 'trash', junk: 'junk', archive: 'archive' };

async function mailboxes(account) {
  const r = await api(account, [['Mailbox/get', { ids: null, properties: ['id', 'name', 'parentId', 'role', 'sortOrder', 'unreadEmails', 'totalEmails'] }, 'm']]);
  return r.get('m').list || [];
}

async function listFolders(account) {
  const list = await mailboxes(account);
  const children = new Map();
  for (const m of list) {
    const parent = m.parentId || '';
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(m);
  }
  const order = (a, b) => (a.sortOrder || 0) - (b.sortOrder || 0) || String(a.name).localeCompare(String(b.name));
  const result = [];
  // Depth-first, so that subfolders follow their parent (like the others).
  const walk = (parent, depth) => {
    for (const m of (children.get(parent) || []).sort(order)) {
      result.push({ path: m.id, name: m.name, role: ROLES[m.role] || 'folder', unseen: m.unreadEmails || 0, depth });
      walk(m.id, depth + 1);
    }
  };
  walk('', 0);
  // Mailboxes whose parent is unknown (not shared with us) at the top.
  const seen = new Set(result.map((f) => f.path));
  for (const m of list.filter((x) => !seen.has(x.id)).sort(order)) {
    result.push({ path: m.id, name: m.name, role: ROLES[m.role] || 'folder', unseen: m.unreadEmails || 0, depth: 0 });
  }
  return result;
}

/** Id of the mailbox with a role ('drafts', 'sent', ...), or null. */
async function mailboxByRole(account, role) {
  return (await mailboxes(account)).find((m) => m.role === role)?.id || null;
}

async function createFolder(account, parent, name) {
  const r = await api(account, [['Mailbox/set', { create: { f: { name, parentId: parent || null } } }, 's']]);
  return checkSet(r.get('s'), 'creating the folder').created.f.id;
}

async function renameFolder(account, folder, name) {
  const r = await api(account, [['Mailbox/set', { update: { [folder]: { name } } }, 's']]);
  checkSet(r.get('s'), 'renaming the folder');
  return folder; // ids do not change
}

async function deleteFolder(account, folder) {
  // The folder goes together with its messages and its subfolders. JMAP
  // refuses to delete a mailbox that still has children, so the deepest
  // subfolders are listed first.
  const list = await mailboxes(account);
  const order = [];
  const walk = (id) => { for (const m of list.filter((x) => x.parentId === id)) walk(m.id); order.push(id); };
  walk(folder);
  const r = await api(account, [['Mailbox/set', { destroy: order, onDestroyRemoveEmails: true }, 's']]);
  checkSet(r.get('s'), 'deleting the folder');
}

/* ------------------------------------------------------------------ */
/* Messages                                                            */
/* ------------------------------------------------------------------ */

/** "<id>" form of Message-IDs, as IMAP envelopes give them. */
const bracket = (ids) => (Array.isArray(ids) && ids[0] ? `<${String(ids[0]).replace(/^<|>$/g, '')}>` : '');
const addrOf = (a) => ({ name: a?.name || '', address: a?.email || '' });

/** Convert a JMAP Email into a list summary (see imap.js). */
function summary(e) {
  const kw = e.keywords || {};
  const lower = (name) => e[`header:${name}:asText`];
  return {
    uid: e.id,
    subject: e.subject || '',
    from: addrOf(e.from?.[0]),
    to: (e.to || []).map(addrOf),
    date: e.receivedAt || new Date().toISOString(),
    seen: !!kw.$seen,
    flagged: !!kw.$flagged,
    answered: !!kw.$answered,
    size: e.size || 0,
    hasAttachments: !!e.hasAttachment,
    priority: priorityOf((name) => ({ 'x-priority': lower('X-Priority'), importance: lower('Importance'), priority: lower('Priority') })[name]),
    messageId: bracket(e.messageId),
    inReplyTo: bracket(e.inReplyTo),
    threadId: e.threadId || '',
    // Own keywords are tags (the same words IMAP servers store).
    tags: Object.keys(kw).filter((k) => kw[k] && !SYSTEM_KEYWORDS.has(k.toLowerCase()))
  };
}

/** Summaries of some Email ids, in the order of the ids. */
async function getSummaries(account, ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const r = await api(account, [['Email/get', { ids: ids.slice(i, i + CHUNK), properties: LIST_PROPERTIES }, 'g']]);
    const byId = new Map((r.get('g').list || []).map((e) => [e.id, e]));
    for (const id of ids.slice(i, i + CHUNK)) if (byId.has(id)) out.push(summary(byId.get(id)));
  }
  return out;
}

/**
 * One page of a folder, newest first (Email/query with Email/get through a
 * back reference: one round trip per page).
 * @param {{pageSize?: number|'all'}} [opts] messages per page (see paging.js)
 */
async function listMessages(account, folder, page = 0, query = '', opts = {}) {
  const size = pageSize(opts);
  // The search text may use operators (from:, is:unread, after:, …), which
  // JMAP's filter conditions express directly (see shared/search-query.js).
  const filter = query ? SearchQuery.toJmap(SearchQuery.parse(String(query)), folder) : { inMailbox: folder };
  const sort = [{ property: 'receivedAt', isAscending: false }];
  const s = await session(account);
  if (size === Infinity) {
    // "All": as many pages as needed, each as large as the server allows.
    if (page > 0) return { total: 0, messages: [] };
    const messages = [];
    let total = 0;
    for (let position = 0; position < 1e6;) {
      const r = await api(account, [['Email/query', { filter, sort, position, limit: s.maxObjects, calculateTotal: true }, 'q']]);
      const q = r.get('q');
      total = q.total ?? total;
      const ids = q.ids || [];
      messages.push(...await getSummaries(account, ids));
      position += ids.length;
      if (!ids.length || position >= total) break;
    }
    return { total: messages.length, messages };
  }
  const r = await api(account, [
    ['Email/query', { filter, sort, position: page * size, limit: size, calculateTotal: true }, 'q'],
    ['Email/get', { '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' }, properties: LIST_PROPERTIES }, 'g']
  ]);
  const ids = r.get('q').ids || [];
  const byId = new Map((r.get('g').list || []).map((e) => [e.id, e]));
  return { total: r.get('q').total ?? ids.length, messages: ids.filter((id) => byId.has(id)).map((id) => summary(byId.get(id))) };
}

/** The complete MIME source of a message. */
async function rawMessage(account, folder, uid) {
  const s = await session(account);
  const r = await api(account, [['Email/get', { ids: [uid], properties: ['blobId', 'mailboxIds'] }, 'g']]);
  const email = r.get('g').list?.[0];
  // Some servers (Stalwart) still answer for a destroyed message for a
  // while, but without any mailbox: it counts as gone.
  const inMailbox = email && Object.values(email.mailboxIds || {}).some(Boolean);
  if (!email?.blobId || !inMailbox) throw Object.assign(new Error('JMAP: message not found'), { code: 'NOT_FOUND' });
  const blobId = email.blobId;
  const url = fillTemplate(s.downloadUrl, { accountId: s.accountId, blobId, name: 'message.eml', type: 'message/rfc822' });
  const res = await request(url, { headers: headers(account, { Accept: 'message/rfc822' }) });
  if (!res.ok) throw failure(res, 'download failed');
  return Buffer.from(await res.arrayBuffer());
}

/** Set or clear keywords of a message ("keywords/<word>" patches). */
async function patchKeywords(account, uid, changes) {
  const patch = {};
  for (const [kw, on] of Object.entries(changes)) patch[`keywords/${kw}`] = on ? true : null;
  if (!Object.keys(patch).length) return;
  const r = await api(account, [['Email/set', { update: { [uid]: patch } }, 's']]);
  checkSet(r.get('s'), 'changing the message');
}

/** flags: { seen?, flagged?, answered?, junk? } */
async function setFlags(account, folder, uid, flags) {
  const map = { seen: '$seen', flagged: '$flagged', answered: '$answered' };
  const changes = {};
  for (const [k, kw] of Object.entries(map)) if (k in flags) changes[kw] = !!flags[k];
  // "Mark as spam" teaches the server's filter, like IMAP $Junk/$NotJunk.
  if ('junk' in flags) { changes.$junk = !!flags.junk; changes.$notjunk = !flags.junk; }
  await patchKeywords(account, uid, changes);
}

/**
 * Add and remove tags (keywords, by the tag's keyword as IMAP servers
 * store it). @returns {Promise<string[]>} the message's tags afterwards
 */
async function setTags(account, folder, uid, add = [], remove = []) {
  const changes = {};
  for (const tag of remove) if (tag.keyword) changes[tag.keyword] = false;
  for (const tag of add) if (tag.keyword) changes[tag.keyword] = true;
  await patchKeywords(account, uid, changes);
  const r = await api(account, [['Email/get', { ids: [uid], properties: ['keywords'] }, 'g']]);
  const kw = r.get('g').list?.[0]?.keywords || {};
  return Object.keys(kw).filter((k) => kw[k] && !SYSTEM_KEYWORDS.has(k.toLowerCase()));
}

/** Move a message: it leaves all its mailboxes for the target. Its id stays. */
async function moveMessage(account, folder, uid, target) {
  const r = await api(account, [['Email/set', { update: { [uid]: { mailboxIds: { [target]: true } } } }, 's']]);
  checkSet(r.get('s'), 'moving the message');
  return uid;
}

/** Delete permanently. */
async function expunge(account, folder, uid) {
  const r = await api(account, [['Email/set', { destroy: [uid] }, 's']]);
  checkSet(r.get('s'), 'deleting the message');
}

/** The Date header of a MIME source as JMAP UTCDate, or null. */
function dateOf(raw) {
  const text = Buffer.from(raw).subarray(0, 64 * 1024).toString('latin1');
  const head = text.split(/\r?\n\r?\n/)[0];
  const m = /^Date:[ \t]*([^\r\n]*(?:\r?\n[ \t][^\r\n]*)*)/im.exec(head);
  const d = m ? new Date(m[1].replace(/\r?\n[ \t]/g, ' ').replace(/\([^)]*\)/g, '').trim()) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString().replace(/\.\d+Z$/, 'Z') : null;
}

/**
 * Store a MIME message in a folder: upload, then Email/import.
 * @returns {Promise<{uid: string}>}
 */
async function append(account, folder, raw, flags = {}) {
  const blobId = await upload(account, raw);
  const keywords = {};
  if (flags.seen !== false) keywords.$seen = true;
  if (flags.draft) keywords.$draft = true;
  if (flags.flagged) keywords.$flagged = true;
  // Keep the message's own date (imported and restored messages), like
  // the internal date of IMAP APPEND; without one the server uses "now".
  const date = dateOf(raw);
  const email = { blobId, mailboxIds: { [folder]: true }, keywords, ...(date ? { receivedAt: date } : {}) };
  const r = await api(account, [['Email/import', { emails: { i: email } }, 'i']]);
  return { uid: checkSet(r.get('i'), 'storing the message').created.i.id };
}

async function findByMessageId(account, folder, messageId) {
  const id = String(messageId || '').replace(/^<|>$/g, '');
  if (!id) return null;
  const r = await api(account, [['Email/query', { filter: { inMailbox: folder, header: ['Message-ID', id] }, limit: 1 }, 'q']]);
  return r.get('q').ids?.[0] || null;
}

/* ------------------------------------------------------------------ */
/* Sending                                                             */
/* ------------------------------------------------------------------ */

/** Addresses of a Nodemailer address field (strings or objects). */
function addresses(field) {
  const out = [];
  for (const part of [].concat(field || [])) {
    if (typeof part === 'object' && part?.address) { out.push(part.address); continue; }
    for (const a of addressparser(String(part || ''), { flatten: true })) if (a.address) out.push(a.address);
  }
  return out;
}

/**
 * The MIME source without its Bcc header (with folded lines): the copy
 * that goes to the recipients must not show the blind copies. mail.js
 * keeps Bcc in the source for the own copy in "Sent".
 */
function withoutBcc(raw) {
  const text = Buffer.from(raw).toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  if (end < 0) return Buffer.from(raw);
  const head = text.slice(0, end).replace(/^Bcc:[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*\r?\n?/gim, '');
  return Buffer.from(head + text.slice(end), 'latin1');
}

/**
 * The JMAP identity to send from: the one with the From address (or a
 * matching "*@domain" identity). Servers that create no identities by
 * themselves (e.g. Stalwart) get one for the address; the server checks
 * that the account may use it. Otherwise the first identity is used.
 */
async function identityFor(account, from, name) {
  const using = [CORE, MAIL, SUBMISSION];
  const ids = await api(account, [['Identity/get', { ids: null }, 'i']], using);
  const identities = ids.get('i').list || [];
  const lower = from.toLowerCase();
  const match = identities.find((x) => String(x.email).toLowerCase() === lower) ||
    identities.find((x) => String(x.email).startsWith('*@') && lower.endsWith(String(x.email).slice(1).toLowerCase()));
  if (match) return match;
  try {
    const r = await api(account, [['Identity/set', { create: { n: { name: name || account.name || '', email: from } } }, 's']], using);
    const created = checkSet(r.get('s'), 'creating the sender identity').created.n;
    return { ...created, email: from };
  } catch (err) {
    if (identities[0]) return identities[0];
    throw err;
  }
}

/**
 * Send a message through an EmailSubmission:
 *  1. the source without Bcc is imported into Drafts (marked as draft)
 *     and submitted; the server removes it again once it is sent
 *     (onSuccessDestroyEmail);
 *  2. the complete source (with Bcc) is filed in Sent as the own copy.
 * The sender identity is the JMAP identity with the From address, else
 * the first one; the server may refuse addresses it does not know.
 */
async function send(account, message, raw, sentFolder) {
  const s = await session(account);
  if (!s.submission) throw Object.assign(new Error('JMAP: this server does not allow sending (no submission capability).'), { code: 'NO_SUBMISSION' });
  const from = addresses(message.from)[0] || account.email;
  const rcpt = [...new Set([...addresses(message.to), ...addresses(message.cc), ...addresses(message.bcc)])];
  if (!rcpt.length) throw new Error('JMAP: no recipients');

  const identity = await identityFor(account, from, addressparser(String([].concat(message.from || '')[0] || ''))[0]?.name || '');

  const drafts = await mailboxByRole(account, 'drafts');
  const outbox = drafts || sentFolder || await mailboxByRole(account, 'inbox');
  const blobId = await upload(account, withoutBcc(raw));
  const r = await api(account, [
    ['Email/import', { emails: { e: { blobId, mailboxIds: { [outbox]: true }, keywords: { $seen: true, $draft: true } } } }, 'i'],
    ['EmailSubmission/set', {
      create: { s: { identityId: identity.id, emailId: '#e', envelope: { mailFrom: { email: from }, rcptTo: rcpt.map((email) => ({ email })) } } },
      onSuccessDestroyEmail: ['#s']
    }, 's']
  ], [CORE, MAIL, SUBMISSION]);
  checkSet(r.get('i'), 'preparing the message');
  checkSet(r.get('s'), 'sending');
  // Own copy in Sent (complete, with Bcc).
  if (sentFolder) await append(account, sentFolder, raw, { seen: true }).catch(() => {});
}

/* ------------------------------------------------------------------ */
/* Masked e-mail addresses (Fastmail)                                   */
/* ------------------------------------------------------------------ */

/*
 * Fastmail creates disposable addresses on request ("Masked Email"): mail
 * to them arrives in the normal inbox, and each one can be switched off or
 * deleted when a shop or website starts sending spam - without giving away
 * the real address. The JMAP extension is Fastmail's own
 * (https://www.fastmail.com/dev/maskedemail): MaskedEmail objects with
 * email, state (pending | enabled | disabled | deleted), forDomain,
 * description, createdAt and lastMessageAt. The API token needs the
 * "Masked Email" permission (Fastmail: Settings -> Privacy & Security ->
 * Integrations -> API tokens).
 */

/** The session's masked-email account, or an error the window explains. */
async function maskedAccount(account) {
  const s = await session(account);
  if (!s.maskedAccountId) {
    // Maybe the token was given the permission after the session was read.
    sessions.delete(account.id);
    const again = await session(account);
    if (!again.maskedAccountId) {
      throw Object.assign(new Error('This account offers no masked e-mail addresses (Fastmail API token with the "Masked Email" permission needed).'), { code: 'MASKED_UNSUPPORTED' });
    }
    return again.maskedAccountId;
  }
  return s.maskedAccountId;
}

/** A masked address as the window shows it. */
const maskedOf = (x) => ({
  id: String(x.id), email: String(x.email || ''), state: String(x.state || 'enabled'),
  forDomain: String(x.forDomain || ''), description: String(x.description || ''),
  createdAt: x.createdAt || '', lastMessageAt: x.lastMessageAt || ''
});

/** All masked addresses of the account (deleted ones left out), newest first. */
async function maskedList(account) {
  const accountId = await maskedAccount(account);
  const r = await api(account, [['MaskedEmail/get', { accountId, ids: null }, 'g']], [CORE, MASKED]);
  return (r.get('g').list || [])
    .filter((x) => x.state !== 'deleted')
    .map(maskedOf)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/**
 * Create a masked address.
 * @param {{forDomain?: string, description?: string}} info what it is for
 *        (shown by Fastmail; forDomain is the website, e.g. https://shop.example)
 */
async function maskedCreate(account, info = {}) {
  const accountId = await maskedAccount(account);
  const create = {
    state: 'enabled',
    forDomain: String(info.forDomain || '').slice(0, 500),
    description: String(info.description || '').slice(0, 500)
  };
  const r = await api(account, [['MaskedEmail/set', { accountId, create: { m: create } }, 's']], [CORE, MASKED]);
  const created = checkSet(r.get('s'), 'creating the masked address').created?.m;
  if (!created?.email) throw new Error('JMAP: the server did not return the new address');
  return maskedOf({ ...create, ...created });
}

/** Switch a masked address on or off, or delete it ('enabled' | 'disabled' | 'deleted'). */
async function maskedSetState(account, id, state) {
  if (!['enabled', 'disabled', 'deleted'].includes(state)) throw new Error('Invalid state');
  const accountId = await maskedAccount(account);
  const r = await api(account, [['MaskedEmail/set', { accountId, update: { [id]: { state } } }, 's']], [CORE, MASKED]);
  checkSet(r.get('s'), 'changing the masked address');
}

/* ------------------------------------------------------------------ */
/* Cleaning up, quota, test, change detection                          */
/* ------------------------------------------------------------------ */

/** Delete messages received more than `days` days ago (0 = all). */
async function purgeOlder(account, folder, days) {
  const filter = { inMailbox: folder };
  if (days > 0) filter.before = new Date(Date.now() - days * 86400000).toISOString().replace(/\.\d+Z$/, 'Z');
  let count = 0;
  // Always the first ids again: the destroyed ones are gone from the result.
  for (let round = 0; round < 1000; round++) {
    const r = await api(account, [['Email/query', { filter, limit: CHUNK }, 'q']]);
    const ids = r.get('q').ids || [];
    if (!ids.length) break;
    const d = await api(account, [['Email/set', { destroy: ids }, 'd']]);
    const destroyed = d.get('d').destroyed || [];
    count += destroyed.length;
    if (!destroyed.length) break; // nothing could be deleted: stop
  }
  return count;
}

/** Storage used and allowed (RFC 9425 quotas, if the server has them). */
async function quota(account) {
  const s = await session(account);
  if (!s.quota) return null;
  const r = await api(account, [['Quota/get', { ids: null }, 'q']], [CORE, QUOTA]).catch(() => null);
  const q = (r?.get('q')?.list || []).find((x) => x.resourceType === 'octets' && (x.scope === 'account' || !x.scope));
  return q && q.hardLimit ? { used: Number(q.used) || 0, limit: Number(q.hardLimit) } : null;
}

async function test(account) {
  sessions.delete(account.id);
  await mailboxes(account);
}

async function close(accountId) { sessions.delete(accountId); }

/**
 * Cheap change detection for the watcher (watch.js): the state string of
 * the account's Emails changes with every new, changed or deleted message.
 * @param {string|null} cursor state of the previous call (null at first)
 * @returns {Promise<{cursor:string, changed:boolean}>}
 */
async function changes(account, cursor) {
  const r = await api(account, [['Email/get', { ids: [], properties: ['id'] }, 'g']]);
  const state = String(r.get('g').state || '');
  return { cursor: state, changed: cursor != null && cursor !== state };
}

/* ------------------------------------------------------------------ */
/* Out-of-office reply (RFC 8621 section 8: VacationResponse)          */
/* ------------------------------------------------------------------ */

const VACATION = 'urn:ietf:params:jmap:vacationresponse';

/** "YYYY-MM-DD" (local day) as the UTC start / end of that day for JMAP. */
const dayStart = (d) => (d ? new Date(`${d}T00:00:00`).toISOString().replace(/\.\d+Z$/, 'Z') : null);
const dayEnd = (d) => (d ? new Date(`${d}T23:59:59`).toISOString().replace(/\.\d+Z$/, 'Z') : null);
/** A JMAP UTCDate as local "YYYY-MM-DD". */
const localDay = (s) => {
  if (!s) return '';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** The reply as the form of vacation.js: { enabled, start, end, subject, message }. */
async function vacationGet(account) {
  const r = await api(account, [['VacationResponse/get', { ids: ['singleton'] }, 'v']], [CORE, VACATION]);
  const v = r.get('v').list?.[0] || {};
  return { enabled: !!v.isEnabled, start: localDay(v.fromDate), end: localDay(v.toDate), subject: v.subject || '', message: v.textBody || '' };
}

/** Store the reply (form already checked by vacation.clean). */
async function vacationSet(account, v) {
  const patch = {
    isEnabled: !!v.enabled, fromDate: dayStart(v.start), toDate: dayEnd(v.end),
    subject: v.subject || null, textBody: v.message || null, htmlBody: null
  };
  // The RFC says the "singleton" object always exists; some servers
  // (Stalwart) only have it once it was created, so it is created then.
  const using = [CORE, VACATION];
  const cur = await api(account, [['VacationResponse/get', { ids: ['singleton'] }, 'v']], using);
  const exists = (cur.get('v').list || []).length > 0;
  const args = exists ? { update: { singleton: patch } } : { create: { singleton: patch } };
  const r = await api(account, [['VacationResponse/set', args, 's']], using);
  checkSet(r.get('s'), 'storing the out-of-office reply');
}

module.exports = {
  vacationGet, vacationSet,
  maskedList, maskedCreate, maskedSetState,
  changes,
  name: 'jmap', TRASH: undefined,
  listFolders, listMessages, rawMessage, setFlags, setTags, moveMessage, expunge, append,
  findByMessageId, createFolder, renameFolder, deleteFolder, send, purgeOlder, quota, test, close,
  // for the tests
  sessionUrl, withoutBcc, summary, dateOf
};
