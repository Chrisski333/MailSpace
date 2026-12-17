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
 *     photo ('data:image/…;base64,…' or ''; a small picture, see shrinkPhoto),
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
/**
 * Contact photos are kept small (about 160×160 pixels as JPEG, a few KB):
 * the address book file, its synchronised copy and the list of photos the
 * window loads stay small even with many contacts.
 */
const MAX_PHOTO = 64 * 1024;
const PHOTO_PATTERN = /^data:image\/(jpeg|png|gif|webp);base64,[A-Za-z0-9+/]+=*$/;

/**
 * Turns a larger picture into a small one. Set by the main process
 * (main.js, with Electron's nativeImage); without it (tests, other
 * processes) pictures that are too large are dropped.
 * @type {null | ((dataUrl: string) => string)}
 */
let photoShrinker = null;
function setPhotoShrinker(fn) { photoShrinker = typeof fn === 'function' ? fn : null; }

/** A valid, small photo data URL, or ''. */
function cleanPhoto(v) {
  if (typeof v !== 'string' || !v) return '';
  const url = v.replace(/\s+/g, '');
  if (url.length > 20 * 1024 * 1024 || !PHOTO_PATTERN.test(url)) return '';
  if (url.length <= MAX_PHOTO) return url;
  try {
    const small = photoShrinker ? photoShrinker(url) : '';
    return small && small.length <= MAX_PHOTO && PHOTO_PATTERN.test(small) ? small : '';
  } catch {
    return '';
  }
}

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
    photo: cleanPhoto(c?.photo),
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
    // Pairs the user marked as "not duplicates" (see findDuplicates).
    book.distinct = (Array.isArray(raw.distinct) ? raw.distinct : []).filter((p) => typeof p === 'string' && p.length <= 401).slice(0, 10000);
  } catch {
    book = { contacts: [], distinct: [] };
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
    if (set.has(c.uid)) Object.assign(c, { deleted: true, rev: now(), emails: [], phones: [], addresses: [], notes: '', photo: '' });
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
    for (const k of ['name', 'first', 'last', 'org', 'title', 'birthday', 'website', 'notes', 'photo']) {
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

/**
 * Photos of the contacts by address (lower case), for the message list and
 * the reading pane: { 'anna@example.org': 'data:image/jpeg;base64,…' }.
 */
function photos() {
  const out = {};
  for (const c of list()) {
    if (!c.photo) continue;
    for (const e of c.emails) out[e.value.toLowerCase()] = c.photo;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Duplicates                                                          */
/* ------------------------------------------------------------------ */

/** A name for comparing: lower case, without accents and punctuation, words sorted. */
function nameKey(name) {
  return String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean).sort().join(' ');
}

/**
 * A phone number for comparing: its digits, without the international
 * prefix (+49 / 0049 / leading 0), so "+49 171 1234567" and "0171/1234567"
 * match; the last nine digits decide. Very short numbers are not compared.
 */
function phoneKey(phone) {
  const d = String(phone || '').replace(/[^\d+]/g, '').replace(/^\+/, '00');
  if (d.replace(/^0+/, '').length < 6) return '';
  return d.slice(-9);
}

/** Levenshtein distance, stopping early above `max`. */
function distance(a, b, max = 2) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]);
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/**
 * Groups of contacts that are probably the same person: the same e-mail
 * address, the same phone number, or the same (or an almost equal) name.
 * Pairs marked "not duplicates" are left out.
 * @returns {Array<{uids:string[], reasons:string[]}>} reasons: 'email', 'phone', 'name'
 */
function findDuplicates() {
  const people = list();
  const distinct = new Set(load().distinct || []);
  const parent = new Map(people.map((c) => [c.uid, c.uid]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const reasons = new Map();
  const link = (a, b, why) => {
    if (a === b || distinct.has(pairKey(a, b))) return;
    parent.set(find(a), find(b));
    const k = pairKey(a, b);
    if (!reasons.has(k)) reasons.set(k, new Set());
    reasons.get(k).add(why);
  };
  // Same key: everybody with that key belongs together.
  const byKey = (keysOf, why) => {
    const seen = new Map();
    for (const c of people) {
      for (const k of new Set(keysOf(c).filter(Boolean))) {
        if (seen.has(k)) link(seen.get(k), c.uid, why); else seen.set(k, c.uid);
      }
    }
  };
  byKey((c) => c.emails.map((e) => e.value.toLowerCase()), 'email');
  byKey((c) => c.phones.map((p) => phoneKey(p.value)), 'phone');
  byKey((c) => [nameKey(c.name)].filter((n) => n.includes(' ') || n.length >= 4), 'name');
  // Almost equal names ("Meier"/"Meyer", a typo): only full names of some
  // length, compared within the same first letter to keep it fast.
  const named = people.map((c) => ({ uid: c.uid, key: nameKey(c.name) })).filter((x) => x.key.includes(' ') && x.key.length >= 8);
  const byLetter = new Map();
  for (const x of named) {
    const k = x.key[0];
    if (!byLetter.has(k)) byLetter.set(k, []);
    byLetter.get(k).push(x);
  }
  for (const group of byLetter.values()) {
    if (group.length > 3000) continue;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        if (group[i].key !== group[j].key && distance(group[i].key, group[j].key, 1) <= 1) link(group[i].uid, group[j].uid, 'name');
      }
    }
  }
  const groups = new Map();
  for (const c of people) {
    const root = find(c.uid);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(c.uid);
  }
  return [...groups.values()].filter((g) => g.length > 1).map((uids) => {
    const why = new Set();
    for (let i = 0; i < uids.length; i++) for (let j = i + 1; j < uids.length; j++) for (const r of reasons.get(pairKey(uids[i], uids[j])) || []) why.add(r);
    return { uids, reasons: ['email', 'phone', 'name'].filter((r) => why.has(r)) };
  });
}

/** Remember that these contacts are different people (no longer offered as duplicates). */
function markDistinct(uids) {
  const data = load();
  const set = new Set(data.distinct || []);
  const ids = (uids || []).filter((u) => typeof u === 'string' && u.length <= 200);
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) set.add(pairKey(ids[i], ids[j]));
  data.distinct = [...set].slice(-10000);
  save();
}

/** Fields of which the merged contact keeps one value (the user chooses). */
const SINGLE_FIELDS = ['name', 'first', 'last', 'org', 'title', 'birthday', 'website', 'photo'];

/**
 * Merge contacts into the first one. For the single-value fields the
 * chosen contact's value is taken (`choice`: field -> uid; without a
 * choice the first non-empty value); addresses, phone numbers, postal
 * addresses and categories are combined; different notes are joined. The
 * other contacts are removed (as tombstones, so that the removal reaches
 * other installations through the synchronisation).
 * @param {string[]} uids the contacts, the first one is kept
 * @param {Object<string,string>} [choice]
 * @returns {object} the merged contact
 */
function mergeContacts(uids, choice = {}) {
  const data = load();
  const parts = (uids || []).map((u) => data.contacts.find((c) => c.uid === u && !c.deleted)).filter(Boolean);
  if (parts.length < 2) throw Object.assign(new Error('Nothing to merge'), { code: 'NOTHING_TO_MERGE' });
  const [keep, ...rest] = parts;
  const merged = { ...keep };
  for (const k of SINGLE_FIELDS) {
    const chosen = parts.find((c) => c.uid === choice?.[k]);
    merged[k] = chosen ? chosen[k] : (parts.find((c) => c[k])?.[k] || '');
  }
  const union = (k, keyOf) => {
    const seen = new Set();
    merged[k] = [];
    for (const c of parts) for (const x of c[k] || []) { const key = keyOf(x); if (!seen.has(key)) { seen.add(key); merged[k].push(x); } }
  };
  union('emails', (e) => e.value.toLowerCase());
  union('phones', (p) => phoneKey(p.value) || p.value);
  union('addresses', (a) => [a.street, a.zip, a.city, a.country].join('|').toLowerCase());
  union('categories', (x) => x.toLowerCase());
  merged.notes = [...new Set(parts.map((c) => c.notes).filter(Boolean))].join('\n\n').slice(0, 20000);
  merged.collected = parts.every((c) => c.collected);
  const result = normalize({ ...merged, rev: now() });
  result.collected = merged.collected;
  data.contacts[data.contacts.indexOf(keep)] = result;
  for (const c of rest) Object.assign(c, { deleted: true, rev: now(), emails: [], phones: [], addresses: [], notes: '', photo: '' });
  save();
  return result;
}

module.exports = {
  findDuplicates, mergeContacts, markDistinct, phoneKey, nameKey,
  setPhotoShrinker, cleanPhoto, photos, MAX_PHOTO,
  setDirectory, list, all, saveContact, deleteContacts, byEmail, suggest, collect, importContacts, mergeRemote, normalize
};
