'use strict';
/**
 * Fast notification of new mail - which accounts are watched.
 *
 * The watching itself runs in each account's own process
 * (backends/watch.js, started through workers/account-service.js):
 *  - IMAP: push through IMAP IDLE on an extra connection;
 *  - Microsoft Graph and Gmail API: every 30 seconds a cheap check
 *    WHETHER something changed;
 *  - POP3 has neither; the regular check interval of the settings applies
 *    (it also remains the fallback for all other accounts).
 * The account process reports new mail with a 'newmail' event, which is
 * passed on to the window. When an account process ended unexpectedly,
 * its watching is started again after a pause.
 */
const store = require('./store');
const host = require('./workers/host');
const { backendName } = require('./backends/names');

/** Pause before watching again after an account process ended unexpectedly. */
const RESTART_DELAY = 30 * 1000;

/** accountId -> kind of the watched backend ('imap', 'graph', 'gmail', 'jmap'). */
const watched = new Map();
const restartTimers = new Map();
let notify = () => {};

host.events.on('newmail', (event) => { if (watched.has(event?.accountId)) notify(event); });
host.events.on('exit', (worker) => {
  if (worker.kind !== 'account' || !watched.has(worker.key) || restartTimers.has(worker.key)) return;
  restartTimers.set(worker.key, setTimeout(() => {
    restartTimers.delete(worker.key);
    if (watched.has(worker.key)) begin(worker.key);
  }, RESTART_DELAY));
});

/** Start watching one account in its process. */
function begin(accountId) {
  let account;
  try { account = store.getAccount(accountId); } catch { stop(accountId); return; }
  host.account(accountId).call('watchStart', account).catch(() => {});
}

function stop(accountId) {
  watched.delete(accountId);
  clearTimeout(restartTimers.get(accountId));
  restartTimers.delete(accountId);
  const worker = host.account(accountId);
  if (worker.running) worker.call('watchStop').catch(() => {});
}

/**
 * Start watching all IMAP, Graph and Gmail accounts and stop watching
 * removed or changed accounts. Called at start-up and whenever accounts or
 * settings change.
 */
function sync() {
  const enabled = store.getSettings().push !== false;
  const wanted = new Map();
  if (enabled) {
    for (const a of store.listAccounts()) {
      const kind = backendName(a);
      if (kind !== 'pop3') wanted.set(a.id, kind);
    }
  }
  // Stop watching removed accounts and accounts whose connection type
  // changed (e.g. from IMAP to Graph).
  for (const [id, kind] of [...watched]) if (wanted.get(id) !== kind) stop(id);
  for (const [id, kind] of wanted) {
    if (watched.has(id)) continue;
    watched.set(id, kind);
    begin(id);
  }
}

/** Watch one account anew (after its settings changed). */
function restart(accountId) {
  stop(accountId);
  sync();
}

function init(onNewMail) {
  notify = onNewMail;
  sync();
}

function stopAll() { for (const id of [...watched.keys()]) stop(id); }

module.exports = { init, sync, restart, stopAll };
