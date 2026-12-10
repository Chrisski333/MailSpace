'use strict';
/**
 * Push notification of new mail through IMAP IDLE.
 *
 * For every IMAP account one extra connection is kept open with the inbox
 * selected. ImapFlow automatically enters IDLE when the connection is not
 * busy; the server then announces new messages immediately ("EXISTS"), and
 * the window is told to refresh. Polling (see the check interval in the
 * settings) remains as a fallback and is the only method for POP3 and for
 * the Graph and Gmail APIs.
 *
 * Lost connections are rebuilt with an increasing delay (30 s ... 10 min).
 */
const store = require('./store');
const imap = require('./backends/imap');
const mail = require('./mail');

/** accountId -> { client, timer, delay, stopped } */
const watchers = new Map();
let notify = () => {};

/** Connect one account's watcher. */
async function connect(accountId) {
  const w = watchers.get(accountId);
  if (!w || w.stopped) return;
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
 * Start watchers for all IMAP accounts and stop those of removed or changed
 * accounts. Called at start-up and whenever accounts or settings change.
 */
function sync() {
  const enabled = store.getSettings().push !== false;
  const wanted = new Set(enabled
    ? store.listAccounts().filter((a) => mail.backendName(a) === 'imap').map((a) => a.id)
    : []);
  for (const id of [...watchers.keys()]) if (!wanted.has(id)) stop(id);
  for (const id of wanted) {
    if (watchers.has(id)) continue;
    watchers.set(id, { client: null, timer: null, delay: 30 * 1000, stopped: false });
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
