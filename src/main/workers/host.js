'use strict';
/**
 * Background processes of MailSpace (main process side).
 *
 * MailSpace keeps its main process - which runs the windows, menus and the
 * communication with them - free of mail work. That work runs in Electron
 * "utility processes" (separate Node.js processes):
 *
 *   one process per account   connections, requests, downloads, sending,
 *                             push notification (account-service.js)
 *   one cache process         writes to the cache database, parses and
 *                             indexes downloaded messages (cache-service.js)
 *   one search process        full-text search in the cache (search-service.js)
 *   one import/export process reading and writing mbox/eml files (impex-service.js)
 *
 * So a Gmail account downloads in a different process than an Outlook
 * account or a second Gmail account. A hanging connection or a crash in
 * one process does not affect the others: a process that ended is started
 * again on the next request; the requests it was working on fail with
 * the code WORKER_EXIT.
 *
 * The account processes are connected directly to the cache process
 * (MessageChannelMain), so downloaded messages go to the cache without
 * passing through the main process.
 *
 * When utility processes are not available (the unit tests run in plain
 * Node.js), the same services run inside this process, connected through
 * in-memory channels that copy every message like the real ones do.
 */
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Endpoint, childLink, memoryPair } = require('./rpc');

const electron = require('electron');
// MAILSPACE_IN_PROCESS=1 runs the services inside the main process even in
// Electron (troubleshooting only).
const utility = typeof electron?.utilityProcess?.fork === 'function' && !process.env.MAILSPACE_IN_PROCESS
  ? electron.utilityProcess : null;

const ENTRY = path.join(__dirname, 'entry.js');
const SERVICES = { account: './account-service', cache: './cache-service', search: './search-service', impex: './impex-service' };
// Without utility processes the services are loaded now, together with
// mail.js (the tests replace modules such as oauth.js while it loads).
const local = utility ? null : Object.fromEntries(Object.entries(SERVICES).map(([k, p]) => [k, require(p)]));

/** Names of the processes in the task manager / Activity Monitor. */
const LABELS = { account: 'MailSpace Account', cache: 'MailSpace Cache', search: 'MailSpace Search', impex: 'MailSpace Import/Export' };

/**
 * Events: 'exit' (worker) when a process ended unexpectedly, and the
 * events the processes send (e.g. 'newmail' from an account process).
 */
const events = new EventEmitter();

/** Functions the background processes may call in the main process (see setMainHandlers). */
let mainHandlers = {};

/** Error for requests whose process ended before answering. */
const exitError = (kind) => Object.assign(new Error(`A MailSpace background process (${kind}) stopped unexpectedly.`), { code: 'WORKER_EXIT' });

/** Restarts of the cache process within RESTART_WINDOW (no endless loop). */
const RESTART_WINDOW = 60 * 1000;
const RESTART_MAX = 3;

class Worker {
  /**
   * @param {'account'|'cache'|'search'|'impex'} kind
   * @param {string} [key] account id for account processes
   */
  constructor(kind, key = '') {
    this.kind = kind;
    this.key = key;
    this.ep = null;        // endpoint towards the process
    this.child = null;     // UtilityProcess (utility mode)
    this.inner = null;     // the service's endpoint (in-process mode)
    this.stopped = false;  // stopped on purpose (account removed, quit)
    this.restarts = [];
    this.generation = 0;   // counts the starts of the process
    this.cacheGeneration = -1; // account: start of the cache process it is connected to
  }

  /** Endpoint of the running process (started when necessary). */
  endpoint() {
    if (!this.ep || this.ep.closed) this.start();
    return this.ep;
  }

  call(method, ...args) {
    return this.endpoint().call(method, ...args);
  }

  /** Is the process running? */
  get running() { return !!this.ep && !this.ep.closed; }

  start() {
    this.stopped = false;
    this.generation++;
    if (utility) this.startProcess(); else this.startLocal();
    for (const name of ['newmail', 'offlineProgress']) this.ep.on(name, (data) => events.emit(name, data, this));
    if (this.kind === 'account') {
      this.cacheGeneration = -1; // a new account process has no channel yet
      connectToCache(this);
    }
    // A new cache process: every running account process needs a new
    // channel to it, however the restart came about.
    if (this.kind === 'cache') for (const w of accounts.values()) if (w.running) connectToCache(w);
  }

  startProcess() {
    const env = { ...process.env };
    // The test hook (entry.js) is never passed on in an installed MailSpace.
    if (electron.app?.isPackaged) delete env.MAILSPACE_WORKER_REQUIRE;
    const child = utility.fork(ENTRY, [this.kind, electron.app.getPath('userData')], {
      serviceName: LABELS[this.kind],
      env
    });
    const ep = new Endpoint(childLink(child), mainHandlers);
    this.child = child;
    this.ep = ep;
    child.on('exit', () => {
      ep.fail(exitError(this.kind));
      if (this.child === child) { this.child = null; this.ep = null; }
      if (!this.stopped) events.emit('exit', this);
    });
  }

  startLocal() {
    const [a, b] = memoryPair();
    this.ep = new Endpoint(a, mainHandlers);
    this.inner = new Endpoint(b);
    const peers = new Map();
    const peer = (name) => {
      if (!peers.has(name)) peers.set(name, localPeer(name));
      return Promise.resolve(peers.get(name));
    };
    this.inner.serve(local[this.kind].create({ main: this.inner, peer, inUtility: false }));
  }

  /** Raw postMessage to the process (MessagePorts). */
  postPort(name, port) {
    this.child?.postMessage({ t: 'p', n: name }, [port]);
  }

  /** End the process; waiting requests fail. */
  stop() {
    this.stopped = true;
    const ep = this.ep;
    this.ep = null;
    ep?.fail(exitError(this.kind));
    if (this.child) { try { this.child.kill(); } catch { /* already gone */ } }
    this.child = null;
    // In-process: there is no process to end, so stop what keeps running.
    if (this.inner) {
      try { this.inner.handlers.watchStop?.(); } catch { /* nothing to stop */ }
      // Close the database connections of the cache and search services:
      // Windows cannot delete (or replace) a file that is still open.
      try { this.inner.handlers.close?.(); } catch { /* already closed */ }
      this.inner.fail(exitError(this.kind));
      this.inner = null;
    }
  }
}

/** The single cache, search and import/export processes, and one process per account. */
const singles = { cache: new Worker('cache'), search: new Worker('search'), impex: new Worker('impex') };
const accounts = new Map();

/** In-process mode: an endpoint of a service as another service sees it. */
function localPeer(name) {
  const target = singles[name];
  target.endpoint();
  const [a, b] = memoryPair();
  new Endpoint(b, target.inner.handlers); // eslint-disable-line no-new
  return new Endpoint(a);
}

/** Give an account process a direct channel to the cache process. */
function connectToCache(worker) {
  if (!utility) return; // in-process: the account service asks localPeer()
  const cacheWorker = singles.cache;
  cacheWorker.endpoint();
  // Starting the cache process may have connected this account already.
  if (worker.cacheGeneration === cacheWorker.generation) return;
  worker.cacheGeneration = cacheWorker.generation;
  const { port1, port2 } = new electron.MessageChannelMain();
  worker.postPort('cache', port1);
  cacheWorker.postPort('client', port2);
}

// The cache process ended unexpectedly: start it again at once and give
// every account process a new channel (their downloads continue).
events.on('exit', (worker) => {
  if (worker !== singles.cache) return;
  const now = Date.now();
  worker.restarts = worker.restarts.filter((t) => now - t < RESTART_WINDOW);
  if (worker.restarts.length >= RESTART_MAX) return; // started again by the next request
  worker.restarts.push(now);
  worker.endpoint(); // start() reconnects the account processes
});

/** The process of an account (created on first use). */
function account(accountId) {
  if (!accounts.has(accountId)) accounts.set(accountId, new Worker('account', accountId));
  return accounts.get(accountId);
}

/** End the process of an account (account removed). */
function stopAccount(accountId) {
  accounts.get(accountId)?.stop();
  accounts.delete(accountId);
}

/** End all processes (quitting). */
function stopAll() {
  for (const w of accounts.values()) w.stop();
  accounts.clear();
  for (const w of Object.values(singles)) w.stop();
}

/**
 * Set the functions the processes may call in the main process
 * (OAuth tokens: see mail.js). Applies to processes started afterwards.
 */
function setMainHandlers(handlers) {
  mainHandlers = handlers;
}

/** Running processes: kind, account id and process id (diagnostics, tests). */
function processes() {
  const all = [...Object.values(singles), ...accounts.values()];
  return all.filter((w) => w.running).map((w) => ({ kind: w.kind, key: w.key, pid: w.child?.pid ?? process.pid }));
}

module.exports = {
  account, stopAccount, stopAll, setMainHandlers, events, processes,
  cache: () => singles.cache,
  search: () => singles.search,
  impex: () => singles.impex
};
