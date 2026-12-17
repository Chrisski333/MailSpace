'use strict';
/**
 * The local message cache (cache.js), running in its own process.
 *
 * All writes to the cache database - folder lists, message lists, flags,
 * message sources - and the parsing and indexing of downloaded messages
 * happen here, so neither the window nor the main process waits for the
 * disk or for parsing large messages. The main process and every account
 * process talk to this process directly (the account processes through
 * their own MessagePort, so downloaded sources do not pass through the
 * main process). The search runs in yet another process (search-service.js)
 * that reads the same database.
 */
const path = require('node:path');
const { simpleParser } = require('mailparser');
const cache = require('../cache');
const sysindex = require('../sysindex');

/**
 * @param {{inUtility: boolean, userData?: string}} ctx
 */
function create(ctx) {
  if (ctx.inUtility && ctx.userData) cache.setDirectory(path.join(ctx.userData, 'mailcache'));

  /** Run a cache operation; a broken cache must never break mail access. */
  const safe = (fn, fallback = null) => { try { return fn(); } catch { return fallback; } };

  return {
    getFolders: (accountId) => safe(() => cache.getFolders(accountId)),
    saveFolders: (accountId, folders) => safe(() => cache.saveFolders(accountId, folders)),
    pruneFolders: (accountId, existing) => safe(() => cache.pruneFolders(accountId, existing)),
    saveList: (accountId, folder, page, res) => safe(() => cache.saveList(accountId, folder, page, res)),
    /** Cached page of a folder, or null when nothing of the folder is cached. */
    getList: (accountId, folder, page, pageSize) => safe(() => (cache.hasList(accountId, folder)
      ? cache.getList(accountId, folder, page, pageSize) : null)),
    getRaw: (accountId, folder, uid) => safe(() => cache.getRaw(accountId, folder, uid)),
    missingRaw: (accountId, folder, uids) => safe(() => cache.missingRaw(accountId, folder, uids), []),
    smartList: (accounts, kind, opts) => safe(() => cache.smartList(accounts, kind, opts), []),
    contactHistory: (accounts, addresses, opts) => safe(() => cache.contactHistory(accounts, addresses, opts), []),

    /** Parse a downloaded message and store it (with its text for the search). */
    async storeRaw(accountId, folder, uid, raw) {
      if (!raw || raw.length > cache.MAX_RAW) return false;
      const parsed = await simpleParser(raw).catch(() => null);
      if (parsed) safe(() => cache.saveRaw(accountId, folder, uid, raw, parsed));
      return !!parsed;
    },

    setFlags: (accountId, folder, uid, flags) => safe(() => cache.setFlags(accountId, folder, uid, flags)),
    setTags: (accountId, folder, uid, tags) => safe(() => cache.setTags(accountId, folder, uid, tags)),
    moveMessage: (accountId, folder, uid, target, newUid) => safe(() => cache.moveMessage(accountId, folder, uid, target, newUid)),
    removeMessage: (accountId, folder, uid) => safe(() => cache.removeMessage(accountId, folder, uid)),
    removeFolder: (accountId, folder) => safe(() => cache.removeFolder(accountId, folder)),
    purge: (accountId) => safe(() => cache.purge(accountId)),
    stats: () => safe(() => cache.stats(), { messages: 0, offline: 0, bytes: 0 }),
    folderStats: (accountId, folder) => safe(() => cache.folderStats(accountId, folder), { count: 0, cached: 0, bytes: 0 }),
    /**
     * System search (sysindex.js): write the index files of the cached
     * messages into `dir` / remove them again. Errors are reported.
     * @param {Array<{id:string, exclude?:string[]}>} accounts without trash and junk
     */
    systemIndex: (dir, accounts) => sysindex.sync(dir, cache.indexIds(accounts, sysindex.MAX_MESSAGES), cache.indexRow),
    systemIndexClear: (dir) => sysindex.clear(dir),

    /** Delete the whole cache (errors are reported: the user asked for it). */
    clear: () => { cache.clear(); return true; },
    /** Close the database (before the process ends; tests). */
    close: () => { cache.close(); return true; }
  };
}

module.exports = { create };
