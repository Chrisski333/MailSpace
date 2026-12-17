'use strict';
/**
 * Import and export, running in its own process.
 *
 * Reading mbox files, Apple Mail folders and .eml files - often hundreds of
 * megabytes - and writing mbox exports happen here instead of in the main
 * process, which would otherwise be blocked while the files are read and
 * split (impex.js works synchronously). The main process moves the messages
 * between this process and the account process in small portions, so
 * memory use and message sizes stay bounded.
 */
const fs = require('node:fs');
const path = require('node:path');
const impex = require('../impex');
const pst = require('../pst');

/** Messages handed over per importNext() call. */
const IMPORT_BATCH = 20;

function create() {
  /** Open imports: handle -> remaining raw messages. Open exports: handle -> file descriptor. */
  const imports = new Map();
  const exports = new Map();
  let next = 1;

  return {
    /**
     * Read the chosen files and folders. Returns a handle and the number of
     * messages found; the messages are then fetched with importNext().
     */
    importOpen(files) {
      const raws = files.flatMap((f) => impex.readImport(f));
      const handle = next++;
      imports.set(handle, raws);
      return { handle, count: raws.length };
    },

    /** The next messages of an import (an empty list at the end). */
    importNext(handle) {
      const raws = imports.get(handle);
      if (!raws) return [];
      return raws.splice(0, IMPORT_BATCH);
    },

    importClose(handle) {
      imports.delete(handle);
      return true;
    },

    /** Create an mbox file for an export (permissions 0600: it holds private mail). */
    exportOpen(file) {
      const handle = next++;
      exports.set(handle, fs.openSync(file, 'w', 0o600));
      return handle;
    },

    /** Append messages to an export: [{ raw, from, date }]. */
    exportWrite(handle, entries) {
      const fd = exports.get(handle);
      if (fd == null) throw new Error('Export is not open');
      for (const e of entries) fs.writeSync(fd, impex.toMboxEntry(e.raw, { from: e.from, date: e.date }));
      return true;
    },

    exportClose(handle) {
      const fd = exports.get(handle);
      exports.delete(handle);
      if (fd != null) fs.closeSync(fd);
      return true;
    },

    /**
     * Open an Outlook data file (.pst/.ost): its mail folders with message
     * counts and the number of contacts. See pst.js.
     */
    pstOpen(file) {
      const handle = next++;
      const file$ = pst.open(file);
      try {
        const info = pst.listFolders(file$);
        imports.set(handle, { pst: file$, readers: new Map() });
        return { handle, ...info };
      } catch (err) {
        pst.close(file$);
        throw err;
      }
    },

    /**
     * The next messages of a folder of an opened data file:
     * [{ raw, flags, messageId }], an empty list at the end, and the number
     * of messages that could not be read (damaged entries).
     */
    async pstNext(handle, folderId, count = IMPORT_BATCH) {
      const open = imports.get(handle);
      if (!open?.pst) throw new Error('Outlook data file is not open');
      if (!open.readers.has(folderId)) open.readers.set(folderId, pst.messagesOf(open.pst, folderId));
      const reader = open.readers.get(folderId);
      const messages = await reader.next(Math.max(1, Math.min(count, 100)));
      return { messages, skipped: reader.skipped() };
    },

    /** The contacts of an opened data file (address book shape). */
    pstContacts(handle) {
      const open = imports.get(handle);
      if (!open?.pst) throw new Error('Outlook data file is not open');
      return pst.contactsOf(open.pst);
    },

    pstClose(handle) {
      const open = imports.get(handle);
      imports.delete(handle);
      if (open?.pst) pst.close(open.pst);
      return true;
    },

    /** Thunderbird profile folders on this computer. */
    thunderbirdProfiles: () => impex.findThunderbirdProfiles(),

    /** Account settings found in a Thunderbird profile (no passwords). */
    thunderbirdAccounts: (profilePath) => impex.thunderbirdAccounts(fs.readFileSync(path.join(profilePath, 'prefs.js'), 'utf8'))
  };
}

module.exports = { create };
