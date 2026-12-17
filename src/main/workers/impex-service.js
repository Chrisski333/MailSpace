'use strict';
/**
 * Import and export, running in its own process.
 *
 * Reading mbox files, Apple Mail folders and .eml files - often hundreds of
 * megabytes - and writing mbox and Outlook (.pst) exports happen here instead of in the main
 * process, which would otherwise be blocked while the files are read and
 * split (impex.js works synchronously). The main process moves the messages
 * between this process and the account process in small portions, so
 * memory use and message sizes stay bounded.
 */
const fs = require('node:fs');
const path = require('node:path');
const impex = require('../impex');
const pst = require('../pst');
const { PstExport } = require('../pstwrite');

/** Messages handed over per importNext() call. */
const IMPORT_BATCH = 20;

function create() {
  /** Open imports: handle -> remaining raw messages. Open exports: handle -> { fd | pst, file }. */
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

    /**
     * Create an export file (permissions 0600: it holds private mail).
     * @param {string} file
     * @param {{ format?: 'mbox'|'pst', storeName?: string }} [options]
     *   pst: an Outlook data file (pstwrite.js); folders are added with
     *   exportFolder() and messages go into one of them.
     */
    exportOpen(file, options = {}) {
      const handle = next++;
      if (options.format === 'pst') exports.set(handle, { pst: new PstExport(file, { storeName: options.storeName }), file });
      else exports.set(handle, { fd: fs.openSync(file, 'w', 0o600), file });
      return handle;
    },

    /** Add a folder to a PST export (parent: id from an earlier call, or null). @returns its id */
    exportFolder(handle, parent, name) {
      const e = exports.get(handle);
      if (!e?.pst) throw new Error('Export is not open');
      return e.pst.addFolder(parent, name);
    },

    /**
     * Append messages to an export: [{ raw, from, date, flags }]. For a
     * PST export `folder` is the id from exportFolder().
     */
    async exportWrite(handle, entries, folder) {
      const e = exports.get(handle);
      if (!e) throw new Error('Export is not open');
      for (const m of entries) {
        if (e.pst) await e.pst.addMessage(folder, Buffer.from(m.raw), { ...(m.flags || {}), date: m.date });
        else fs.writeSync(e.fd, impex.toMboxEntry(m.raw, { from: m.from, date: m.date }));
      }
      return true;
    },

    /**
     * Finish an export. With `discard` (after an error or cancel) the
     * unfinished file is removed.
     */
    exportClose(handle, discard = false) {
      const e = exports.get(handle);
      exports.delete(handle);
      if (!e) return true;
      try {
        if (e.pst && !discard) e.pst.finish();
        else if (e.pst) e.pst.abort();
        else fs.closeSync(e.fd);
      } catch (err) {
        discard = true;
        throw err;
      } finally {
        if (discard) fs.rmSync(e.file, { force: true });
      }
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
