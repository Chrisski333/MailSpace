'use strict';
/**
 * The work of ONE mail account, running in the account's own process.
 *
 * Every account gets a separate utility process (see host.js): its
 * connections (IMAP, SMTP, POP3, the Graph or Gmail API), its requests and
 * its downloads. A Gmail account therefore downloads in a different process
 * than an Outlook account or a second Gmail account; a slow, hanging or
 * crashing connection of one account cannot hold up the others or the
 * window. The main process (mail.js) sends each request together with the
 * account's settings and decides what to do; this process does the
 * network work:
 *
 *  - backend(method, account, ...args): one call of the account's backend
 *    (backends/imap.js, local.js, graph.js, gmail.js, jmap.js);
 *  - prefetch / syncFolders: background downloads for the offline cache.
 *    The sources go straight to the cache process through a direct
 *    channel (MessagePort), not through the main process;
 *  - watchStart / watchStop: push notification of new mail (backends/watch.js).
 *
 * OAuth access tokens are requested from the main process (backends/env.js).
 */
const env = require('../backends/env');
const { backendName } = require('../backends/names');
const { DEFAULT_PAGE_SIZE } = require('../backends/paging');

const BACKENDS = {
  imap: require('../backends/imap'),
  pop3: require('../backends/local'),
  graph: require('../backends/graph'),
  gmail: require('../backends/gmail'),
  jmap: require('../backends/jmap')
};
const watch = require('../backends/watch');

/** Backend methods the main process may call. */
const METHODS = new Set(['listFolders', 'listMessages', 'rawMessage', 'setFlags', 'setTags', 'moveMessage', 'expunge', 'append',
  'findByMessageId', 'createFolder', 'renameFolder', 'deleteFolder', 'send', 'purgeOlder', 'quota', 'test', 'close']);

/** Messages larger than this are not downloaded in the background. */
const PREFETCH_MAX = 10 * 1024 * 1024;
/** Sources per bulk download: bounds the memory a large folder needs. */
const PREFETCH_CHUNK = 50;
/** Largest message kept for folders the user keeps offline (with attachments). */
const OFFLINE_MAX = 50 * 1024 * 1024;
/** Page size of the background folder sync (newest messages of each folder). */
const SYNC_PAGE = DEFAULT_PAGE_SIZE;

/**
 * Create the handlers of an account process.
 * @param {{main: import('./rpc').Endpoint, peer: (name:string) => Promise<import('./rpc').Endpoint>,
 *          inUtility: boolean, userData?: string}} ctx
 */
function create(ctx) {
  if (ctx.inUtility) {
    // Tokens and secrets stay in the main process.
    env.configure({
      getAccessToken: (account) => ctx.main.call('token', account.id),
      invalidate: (accountId) => ctx.main.call('invalidate', accountId),
      userData: () => ctx.userData
    });
  }
  const cache = () => ctx.peer('cache');

  /** Background work of this account, one job after the other. */
  let queue = Promise.resolve();
  const enqueue = (job) => { queue = queue.then(job).catch(() => {}); return queue; };

  /** Download sources missing in the cache and hand them to the cache process. */
  async function download(account, backend, folder, uids) {
    const c = await cache();
    const missing = await c.call('missingRaw', account.id, folder, uids);
    for (let i = 0; i < missing.length; i += PREFETCH_CHUNK) {
      const part = missing.slice(i, i + PREFETCH_CHUNK);
      const save = (uid, raw) => c.call('storeRaw', account.id, folder, uid, raw).catch(() => {});
      if (backend.rawMany) await backend.rawMany(account, folder, part, save);
      else for (const uid of part) await save(uid, await backend.rawMessage(account, folder, uid));
    }
  }

  /** Errors that mean "no connection" stop a sync (it is tried again later). */
  const offline = (err) => /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|NoConnection|TimeoutError/
    .test(`${err?.code} ${err?.name} ${err?.cause?.code}`) || /fetch failed/.test(err?.message || '');

  let watcher = null;

  return {
    /** One call of the account's backend. */
    async backend(method, account, ...args) {
      if (!METHODS.has(method)) throw Object.assign(new Error(`Unknown backend method: ${method}`), { code: 'NO_METHOD' });
      const backend = BACKENDS[backendName(account)];
      return backend[method](account, ...args);
    },

    /**
     * Download the sources of listed messages in the background, so they
     * can be read offline and searched in full. Very large ones are skipped.
     */
    prefetch(account, folder, messages) {
      const wanted = messages.filter((m) => !m.size || m.size <= PREFETCH_MAX).map((m) => m.uid);
      if (!wanted.length) return true;
      const backend = BACKENDS[backendName(account)];
      enqueue(() => download(account, backend, folder, wanted));
      return true;
    },

    /**
     * Keep every folder available offline and searchable: list the newest
     * messages of each folder, store the listing and download the sources.
     * Gmail's "All Mail" is skipped (it repeats all other folders).
     */
    syncFolders(account, folders) {
      const backend = BACKENDS[backendName(account)];
      enqueue(async () => {
        const c = await cache();
        for (const f of folders) {
          if (f.role === 'all') continue;
          try {
            const res = await backend.listMessages(account, f.path, 0, '', { pageSize: SYNC_PAGE });
            await c.call('saveList', account.id, f.path, 0, res);
            const wanted = res.messages.filter((m) => !m.size || m.size <= PREFETCH_MAX).map((m) => m.uid);
            await download(account, backend, f.path, wanted);
          } catch (err) {
            if (offline(err)) return; // try again with the next sync
          }
        }
      });
      return true;
    },

    /**
     * Folders the user keeps available offline (point 28): every message of
     * the folder, with attachments, not only the newest ones. The complete
     * listing is stored (messages deleted on the server leave the cache),
     * then every missing source is downloaded. Progress goes to the main
     * process as 'offlineProgress' events: { accountId, folder, done,
     * total, state: 'running' | 'done' | 'offline' | 'error' }.
     */
    syncOffline(account, paths) {
      const backend = BACKENDS[backendName(account)];
      const report = (folder, state, done = 0, total = 0) => ctx.main.emit('offlineProgress', { accountId: account.id, folder, state, done, total });
      for (const folder of paths) {
        enqueue(async () => {
          const c = await cache();
          try {
            report(folder, 'running');
            const res = await backend.listMessages(account, folder, 0, '', { pageSize: 'all' });
            await c.call('saveList', account.id, folder, 0, res);
            const wanted = res.messages.filter((m) => !m.size || m.size <= OFFLINE_MAX).map((m) => m.uid);
            const missing = await c.call('missingRaw', account.id, folder, wanted);
            const total = missing.length;
            report(folder, 'running', 0, total);
            for (let i = 0; i < missing.length; i += PREFETCH_CHUNK) {
              await download(account, backend, folder, missing.slice(i, i + PREFETCH_CHUNK));
              report(folder, 'running', Math.min(i + PREFETCH_CHUNK, total), total);
            }
            report(folder, 'done', total, total);
          } catch (err) {
            report(folder, offline(err) ? 'offline' : 'error');
          }
        });
      }
      return true;
    },

    /** Resolves when the background work queued so far is done (tests). */
    async idle() { await queue; return true; },

    /** Start push notification of new mail ('newmail' events to the main process). */
    watchStart(account) {
      watcher?.stop();
      watcher = watch.start(account, backendName(account), () => ctx.main.emit('newmail', { accountId: account.id, folder: 'INBOX' }));
      return true;
    },

    watchStop() {
      watcher?.stop();
      watcher = null;
      return true;
    },

    /** Close all connections of the account (after editing it). */
    async closeAll(accountId) {
      await Promise.all(Object.values(BACKENDS).map((b) => b.close(accountId).catch(() => {})));
      return true;
    },

    /** Remove the local POP3 store of the account. */
    purgeLocal(accountId) {
      BACKENDS.pop3.purge(accountId);
      return true;
    }
  };
}

module.exports = { create };
