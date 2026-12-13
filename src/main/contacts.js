'use strict';
/**
 * The address book.
 *
 * MailSpace keeps the contacts itself (there is no separate contacts
 * program). They are stored in <userData>/contacts.json (permissions 0600),
 * never in the program or the repository.
 *
 * A contact:
 *   { uid, name, first, last, emails: [{ type, value }], phones: [{ type, value }],
 *     org, title, addresses: [{ type, street, city, region, zip, country }],
 *     birthday ('YYYY-MM-DD' or ''), website, notes, categories: [string],
 *     collected (true: added automatically from written mail),
 *     rev (ISO time of the last change), deleted (true: removed - kept as a
 *     "tombstone" so that the removal reaches other installations, see
 *     contacts-sync.js) }
 *
 * Sources of contacts: manual entry, vCard/CSV import (vcard.js,
 * contacts-csv.js), the accounts' own address books (contacts-sources.js)
 * and, if the user wants, the addresses one writes to (collect()).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const TYPES = ['home', 'work', 'mobile', 'other'];
/** Tombstones older than this are forgotten. */
const TOMBSTONE_DAYS = 365;
/** Upper limits against absurd files. */
const MAX_CONTACTS = 50000;
const MAX_FIELD = 2000;

let dir = null;
let book = null;

/** Directory of the file (tests set a temporary one). */
function setDirectory(d) { dir = d; book = null; }

function file() {
  if (!dir) dir = require('electron').app.getPath('userData');
  return path.join(dir, 'contacts.json');
}

const str = (v, max = MAX_FIELD) => (typeof v === 'string' ? v.replace(/\0/g, '').trim().slice(0, max) : '');
const lower = (v) => str(v).toLowerCase();
const now = () => new Date().toISOString();

/** Bring a contact into the stored shape (also for imported data). */
function normalize(c) {
  const list = (v, fn) => (Array.isArray(v) ? v : []).map(fn).filter(Boolean);
  const typed = (x) => {
    const value = str(typeof x === 'string' ? x : x?.value, 320);
    if (!value) return null;
    const type = TYPES.includes(x?.type) ? x.type : 'other';
    return { type, value };
  };
  const out = {
    uid: /^[A-Za-z0-9._:@-]{1,200}$/.test(c?.uid || '') ? c.uid : crypto.randomUUID(),
    name: str(c?.name, 300),
    first: str(c?.first, 200),
    last: str(c?.last, 200),
    emails: list(c?.emails, typed).filter((e) => /@/.test(e.value)),
    phones: list(c?.phones, typed),
    org: str(c?.org, 300),
    title: str(c?.title, 300),
    addresses: list(c?.addresses, (a) => {
      if (!a || typeof a !== 'object') return null;
      const r = { type: TYPES.includes(a.type) ? a.type : 'other' };
      for (const k of ['street', 'city', 'region', 'zip', 'country']) r[k] = str(a[k], 500);
      return Object.values(r).slice(1).some(Boolean) ? r : null;
    }),
    birthday: /^\d{4}-\d{2}-\d{2}$/.test(c?.birthday || '') ? c.birthday : '',
    website: str(c?.website, 500),
    notes: str(c?.notes, 20000),
    categories: list(c?.categories, (x) => str(x, 100) || null),
    collected: !!c?.collected,
    rev: typeof c?.rev === 'string' && !Number.isNaN(Date.parse(c.rev)) ? c.rev : now()
  };
  if (c?.deleted) out.deleted = true;
  // Without a display name, the parts or the address stand in.
  if (!out.name) out.name = [out.first, out.last].filter(Boolean).join(' ');
  // Duplicate addresses (same address twice) are dropped.
  const seen = new Set();
  out.emails = out.emails.filter((e) => { const k = e.value.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  return out;
}

/** Load the address book (memoised). */
function load() {
  if (book) return book;
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8'));
    book = { contacts: (Array.isArray(raw.contacts) ? raw.contacts : []).slice(0, MAX_CONTACTS).map(normalize) };
  } catch {
    book = { contacts: [] };
  }
  return book;
}

/** Write atomically (temporary file, then rename). */
function save() {
  const f = file();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const limit = Date.now() - TOMBSTONE_DAYS * 86400000;
  book.contacts = book.contacts.filter((c) => !c.deleted || Date.parse(c.rev) >= limit);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(book, null, 1), { mode: 0o600 });
  fs.renameSync(`${f}.tmp`, f);
}

/** All contacts (without tombstones), sorted by name. */
function list() {
  const key = (c) => (c.last || c.name || c.emails[0]?.value || '').toLocaleLowerCase();
  return load().contacts.filter((c) => !c.deleted).sort((a, b) => key(a).localeCompare(key(b)));
}

/** All entries including tombstones (for the synchronisation). */
function all() { return load().contacts; }

/** Create or update a contact; returns the stored contact. */
function saveContact(contact) {
  const data = load();
  const c = normalize({ ...contact, rev: now(), deleted: false });
  if (!c.name && !c.emails.length && !c.phones.length && !c.org) {
    throw Object.assign(new Error('A contact needs a name, an address or a phone number.'), { code: 'CONTACT_EMPTY' });
  }
  c.collected = false; // edited by the user: no longer "collected"
  const i = data.contacts.findIndex((x) => x.uid === c.uid);
  if (i >= 0) data.contacts[i] = c;
  else {
    if (data.contacts.length >= MAX_CONTACTS) throw new Error('Too many contacts');
    data.contacts.push(c);
  }
  save();
  return c;
}

/** Remove contacts (kept as tombstones for the synchronisation). */
function deleteContacts(uids) {
  const set = new Set(uids);
  for (const c of load().contacts) {
    if (set.has(c.uid)) Object.assign(c, { deleted: true, rev: now(), emails: [], phones: [], addresses: [], notes: '' });
  }
  save();
}

/** Contact whose address list contains this address (case-insensitive), or null. */
function byEmail(address) {
  const a = lower(address);
  return a ? load().contacts.find((c) => !c.deleted && c.emails.some((e) => e.value.toLowerCase() === a)) || null : null;
}

/**
 * Completion for the To/Cc/Bcc fields: contacts (and their addresses)
 * whose name, organisation or address starts with, or a word of which
 * starts with, the typed text. Contacts entered by the user come before
 * collected ones.
 * @returns {Array<{name:string, address:string}>}
 */
function suggest(text, limit = 8) {
  const q = lower(text);
  if (!q) return [];
  const out = [];
  const starts = (v) => { const t = String(v || '').toLowerCase(); return t.startsWith(q) || t.split(/[\s.@_-]+/).some((w) => w.startsWith(q)); };
  for (const c of list().sort((a, b) => Number(a.collected) - Number(b.collected))) {
    const nameHit = starts(c.name) || starts(c.first) || starts(c.last) || starts(c.org);
    for (const e of c.emails) {
      if (nameHit || starts(e.value)) out.push({ name: c.name, address: e.value });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/**
 * Add addresses one wrote to as "collected" contacts, unless known.
 * @param {Array<{name?:string, address:string}>} people
 * @returns {number} how many were added
 */
function collect(people) {
  let added = 0;
  const data = load();
  for (const p of people || []) {
    const address = str(p?.address, 320);
    if (!/^[^\s@]+@[^\s@]+$/.test(address) || byEmail(address)) continue;
    if (data.contacts.length >= MAX_CONTACTS) break;
    data.contacts.push(normalize({ name: str(p.name, 300), emails: [{ type: 'other', value: address }], collected: true }));
    added++;
  }
  if (added) save();
  return added;
}

/**
 * Merge contacts from an import or an account into the address book.
 * A contact is the same when it has the same uid or shares an address with
 * an existing one; missing fields are then filled in (nothing the user
 * entered is overwritten). Others are added.
 * @returns {{added:number, updated:number}}
 */
function importContacts(contacts) {
  const data = load();
  let added = 0;
  let updated = 0;
  for (const raw of contacts || []) {
    const c = normalize(raw);
    if (!c.name && !c.emails.length && !c.phones.length) continue;
    const addr = new Set(c.emails.map((e) => e.value.toLowerCase()));
    const existing = data.contacts.find((x) => !x.deleted && (x.uid === c.uid || x.emails.some((e) => addr.has(e.value.toLowerCase()))));
    if (!existing) {
      if (data.contacts.some((x) => x.uid === c.uid)) c.uid = crypto.randomUUID();
      if (data.contacts.length >= MAX_CONTACTS) break;
      data.contacts.push({ ...c, collected: false, rev: now() });
      added++;
      continue;
    }
    let changed = false;
    for (const k of ['name', 'first', 'last', 'org', 'title', 'birthday', 'website', 'notes']) {
      if (!existing[k] && c[k]) { existing[k] = c[k]; changed = true; }
    }
    for (const k of ['emails', 'phones']) {
      const have = new Set(existing[k].map((x) => x.value.toLowerCase()));
      for (const x of c[k]) if (!have.has(x.value.toLowerCase())) { existing[k].push(x); changed = true; }
    }
    if (!existing.addresses.length && c.addresses.length) { existing.addresses = c.addresses; changed = true; }
    for (const cat of c.categories) if (!existing.categories.includes(cat)) { existing.categories.push(cat); changed = true; }
    if (existing.collected) { existing.collected = false; changed = true; }
    if (changed) { existing.rev = now(); updated++; }
  }
  save();
  return { added, updated };
}

/**
 * Merge another installation's address book (synchronisation): for every
 * uid the version with the newer `rev` wins, deletions included.
 * @returns {{changed:boolean}} whether the local book changed
 */
function mergeRemote(remote) {
  const data = load();
  const byUid = new Map(data.contacts.map((c) => [c.uid, c]));
  let changed = false;
  for (const raw of remote || []) {
    if (!raw || typeof raw.uid !== 'string') continue;
    const c = normalize(raw);
    if (c.uid !== raw.uid) continue; // invalid uid
    const mine = byUid.get(c.uid);
    if (!mine) {
      data.contacts.push(c);
      byUid.set(c.uid, c);
      changed = true;
    } else if (Date.parse(c.rev) > Date.parse(mine.rev)) {
      Object.assign(mine, c);
      if (!c.deleted) delete mine.deleted;
      changed = true;
    }
  }
  if (changed) save();
  return { changed };
}

module.exports = {
  setDirectory, list, all, saveContact, deleteContacts, byEmail, suggest, collect, importContacts, mergeRemote, normalize
};
