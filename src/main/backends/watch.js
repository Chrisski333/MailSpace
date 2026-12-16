'use strict';
/**
 * Fast notification of new mail for ONE account. Runs in the account's
 * own process (workers/account-service.js); watcher.js in the main process
 * decides which accounts are watched.
 *
 *  - IMAP: push through IMAP IDLE. One extra connection is kept open with
 *    the inbox selected. ImapFlow automatically enters IDLE when the
 *    connection is not busy; the server then announces new messages
 *    immediately ("EXISTS"). Lost connections are rebuilt with an
 *    increasing delay (30 s ... 10 min).
 *  - Microsoft Graph, Gmail API and JMAP: a desktop program cannot receive
 *    push messages from the first two, so every 30 seconds it asks only
 *    WHETHER something changed (backend.changes: a Gmail history id, two
 *    tiny Graph requests, or the JMAP state of the account's Emails) - not
 *    for the message list. (JMAP push through EventSource would also be
 *    possible; the cheap state check works with every JMAP server.)
 */
const imap = require('./imap');
const graph = require('./graph');
const gmail = require('./gmail');
const jmap = require('./jmap');

/** Pause between two change checks of API accounts (30 seconds). */
const API_INTERVAL = 30 * 1000;
/** Longest pause after errors (offline, expired sign-in). */
const MAX_DELAY = 10 * 60 * 1000;
const API_BACKENDS = { graph, gmail, jmap };

/**
 * Start watching an account.
 * @param {object} account account with its secret
 * @param {'imap'|'graph'|'gmail'|'jmap'} kind backend of the account
 * @param {() => void} notify called when new mail arrived / the inbox changed
 * @returns {{stop: () => void}}
 */
function start(account, kind, notify) {
  const w = { client: null, timer: null, delay: kind === 'imap' ? 30 * 1000 : API_INTERVAL, stopped: false, cursor: null };

  /** One change check of a Graph/Gmail account, then the next one is planned. */
  async function poll() {
    if (w.stopped) return;
    let wait = API_INTERVAL;
    try {
      const res = await API_BACKENDS[kind].changes(account, w.cursor);
      w.cursor = res.cursor;
      w.delay = API_INTERVAL;
      if (res.changed && !w.stopped) notify();
    } catch {
      // Errors only lengthen the pause; the regular mail check reports them.
      w.delay = Math.min(w.delay * 2, MAX_DELAY);
      wait = w.delay;
    }
    if (!w.stopped) w.timer = setTimeout(() => { w.timer = null; poll(); }, wait);
  }

  /** Reconnect later, doubling the delay up to ten minutes. */
  function schedule() {
    if (w.stopped || w.timer) return;
    w.client = null;
    w.timer = setTimeout(() => { w.timer = null; connect(); }, w.delay);
    w.delay = Math.min(w.delay * 2, MAX_DELAY);
  }

  async function connect() {
    if (w.stopped) return;
    if (kind !== 'imap') { poll(); return; }
    try {
      // The connection is used for nothing else, so it may enter IDLE after
      // one second instead of ImapFlow's default of 15 seconds.
      const client = await imap.createClient(account, { autoIdleDelay: 1000 });
      if (w.stopped) return;
      w.client = client;
      client.on('exists', (info) => { if (info.count > info.prevCount) notify(); });
      client.on('close', () => { if (w.client === client) schedule(); });
      client.on('error', () => { /* followed by "close" */ });
      await client.connect();
      await client.mailboxOpen('INBOX', { readOnly: true });
      w.delay = 30 * 1000; // connected: reset the back-off
    } catch {
      schedule();
    }
  }

  connect();
  return {
    stop() {
      w.stopped = true;
      clearTimeout(w.timer);
      w.client?.logout().catch(() => {});
      w.client = null;
    }
  };
}

module.exports = { start };
