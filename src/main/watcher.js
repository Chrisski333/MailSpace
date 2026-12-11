'use strict';
/**
 * Fast notification of new mail.
 *
 *  - IMAP: push through IMAP IDLE. For every IMAP account one extra
 *    connection is kept open with the inbox selected. ImapFlow
 *    automatically enters IDLE when the connection is not busy; the server
 *    then announces new messages immediately ("EXISTS"), and the window is
 *    told to refresh. Lost connections are rebuilt with an increasing
 *    delay (30 s ... 10 min).
 *  - Microsoft Graph and Gmail API: a desktop program cannot receive push
 *    messages from these services, so every 30 seconds it asks only
 *    WHETHER something changed (backend.changes: a Gmail history id, or
 *    two tiny Graph requests) - not for the message list. Only when
 *    something changed, the window reloads the list.
 *  - POP3 has neither; the regular check interval of the settings applies
 *    (it also remains the fallback for all other accounts).
 */
const store = require('./store');
const imap = require('./backends/imap');
const graph = require('./backends/graph');
const gmail = require('./backends/gmail');

/** Pause between two change checks of API accounts (30 seconds). */
const API_INTERVAL = 30 * 1000;
const API_BACKENDS = { graph, gmail };
const mail = require('./mail');

/** accountId -> { client, timer, delay, stopped, cursor, kind } */
const watchers = new Map();
let notify = () => {};

/**
 * One change check of a Graph/Gmail account, then the next one is planned.
 * Errors (offline, expired sign-in) only lengthen the pause up to 10 min;
 * the regular mail check reports them to the user.
 */
async function poll(accountId) {
  const w = watchers.get(accountId);
  if (!w || w.stopped) return;
  let account;
  try { account = store.getAccount(accountId); } catch { return stop(accountId); }
  let wait = API_INTERVAL;
  try {
    const res = await API_BACKENDS[w.kind].changes(account, w.cursor);
    w.cursor = res.cursor;
    w.delay = API_INTERVAL;
    if (res.changed && !w.stopped) notify({ accountId, folder: 'INBOX' });
  } catch {
    w.delay = Math.min(w.delay * 2, 10 * 60 * 1000);
    wait = w.delay;
  }
  if (!w.stopped) w.timer = setTimeout(() => { w.timer = null; poll(accountId); }, wait);
  return undefined;
}

/** Connect one account's watcher. */
async function connect(accountId) {
  const w = watchers.get(accountId);
  if (!w || w.stopped) return;
  if (w.kind !== 'imap') { poll(accountId); return; }
  let account;
  try { account = store.getAccount(accountId); } catch { return stop(accountId); }
  try {
    // The connection is used for nothing else, so it may enter IDLE after
    // one second instead of ImapFlow's default of 15 seconds.
    const client = await imap.createClient(account, { autoIdleDelay: 1000 });
    w.client = client;
    client.on('exists', (info) => {
      if (info.count > info.prevCount) notify({ accountId, folder: 'INBOX' });
    });
    client.on('close', () => schedule(accountId));
    client.on('error', () => { /* followed by "close" */ });
    await client.connect();
    await client.mailboxOpen('INBOX', { readOnly: true });
    w.delay = 30 * 1000; // connected: reset the back-off
  } catch {
    schedule(accountId);
  }
}

/** Reconnect later, doubling the delay up to ten minutes. */
function schedule(accountId) {
  const w = watchers.get(accountId);
  if (!w || w.stopped || w.timer) return;
  w.client = null;
  w.timer = setTimeout(() => { w.timer = null; connect(accountId); }, w.delay);
  w.delay = Math.min(w.delay * 2, 10 * 60 * 1000);
}

function stop(accountId) {
  const w = watchers.get(accountId);
  if (!w) return;
  w.stopped = true;
  clearTimeout(w.timer);
  w.client?.logout().catch(() => {});
  watchers.delete(accountId);
}

/**
 * Start watchers for all IMAP, Graph and Gmail accounts and stop those of
 * removed or changed accounts. Called at start-up and whenever accounts or
 * settings change.
 */
function sync() {
  const enabled = store.getSettings().push !== false;
  const wanted = new Map();
  if (enabled) {
    for (const a of store.listAccounts()) {
      const kind = mail.backendName(a);
      if (kind === 'imap' || API_BACKENDS[kind]) wanted.set(a.id, kind);
    }
  }
  // Stop watchers of removed accounts and of accounts whose connection
  // type changed (e.g. from IMAP to Graph).
  for (const [id, w] of [...watchers]) if (wanted.get(id) !== w.kind) stop(id);
  for (const [id, kind] of wanted) {
    if (watchers.has(id)) continue;
    watchers.set(id, { client: null, timer: null, delay: kind === 'imap' ? 30 * 1000 : API_INTERVAL, stopped: false, cursor: null, kind });
    connect(id);
  }
}

/** Rebuild one account's watcher (after its settings changed). */
function restart(accountId) {
  stop(accountId);
  sync();
}

function init(onNewMail) {
  notify = onNewMail;
  sync();
}

function stopAll() { for (const id of [...watchers.keys()]) stop(id); }

module.exports = { init, sync, restart, stopAll };
