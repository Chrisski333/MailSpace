'use strict';
/**
 * Start of every MailSpace background process (Electron utility process,
 * see host.js). Arguments: the kind of process ('account', 'cache',
 * 'search' or 'impex') and the user data directory.
 *
 * The process answers the requests of the main process with the handlers
 * of its service module. Other processes can be connected through
 * MessagePorts sent by the main process:
 *  - a port named 'client' is served like the main process (the cache
 *    process gets one per account process);
 *  - a port with any other name (e.g. 'cache') is a service this process
 *    uses; it can be replaced when that process was restarted.
 */
const { Endpoint, parentLink, portLink } = require('./rpc');

const [kind, userData] = process.argv.slice(2);
const SERVICES = { account: './account-service', cache: './cache-service', search: './search-service', impex: './impex-service' };

// Test hook for development builds only: host.js passes this variable on
// only when MailSpace is not packaged (fake servers for automated tests).
if (process.env.MAILSPACE_WORKER_REQUIRE) require(process.env.MAILSPACE_WORKER_REQUIRE);

/** Errors must not pass unnoticed; a broken process is restarted by host.js. */
process.on('unhandledRejection', (err) => console.error(`[${kind}]`, err));
process.on('uncaughtException', (err) => {
  console.error(`[${kind}]`, err);
  process.exit(1);
});

/** Services used by this process: name -> { ep, waiters }. */
const peers = new Map();
function peerSlot(name) {
  if (!peers.has(name)) peers.set(name, { ep: null, waiters: [] });
  return peers.get(name);
}

/** Longest wait for the port of a (restarting) service. */
const PEER_WAIT = 30 * 1000;

/** Endpoint of a connected service (waits until its port has arrived). */
function peer(name) {
  const slot = peerSlot(name);
  if (slot.ep && !slot.ep.closed) return Promise.resolve(slot.ep);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      slot.waiters = slot.waiters.filter((w) => w !== waiter);
      reject(Object.assign(new Error(`The MailSpace ${name} process is not available.`), { code: 'WORKER_EXIT' }));
    }, PEER_WAIT);
    const waiter = (ep) => { clearTimeout(timer); resolve(ep); };
    slot.waiters.push(waiter);
  });
}

const main = new Endpoint(parentLink());
const handlers = require(SERVICES[kind]).create({ main, peer, inUtility: true, userData });
main.serve(handlers);

main.onPort = (name, port) => {
  const gone = Object.assign(new Error('The connection to another MailSpace process was closed.'), { code: 'WORKER_EXIT' });
  if (name === 'client') {
    const ep = new Endpoint(portLink(port), handlers);
    port.on('close', () => ep.fail(gone));
    return;
  }
  const slot = peerSlot(name);
  slot.ep?.fail(gone);
  const ep = new Endpoint(portLink(port));
  port.on('close', () => ep.fail(gone));
  slot.ep = ep;
  for (const resolve of slot.waiters.splice(0)) resolve(ep);
};
