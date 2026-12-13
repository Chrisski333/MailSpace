'use strict';
/**
 * Full-text search, running in its own process.
 *
 * The search reads the cache database (SQLite FTS5, see cache.js) through
 * a connection of its own, while the cache process writes to it. SQLite's
 * WAL mode lets readers and the writer work at the same time, so a search
 * never waits for background downloads being stored, and a long search
 * never delays the window, the main process or the cache.
 * The connection is opened lazily and never writes (PRAGMA query_only).
 */
const fs = require('node:fs');
const path = require('node:path');
const cache = require('../cache');

/**
 * @param {{inUtility: boolean, userData?: string}} ctx
 */
function create(ctx) {
  const dir = () => (ctx.inUtility && ctx.userData ? path.join(ctx.userData, 'mailcache') : cache.directory());
  let db = null;

  /** Read-only connection to the cache database, or null when there is none yet. */
  function reader() {
    if (db) return db;
    const file = path.join(dir(), 'mailcache.db');
    if (!fs.existsSync(file)) return null;
    const { DatabaseSync } = cache.loadSqlite();
    db = new DatabaseSync(file);
    // Wait for a moment instead of failing while the writer checkpoints.
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;');
    return db;
  }

  function close() {
    if (db) { try { db.close(); } catch { /* already closed */ } }
    db = null;
    return true;
  }

  return {
    /**
     * Search cached messages of the given accounts.
     * @returns {Array<object>} summaries with accountId and folder, newest first
     */
    search(accountIds, text, opts = {}) {
      try {
        const d = reader();
        return d ? cache.searchIn(d, accountIds, text, opts) : [];
      } catch {
        // E.g. the database was replaced: open it again next time.
        close();
        return [];
      }
    },
    /** Close the connection (before the cache is deleted). */
    close
  };
}

module.exports = { create };
