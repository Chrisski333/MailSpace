'use strict';
/**
 * Messages in the system search (point 37 of the feature list): Spotlight
 * on macOS, Windows Search, and the desktop search of Linux desktops
 * (GNOME Tracker / Localsearch, KDE Baloo).
 *
 * How it works: the system searches index files, not databases of other
 * programs. When the user switches this on, MailSpace keeps a folder with
 * one small .eml file per message of its offline cache: sender,
 * recipients, subject, date and the text of the message - no attachments,
 * no pictures, no HTML. Every system search can read .eml files (Spotlight
 * with the importer of Apple Mail, Windows Search with its built-in MIME
 * filter, Tracker and Baloo as text, since message/rfc822 is a kind of
 * text/plain for them). The file name is the subject, so the hits are
 * easy to tell apart.
 *
 * Opening a hit: each file carries the header X-MailSpace-Ref (account,
 * folder and id of the message). MailSpace is registered as a program for
 * .eml files (electron-builder.yml); when it opens such a file, it shows
 * the message from the account itself (see main.js openEmlFile), so
 * replying, moving and deleting work as usual. Other mail programs simply
 * show the copy.
 *
 * Privacy: the text of the messages lies unencrypted in that folder (like
 * in the cache, but in a place the system search reads). That is why it is
 * off by default and the settings say so; switching it off removes the
 * folder's files again. Trash and junk are never indexed.
 *
 * The files are written by the cache process (workers/cache-service.js),
 * which reads the cache database anyway; the main process only says when.
 * A manifest (index.json) remembers which files MailSpace wrote, so only
 * changed messages are written again and only own files are ever deleted.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const MailComposer = require('nodemailer/lib/mail-composer');
const { safeFileName } = require('./filenames');

/** Most messages in the index (the newest ones of the cache). */
const MAX_MESSAGES = 50000;
/** Characters of text per message file. */
const MAX_TEXT = 100 * 1024;
/** Name of the manifest and of the note for people who open the folder. */
const MANIFEST = 'index.json';
const README = 'README.txt';
/** Header that leads back to the message in MailSpace. */
const REF_HEADER = 'X-MailSpace-Ref';

const README_TEXT = [
  'MailSpace - messages for the system search',
  '',
  'This folder is created by MailSpace when "Find messages with the system search"',
  'is switched on in its settings. It holds a copy of the text of the messages in',
  'the MailSpace offline cache (no attachments), so that Spotlight, Windows Search',
  'or the desktop search can find them. Opening a file with MailSpace shows the',
  'message in MailSpace.',
  '',
  'MailSpace updates and removes these files itself. Switching the option off',
  'deletes them. Do not store other files here.',
  ''
].join('\n');

/**
 * Value of the X-MailSpace-Ref header: account, folder and uid as base64url
 * JSON (header-safe, whatever the folder name contains).
 */
function encodeRef(accountId, folder, uid) {
  return Buffer.from(JSON.stringify({ a: accountId, f: folder, u: uid })).toString('base64url');
}

/** Read X-MailSpace-Ref back: { accountId, folder, uid } or null. */
function decodeRef(value) {
  try {
    const o = JSON.parse(Buffer.from(String(value || '').trim(), 'base64url').toString('utf8'));
    if (typeof o?.a !== 'string' || typeof o.f !== 'string' || (typeof o.u !== 'string' && typeof o.u !== 'number')) return null;
    return { accountId: o.a, folder: o.f, uid: o.u };
  } catch {
    return null;
  }
}

/** X-MailSpace-Ref of a message source (only the header block is read). */
function refOf(raw) {
  const head = Buffer.from(raw).subarray(0, 64 * 1024).toString('latin1').split(/\r?\n\r?\n/)[0];
  // The value may be folded onto the next line (by other programs).
  const m = new RegExp(`^${REF_HEADER}:\\s*([A-Za-z0-9_-]+)`, 'im').exec(head);
  return m ? decodeRef(m[1]) : null;
}

/** "Name <address>" of a summary address, for the header. */
const addr = (a) => (a?.address ? { name: a.name || '', address: a.address } : null);

/**
 * The index file of one message.
 * @param {{account:string, folder:string, uid:any, summary:object, body:string}} row
 * @returns {Promise<Buffer>}
 */
function buildFile(row) {
  const s = row.summary;
  const date = new Date(s.date);
  return new MailComposer({
    from: addr(s.from) || undefined,
    to: (s.to || []).map(addr).filter(Boolean),
    subject: s.subject || '',
    date: Number.isNaN(date.getTime()) ? new Date() : date,
    messageId: s.messageId || undefined,
    // "prepared": written as it is, on one line (not folded).
    headers: { [REF_HEADER]: { prepared: true, value: encodeRef(row.account, row.folder, row.uid) } },
    text: String(row.body || '').slice(0, MAX_TEXT)
  }).compile().build();
}

/**
 * File name of a message: its subject (readable in the search results) and
 * a short hash of its identity (unique, stable while the message stays).
 */
function fileNameOf(row) {
  const hash = crypto.createHash('sha1').update(`${row.account}\n${row.folder}\n${JSON.stringify(row.uid)}`).digest('hex').slice(0, 10);
  const subject = safeFileName(String(row.summary.subject || '').replace(/\s+/g, ' ').trim(), 'Message').slice(0, 80).trim() || 'Message';
  return `${subject} [${hash}].eml`;
}

/** What makes a file outdated: anything shown in it. */
function stampOf(row) {
  const s = row.summary;
  return crypto.createHash('sha1')
    .update(JSON.stringify([s.subject, s.from, s.to, s.date, s.messageId, (row.body || '').length, (row.body || '').slice(0, 2000)]))
    .digest('hex').slice(0, 16);
}

/** The manifest: file name -> stamp of the files MailSpace wrote. */
function readManifest(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));
    return m && typeof m.files === 'object' ? m.files : {};
  } catch {
    return {};
  }
}

/** Is `name` a plain file name in the folder (no path, no tricks)? */
const plainName = (name) => typeof name === 'string' && name.endsWith('.eml') && path.basename(name) === name && !name.startsWith('.');

/**
 * Bring the folder up to date with the cache.
 * @param {string} dir the folder (created if necessary)
 * @param {Array<number>} ids cached messages, newest first (cache.indexIds)
 * @param {(id:number) => ({account:string, folder:string, uid:string, summary:string, body:string}|null)} get
 *        one message (cache.indexRow: uid and summary as JSON text)
 * @returns {Promise<{written:number, removed:number, total:number}>}
 */
async function sync(dir, ids, get) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const old = readManifest(dir);
  const files = {};
  let written = 0;
  for (const id of ids) {
    const r = get(id);
    if (!r) continue;
    const row = { account: r.account, folder: r.folder, uid: JSON.parse(r.uid), summary: JSON.parse(r.summary), body: r.body || '' };
    const name = fileNameOf(row);
    if (files[name]) continue;
    const stamp = stampOf(row);
    files[name] = stamp;
    if (old[name] === stamp && fs.existsSync(path.join(dir, name))) continue;
    fs.writeFileSync(path.join(dir, name), await buildFile(row), { mode: 0o600 });
    written++;
    // Let other requests of the cache process in between.
    if (written % 200 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  // Remove the files of messages that left the cache (only own files).
  let removed = 0;
  for (const name of Object.keys(old)) {
    if (files[name] || !plainName(name)) continue;
    try { fs.rmSync(path.join(dir, name), { force: true }); removed++; } catch { /* in use: next time */ }
  }
  fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify({ version: 1, files }), { mode: 0o600 });
  if (!fs.existsSync(path.join(dir, README))) fs.writeFileSync(path.join(dir, README), README_TEXT, { mode: 0o600 });
  return { written, removed, total: Object.keys(files).length };
}

/**
 * Remove everything MailSpace wrote into the folder (option switched off),
 * and the folder itself when nothing else is left in it.
 * @returns {number} removed message files
 */
function clear(dir) {
  if (!fs.existsSync(dir)) return 0;
  const old = readManifest(dir);
  let removed = 0;
  for (const name of Object.keys(old)) {
    if (!plainName(name)) continue;
    try { fs.rmSync(path.join(dir, name), { force: true }); removed++; } catch { /* ignore */ }
  }
  for (const f of [MANIFEST, README]) { try { fs.rmSync(path.join(dir, f), { force: true }); } catch { /* ignore */ } }
  try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch { /* not empty or in use */ }
  return removed;
}

module.exports = { sync, clear, buildFile, fileNameOf, encodeRef, decodeRef, refOf, MAX_MESSAGES, REF_HEADER };
