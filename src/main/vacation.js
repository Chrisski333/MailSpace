'use strict';
/**
 * Out-of-office reply (point 22 of the feature list), stored on the mail
 * server so that it is sent while MailSpace is not running:
 *
 *  - Gmail: the vacation responder of the Gmail API (users.settings.vacation)
 *  - Outlook.com and Microsoft 365: the automatic replies of the mailbox
 *    settings in Microsoft Graph (automaticRepliesSetting)
 *  - JMAP accounts (Fastmail, Stalwart, ...): the VacationResponse object
 *    of JMAP itself (see backends/jmap.js)
 *  - other IMAP and POP3 servers: a Sieve "vacation" rule, stored with
 *    ManageSieve (see managesieve.js; e.g. Dovecot/Pigeonhole, mailbox.org,
 *    Posteo, Fastmail, Nextcloud-hosted mail)
 *
 * Gmail and Microsoft need a permission the mail access does not include:
 * MailSpace asks for it with a one-time sign-in when the dialog is opened
 * (like the contacts import); the access token is kept in memory for a few
 * minutes only, no further permission is stored.
 *
 * One form for all: { enabled, start, end, subject, message }, with start
 * and end as "YYYY-MM-DD" (empty: from now on / until switched off).
 */
const sieve = require('./managesieve');
const jmap = require('./backends/jmap');

/** Permissions of the one-time sign-ins. */
const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/gmail.settings.basic openid email';
const MICROSOFT_SCOPE = 'https://graph.microsoft.com/MailboxSettings.ReadWrite openid email';
/** Name of the Sieve script MailSpace creates when the server has none active. */
const SCRIPT_NAME = 'mailspace';
/** Marks around the MailSpace part of a Sieve script. */
const BEGIN = '# BEGIN MailSpace vacation';
const END = '# END MailSpace vacation';

/** How the reply of an account is stored: 'google' | 'microsoft' | 'jmap' | 'sieve' | '' (not possible). */
function methodOf(account) {
  if (account.protocol === 'jmap') return 'jmap';
  if (account.provider === 'gmail' || account.oauthProvider === 'google') return 'google';
  if (['outlook', 'exchange'].includes(account.provider) || account.oauthProvider === 'microsoft' || account.api === 'graph') return 'microsoft';
  // iCloud has no ManageSieve (the reply is set at icloud.com), on-premises
  // Exchange servers have no Sieve either.
  if (['icloud', 'exchangeServer'].includes(account.provider)) return '';
  if (account.authType === 'oauth2') return '';
  return 'sieve';
}

/** Today as "YYYY-MM-DD" (local time). */
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

/** Check and normalise the form. */
function clean(v) {
  const out = {
    enabled: !!v?.enabled,
    start: isDate(v?.start) ? v.start : '',
    end: isDate(v?.end) ? v.end : '',
    subject: String(v?.subject || '').replace(/[\r\n]+/g, ' ').slice(0, 200),
    message: String(v?.message || '').replace(/\r\n?/g, '\n').slice(0, 20000)
  };
  if (out.start && out.end && out.end < out.start) throw Object.assign(new Error('The end lies before the start.'), { code: 'VACATION_DATES' });
  if (out.enabled && !out.message.trim()) throw Object.assign(new Error('Please enter the text of the reply.'), { code: 'VACATION_TEXT' });
  return out;
}

/** Plain text as simple HTML (Microsoft stores the replies as HTML). */
const textToHtml = (s) => `<div>${String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])).replace(/\n/g, '<br>')}</div>`;
/** HTML of a reply as plain text (for the form). */
const htmlToText = (s) => String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div)>/gi, '\n').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').trim();

/* ------------------------------------------------------------------ */
/* Sieve                                                               */
/* ------------------------------------------------------------------ */

/**
 * The MailSpace part of a Sieve script for a reply (or '' when it is off).
 * The form is kept as JSON in a comment, so the dialog can show it again.
 * @param {object} v the form
 * @param {string[]} addresses own addresses (no reply to messages sent to others, e.g. lists)
 */
function sieveBlock(v, addresses) {
  if (!v.enabled) return '';
  const dated = !!(v.start || v.end);
  const tests = [];
  if (v.start) tests.push(`currentdate :value "ge" "date" ${sieve.quote(v.start)}`);
  if (v.end) tests.push(`currentdate :value "le" "date" ${sieve.quote(v.end)}`);
  const args = [':days 1'];
  if (v.subject) args.push(`:subject ${sieve.quote(v.subject)}`);
  if (addresses.length) args.push(`:addresses [${addresses.map(sieve.quote).join(', ')}]`);
  const action = `vacation ${args.join(' ')} ${sieve.quote(v.message)};`;
  const meta = JSON.stringify({ start: v.start, end: v.end, subject: v.subject }).replace(/\n/g, ' ');
  return [
    BEGIN,
    `# ${meta}`,
    `require [${['vacation', ...(dated ? ['date', 'relational'] : [])].map((x) => `"${x}"`).join(', ')}];`,
    dated ? `if allof (${tests.join(', ')}) {\n  ${action}\n}` : action,
    END,
    ''
  ].join('\n');
}

/** Remove the MailSpace part from a script. */
function withoutBlock(script) {
  const at = script.indexOf(BEGIN);
  if (at < 0) return script;
  const end = script.indexOf(END, at);
  if (end < 0) return script;
  return script.slice(0, at) + script.slice(end + END.length).replace(/^\r?\n/, '');
}

/**
 * Put the MailSpace part into a script: after its own "require" commands
 * (Sieve allows them only at the beginning; several are allowed).
 */
function insertBlock(script, block) {
  const rest = withoutBlock(script);
  if (!block) return rest;
  // Leading comments, blank lines and require commands.
  const head = rest.match(/^(?:\s+|#[^\n]*\n|\/\*[\s\S]*?\*\/|require\s+(?:\[[^\]]*\]|"(?:[^"\\]|\\.)*")\s*;)*/);
  const at = head ? head[0].length : 0;
  const before = rest.slice(0, at);
  return before + (before && !before.endsWith('\n') ? '\n' : '') + block + rest.slice(at);
}

/** Read the reply from a script (the JSON comment and the vacation text). */
function parseBlock(script) {
  const at = script.indexOf(BEGIN);
  if (at < 0) return null;
  const part = script.slice(at, script.indexOf(END, at));
  let meta = {};
  try { meta = JSON.parse((part.match(/^#\s*(\{.*\})\s*$/m) || [])[1] || '{}'); } catch { /* the form starts empty */ }
  // The text is the last quoted string of the vacation command.
  const strings = [...part.slice(part.indexOf('vacation')).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\(.)/g, '$1'));
  return { enabled: true, start: meta.start || '', end: meta.end || '', subject: meta.subject || '', message: strings[strings.length - 1] || '' };
}

/** Connection data of an account's Sieve server. */
function sieveServer(account, override) {
  const host = String(override?.host || account.sieve?.host || account.incoming?.host || '').trim();
  const port = Number(override?.port || account.sieve?.port) || sieve.SIEVE_PORT;
  if (!host) throw Object.assign(new Error('No server is known.'), { code: 'SIEVE_CONNECT', vars: { host: '?' } });
  return { host, port, user: account.username || account.email, pass: account.secret || '' };
}

async function sieveGet(account, override) {
  const s = await sieve.connect(sieveServer(account, override));
  try {
    const active = (await s.listScripts()).find((x) => x.active);
    const empty = { enabled: false, start: '', end: '', subject: '', message: '' };
    if (!active) return empty;
    return parseBlock(await s.getScript(active.name)) || empty;
  } finally { await s.close(); }
}

async function sieveSet(account, v, addresses, override) {
  const s = await sieve.connect(sieveServer(account, override));
  try {
    const need = v.enabled ? ['vacation', ...(v.start || v.end ? ['date', 'relational'] : [])] : [];
    const missing = need.filter((x) => !s.extensions.includes(x));
    if (missing.length) throw Object.assign(new Error(`The server does not support: ${missing.join(', ')}`), { code: 'SIEVE_UNSUPPORTED', vars: { detail: missing.join(', ') } });
    const active = (await s.listScripts()).find((x) => x.active);
    const block = sieveBlock(v, addresses);
    if (active) {
      // The user's own rules stay; only the MailSpace part changes.
      const script = await s.getScript(active.name);
      const next = insertBlock(script, block);
      if (next !== script) await s.putScript(active.name, next);
    } else if (block) {
      await s.putScript(SCRIPT_NAME, block);
      await s.setActive(SCRIPT_NAME);
    }
  } finally { await s.close(); }
}

/* ------------------------------------------------------------------ */
/* Gmail and Microsoft                                                 */
/* ------------------------------------------------------------------ */

/** JSON request with an access token; errors carry the provider's message. */
async function api(url, token, init = {}, fetchFn = globalThis.fetch) {
  const res = await fetchFn(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    signal: AbortSignal.timeout(30000)
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try { detail = JSON.parse(text).error?.message || detail; } catch { /* keep the status */ }
    throw Object.assign(new Error(detail), { code: 'VACATION_FAILED', vars: { detail } });
  }
  return text ? JSON.parse(text) : {};
}

const GMAIL_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/settings/vacation';
/** Day as milliseconds (local midnight; the end includes the whole day). */
const dayMs = (d, endOfDay = false) => { const [y, m, dd] = d.split('-').map(Number); return new Date(y, m - 1, dd + (endOfDay ? 1 : 0)).getTime() - (endOfDay ? 1 : 0); };
const msDay = (ms) => { const d = new Date(Number(ms)); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

async function googleGet(token, fetchFn) {
  const v = await api(GMAIL_URL, token, {}, fetchFn);
  return {
    enabled: !!v.enableAutoReply,
    start: v.startTime ? msDay(v.startTime) : '',
    end: v.endTime ? msDay(v.endTime) : '',
    subject: v.responseSubject || '',
    message: v.responseBodyPlainText || htmlToText(v.responseBodyHtml)
  };
}

async function googleSet(token, v, fetchFn) {
  await api(GMAIL_URL, token, {
    method: 'PUT',
    body: JSON.stringify({
      enableAutoReply: v.enabled,
      responseSubject: v.subject,
      responseBodyPlainText: v.message,
      restrictToContacts: false,
      restrictToDomain: false,
      ...(v.start ? { startTime: String(dayMs(v.start)) } : {}),
      ...(v.end ? { endTime: String(dayMs(v.end, true)) } : {})
    })
  }, fetchFn);
}

const GRAPH_URL = 'https://graph.microsoft.com/v1.0/me/mailboxSettings';
/** The computer's time zone (IANA name; Graph accepts it). */
const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

async function microsoftGet(token, fetchFn) {
  const s = (await api(`${GRAPH_URL}?$select=automaticRepliesSetting`, token, {}, fetchFn)).automaticRepliesSetting || {};
  const scheduled = s.status === 'scheduled';
  return {
    enabled: s.status === 'alwaysEnabled' || scheduled,
    start: scheduled && s.scheduledStartDateTime?.dateTime ? s.scheduledStartDateTime.dateTime.slice(0, 10) : '',
    end: scheduled && s.scheduledEndDateTime?.dateTime ? s.scheduledEndDateTime.dateTime.slice(0, 10) : '',
    subject: '',
    message: htmlToText(s.externalReplyMessage || s.internalReplyMessage)
  };
}

async function microsoftSet(token, v, fetchFn) {
  const dated = v.enabled && (v.start || v.end);
  const setting = {
    status: !v.enabled ? 'disabled' : dated ? 'scheduled' : 'alwaysEnabled',
    externalAudience: 'all',
    internalReplyMessage: textToHtml(v.message),
    externalReplyMessage: textToHtml(v.message)
  };
  if (dated) {
    // Graph needs both ends: an open end becomes "in a year".
    const end = v.end || `${Number((v.start || today()).slice(0, 4)) + 1}${(v.start || today()).slice(4)}`;
    setting.scheduledStartDateTime = { dateTime: `${v.start || today()}T00:00:00`, timeZone: timeZone() };
    setting.scheduledEndDateTime = { dateTime: `${end}T23:59:59`, timeZone: timeZone() };
  }
  await api(GRAPH_URL, token, { method: 'PATCH', body: JSON.stringify({ automaticRepliesSetting: setting }) }, fetchFn);
}

/* ------------------------------------------------------------------ */
/* Entry points                                                        */
/* ------------------------------------------------------------------ */

/** Access tokens of the one-time sign-ins, for a few minutes: accountId -> { token, until }. */
const tokens = new Map();

/**
 * @param {object} deps { signIn(provider, email, scope) -> {accessToken} }
 */
async function tokenFor(account, provider, deps) {
  const known = tokens.get(account.id);
  if (known && known.until > Date.now() && known.provider === provider) return known.token;
  const res = await deps.signIn(provider, account.email, provider === 'google' ? GOOGLE_SCOPE : MICROSOFT_SCOPE);
  tokens.set(account.id, { token: res.accessToken, provider, until: Date.now() + 10 * 60 * 1000 });
  return res.accessToken;
}

/**
 * The current reply of an account: { method, server?, ...form }.
 * @param {object} account account record (with the password for Sieve)
 * @param {object} deps { signIn, fetch? }
 * @param {{host?: string, port?: number}} [server] another Sieve server
 */
async function get(account, deps, server) {
  const method = methodOf(account);
  if (!method) throw Object.assign(new Error('This account cannot store an out-of-office reply on its server.'), { code: 'VACATION_UNSUPPORTED' });
  if (method === 'jmap') return { method, ...(await jmap.vacationGet(account)) };
  if (method === 'sieve') {
    const srv = sieveServer(account, server);
    return { method, server: { host: srv.host, port: srv.port }, ...(await sieveGet(account, server)) };
  }
  const token = await tokenFor(account, method, deps);
  return { method, ...(method === 'google' ? await googleGet(token, deps.fetch) : await microsoftGet(token, deps.fetch)) };
}

/**
 * Store the reply.
 * @param {object} account
 * @param {object} form { enabled, start, end, subject, message }
 * @param {object} deps { signIn, fetch?, addresses: string[] }
 * @param {{host?: string, port?: number}} [server]
 */
async function set(account, form, deps, server) {
  const v = clean(form);
  const method = methodOf(account);
  if (!method) throw Object.assign(new Error('This account cannot store an out-of-office reply on its server.'), { code: 'VACATION_UNSUPPORTED' });
  if (method === 'jmap') return jmap.vacationSet(account, v);
  if (method === 'sieve') return sieveSet(account, v, deps.addresses || [account.email], server);
  const token = await tokenFor(account, method, deps);
  return method === 'google' ? googleSet(token, v, deps.fetch) : microsoftSet(token, v, deps.fetch);
}

module.exports = {
  get, set, methodOf, clean, sieveBlock, insertBlock, withoutBlock, parseBlock,
  googleGet, googleSet, microsoftGet, microsoftSet, GOOGLE_SCOPE, MICROSOFT_SCOPE, SCRIPT_NAME
};
