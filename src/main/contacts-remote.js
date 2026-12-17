'use strict';
/**
 * Two-way synchronisation of the address book with the address books of
 * the user's accounts (point 31): Google Contacts, Microsoft (Outlook.com,
 * Microsoft 365) and CardDAV servers (iCloud, Nextcloud, Fastmail,
 * mailbox.org, Posteo, ...). Changes made in MailSpace reach the server -
 * and so the phone - and changes made on the phone reach MailSpace.
 *
 * Per linked account MailSpace remembers, for every contact, which entry
 * on the server belongs to it, the server's version tag of that entry
 * (ETag / changeKey) and a fingerprint of the contact as it was when both
 * sides last agreed. A synchronisation compares both sides against that
 * state:
 *   - changed only in MailSpace          -> written to the server
 *   - changed only on the server         -> taken over into MailSpace
 *   - changed on both sides              -> the newer change wins
 *   - deleted on one side, unchanged on the other -> deleted on the other
 *   - deleted on one side, changed on the other   -> the change wins (the
 *     contact comes back)
 *   - new on the server -> linked to a MailSpace contact with the same
 *     address (no duplicates on the first synchronisation), else added
 *   - new in MailSpace  -> created on the server; addresses MailSpace
 *     collected automatically from written mail are not sent.
 *
 * Safety: if a server suddenly reports more than half of the linked
 * contacts as gone, nothing is deleted (a wrong address book or a server
 * fault must not empty the address book).
 *
 * The state is kept in <userData>/contacts-links/<accountId>.json
 * (permissions 0600). Tokens and passwords stay in store.js (encrypted).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const contacts = require('./contacts');
const { parseVCards, toVCard, fold } = require('./vcard');
const { elements, xmlText } = require('./contacts-sources');

const TIMEOUT = 30000;
const MAX_PAGES = 50;

/** Permissions for writing the address book. */
const GOOGLE_RW_SCOPE = 'https://www.googleapis.com/auth/contacts openid email';
const MICROSOFT_RW_SCOPE = 'https://graph.microsoft.com/Contacts.ReadWrite offline_access openid email';

/** Fields that are synchronised (photos only with CardDAV, see fingerprint). */
const FIELDS = ['name', 'first', 'last', 'emails', 'phones', 'org', 'title', 'addresses', 'birthday', 'website', 'notes'];

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

let dir = null;
/** Directory of the state files (default <userData>/contacts-links; tests set a temporary one). */
function setDirectory(d) { dir = d; }

function stateFile(accountId) {
  if (!dir) dir = path.join(require('electron').app.getPath('userData'), 'contacts-links');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(accountId)) throw new Error('Invalid account id');
  return path.join(dir, `${accountId}.json`);
}

/** { items: { localUid: { id, etag, hash } } } */
function loadState(accountId) {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(accountId), 'utf8'));
    return { items: s && typeof s.items === 'object' ? s.items : {} };
  } catch {
    return { items: {} };
  }
}

function saveState(accountId, state) {
  const f = stateFile(accountId);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(`${f}.tmp`, f);
}

/** Forget the link state of an account (when the link is removed). */
function forget(accountId) {
  try { fs.rmSync(stateFile(accountId), { force: true }); } catch { /* nothing to forget */ }
}

/**
 * Fingerprint of the synchronised fields of a contact. Lists are compared
 * without their order and types the other side cannot keep.
 */
function fingerprint(c, withPhoto) {
  const v = (x) => String(x || '').trim();
  const data = {
    name: v(c.name), first: v(c.first), last: v(c.last), org: v(c.org), title: v(c.title),
    birthday: v(c.birthday), website: v(c.website), notes: v(c.notes).replace(/\r\n/g, '\n'),
    emails: (c.emails || []).map((e) => v(e.value).toLowerCase()).sort(),
    phones: (c.phones || []).map((p) => v(p.value).replace(/[\s()/.-]/g, '')).sort(),
    addresses: (c.addresses || []).map((a) => [a.street, a.city, a.region, a.zip, a.country].map(v).join('|')).sort(),
    photo: withPhoto ? crypto.createHash('sha1').update(c.photo || '').digest('hex') : ''
  };
  return crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

/** A request; only https (passwords and tokens never travel unencrypted). */
async function request(url, { method = 'GET', headers = {}, body } = {}) {
  if (!/^https:\/\//i.test(url)) throw Object.assign(new Error('The address book needs an https:// address.'), { code: 'CARDDAV_HTTPS' });
  const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(TIMEOUT) });
  if (res.status === 401 || res.status === 403) {
    throw Object.assign(new Error('The server refused access to the address book.'), { code: 'CONTACTS_AUTH', status: res.status });
  }
  return res;
}

/** Throw a readable error for an unexpected answer. */
async function check(res, what) {
  if (res.ok || res.status === 207) return res;
  const text = await res.text().catch(() => '');
  throw Object.assign(new Error(`${what}: the server answered ${res.status}. ${text.slice(0, 300)}`), { status: res.status });
}

/* ------------------------------------------------------------------ */
/* CardDAV                                                             */
/* ------------------------------------------------------------------ */

const MANAGED = new Set(['FN', 'N', 'ORG', 'TITLE', 'EMAIL', 'TEL', 'ADR', 'BDAY', 'URL', 'NOTE', 'PHOTO', 'REV']);

/**
 * Put our fields into the server's vCard and keep everything else it holds
 * (other programs' data, e.g. instant messaging or labels).
 */
function mergeVCard(remote, contact) {
  const lines = String(remote).replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '').split(/\r\n|\n/).filter((l) => l !== '');
  const removedGroups = new Set();
  const kept = [];
  for (const line of lines) {
    const head = line.split(':')[0];
    const nameWithGroup = head.split(';')[0];
    const group = nameWithGroup.includes('.') ? nameWithGroup.split('.')[0].toLowerCase() : '';
    const name = nameWithGroup.replace(/^[^.]*\./, '').toUpperCase();
    if (MANAGED.has(name)) {
      if (group) removedGroups.add(group);
      continue;
    }
    kept.push({ line, group });
  }
  /* Labels of removed grouped entries ("item1.X-ABLabel") go with them. */
  const rest = kept.filter((k) => !k.group || !removedGroups.has(k.group)).map((k) => k.line);
  const end = rest.findIndex((l) => /^END:VCARD$/i.test(l));
  const ours = toVCard({ ...contact, rev: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), categories: [] })
    .split('\r\n').filter((l) => l && !/^(BEGIN|END):VCARD$|^VERSION:|^UID:/i.test(l))
    .map((l) => l.replace(/\r?\n[ \t]/g, ''));
  const out = [...rest.slice(0, end < 0 ? rest.length : end), ...ours, 'END:VCARD'];
  return out.map(fold).join('\r\n') + '\r\n';
}

/** The REV of a vCard as a date, or null. */
function revOf(vcard) {
  const m = /^REV[^:]*:(\S+)/mi.exec(vcard);
  if (!m) return null;
  const s = m[1].replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/, '$1-$2-$3T$4:$5:$6');
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

/**
 * A CardDAV address book (RFC 6352).
 * @param {string} book address of the address book collection
 * @param {{user:string, pass:string}} auth
 */
function cardDav(book, auth) {
  const authHeader = { Authorization: `Basic ${Buffer.from(`${auth.user}:${auth.pass}`).toString('base64')}` };
  const etagOf = async (href) => {
    const res = await request(href, {
      method: 'PROPFIND',
      headers: { ...authHeader, Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
      body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>'
    });
    const text = await (await check(res, 'CardDAV')).text();
    return xmlText((elements(text, 'getetag')[0] || '').trim()) || null;
  };
  return {
    photos: true,
    async list() {
      const query = '<?xml version="1.0" encoding="utf-8"?><card:addressbook-query xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav">' +
        '<d:prop><d:getetag/><card:address-data/></d:prop></card:addressbook-query>';
      const res = await request(book, { method: 'REPORT', headers: { ...authHeader, Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' }, body: query });
      const text = await (await check(res, 'CardDAV')).text();
      const out = [];
      for (const resp of elements(text, 'response')) {
        const data = elements(resp, 'address-data')[0];
        const href = elements(resp, 'href')[0];
        if (!data || !href) continue;
        const raw = xmlText(data);
        const c = parseVCards(raw)[0];
        if (!c) continue;
        out.push({ id: new URL(xmlText(href.trim()), book).href, etag: xmlText((elements(resp, 'getetag')[0] || '').trim()), updated: revOf(raw), contact: c, raw });
      }
      return out;
    },
    async create(contact) {
      const uid = crypto.randomUUID();
      const href = new URL(`${uid}.vcf`, book.endsWith('/') ? book : `${book}/`).href;
      const res = await request(href, {
        method: 'PUT',
        headers: { ...authHeader, 'Content-Type': 'text/vcard; charset=utf-8', 'If-None-Match': '*' },
        body: toVCard({ ...contact, uid, categories: [], rev: '' })
      });
      await check(res, 'CardDAV');
      return { id: href, etag: res.headers.get('etag') || await etagOf(href) };
    },
    async update(entry, contact) {
      const res = await request(entry.id, {
        method: 'PUT',
        headers: { ...authHeader, 'Content-Type': 'text/vcard; charset=utf-8', ...(entry.etag ? { 'If-Match': entry.etag } : {}) },
        body: mergeVCard(entry.raw || toVCard({ ...contact, uid: crypto.randomUUID() }), contact)
      });
      if (res.status === 412) throw Object.assign(new Error('Changed on the server meanwhile'), { code: 'CONFLICT' });
      await check(res, 'CardDAV');
      return { etag: res.headers.get('etag') || await etagOf(entry.id) };
    },
    async remove(entry) {
      const res = await request(entry.id, { method: 'DELETE', headers: { ...authHeader, ...(entry.etag ? { 'If-Match': entry.etag } : {}) } });
      if (res.status === 404 || res.status === 410) return;
      if (res.status === 412) throw Object.assign(new Error('Changed on the server meanwhile'), { code: 'CONFLICT' });
      await check(res, 'CardDAV');
    }
  };
}

/**
 * The address books of a CardDAV account: [{ url, name }]. Discovery as in
 * RFC 6764 (well-known address, principal, address book home).
 */
async function cardDavBooks(start, auth) {
  const authHeader = { Authorization: `Basic ${Buffer.from(`${auth.user}:${auth.pass}`).toString('base64')}` };
  const prop = (inner) => `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop>${inner}</d:prop></d:propfind>`;
  const propfind = async (url, inner, depth = '0') => {
    const res = await request(url, { method: 'PROPFIND', headers: { ...authHeader, Depth: depth, 'Content-Type': 'application/xml; charset=utf-8' }, body: prop(inner) });
    await check(res, 'CardDAV');
    return { text: await res.text(), url: res.url || url };
  };
  let principal = null;
  for (const url of [new URL('/.well-known/carddav', start).href, start]) {
    try {
      const r = await propfind(url, '<d:current-user-principal/>');
      const href = elements(elements(r.text, 'current-user-principal')[0] || '', 'href')[0];
      if (href) { principal = new URL(xmlText(href.trim()), r.url).href; break; }
    } catch (err) {
      if (err.code === 'CONTACTS_AUTH' || err.code === 'CARDDAV_HTTPS') throw err;
    }
  }
  if (!principal) throw Object.assign(new Error('No CardDAV address book was found at this address.'), { code: 'CARDDAV_NONE' });
  const r2 = await propfind(principal, '<card:addressbook-home-set/>');
  const homeHref = elements(elements(r2.text, 'addressbook-home-set')[0] || '', 'href')[0];
  if (!homeHref) throw Object.assign(new Error('No CardDAV address book was found at this address.'), { code: 'CARDDAV_NONE' });
  const home = new URL(xmlText(homeHref.trim()), r2.url).href;
  const r3 = await propfind(home, '<d:resourcetype/><d:displayname/>', '1');
  const books = elements(r3.text, 'response')
    .filter((resp) => /<(?:[A-Za-z0-9_-]+:)?addressbook[\s/>]/.test(resp))
    .map((resp) => ({
      url: new URL(xmlText(elements(resp, 'href')[0].trim()), r3.url).href,
      name: xmlText((elements(resp, 'displayname')[0] || '').trim())
    }));
  if (!books.length) throw Object.assign(new Error('No CardDAV address book was found at this address.'), { code: 'CARDDAV_NONE' });
  return books;
}

/* ------------------------------------------------------------------ */
/* Google People API                                                   */
/* ------------------------------------------------------------------ */

const G_FIELDS = 'names,emailAddresses,phoneNumbers,organizations,addresses,birthdays,urls,biographies,metadata';
const G_UPDATE = 'names,emailAddresses,phoneNumbers,organizations,addresses,birthdays,urls,biographies';
const gTypeIn = (t) => (/mobile/i.test(t || '') ? 'mobile' : /work/i.test(t || '') ? 'work' : /home/i.test(t || '') ? 'home' : 'other');
const gTypeOut = (t, phone) => (t === 'mobile' ? (phone ? 'mobile' : 'other') : t === 'work' ? 'work' : t === 'home' ? 'home' : 'other');

/** A Google person as a contact. */
function fromGoogle(p) {
  const n = p.names?.[0] || {};
  const b = p.birthdays?.find((x) => x.date)?.date;
  const org = p.organizations?.[0] || {};
  return {
    name: n.displayName || '', first: n.givenName || '', last: n.familyName || '',
    emails: (p.emailAddresses || []).map((e) => ({ type: gTypeIn(e.type), value: e.value })),
    phones: (p.phoneNumbers || []).map((x) => ({ type: gTypeIn(x.type), value: x.value })),
    org: org.name || '', title: org.title || '',
    addresses: (p.addresses || []).map((a) => ({ type: gTypeIn(a.type), street: a.streetAddress || '', city: a.city || '', region: a.region || '', zip: a.postalCode || '', country: a.country || '' })),
    birthday: b?.year ? `${b.year}-${String(b.month).padStart(2, '0')}-${String(b.day).padStart(2, '0')}` : '',
    website: p.urls?.[0]?.value || '',
    notes: p.biographies?.[0]?.value || ''
  };
}

/** A contact as a Google person (the fields MailSpace knows). */
function toGoogle(c) {
  const [y, m, d] = (c.birthday || '').split('-').map(Number);
  return {
    names: [{ givenName: c.first || (!c.last ? c.name : ''), familyName: c.last || '', ...(c.first || c.last ? {} : { unstructuredName: c.name || '' }) }],
    emailAddresses: (c.emails || []).map((e) => ({ value: e.value, type: gTypeOut(e.type) })),
    phoneNumbers: (c.phones || []).map((p) => ({ value: p.value, type: gTypeOut(p.type, true) })),
    organizations: c.org || c.title ? [{ name: c.org || '', title: c.title || '' }] : [],
    addresses: (c.addresses || []).map((a) => ({ type: gTypeOut(a.type), streetAddress: a.street, city: a.city, region: a.region, postalCode: a.zip, country: a.country })),
    birthdays: y ? [{ date: { year: y, month: m, day: d } }] : [],
    urls: c.website ? [{ value: c.website }] : [],
    biographies: c.notes ? [{ value: c.notes, contentType: 'TEXT_PLAIN' }] : []
  };
}

function google(token, base = 'https://people.googleapis.com/v1/') {
  const headers = () => ({ Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' });
  const updatedOf = (p) => {
    const times = (p.metadata?.sources || []).map((s) => Date.parse(s.updateTime)).filter((x) => !Number.isNaN(x));
    return times.length ? Math.max(...times) : null;
  };
  return {
    photos: false,
    async list() {
      const out = [];
      let pageToken = '';
      for (let i = 0; i < MAX_PAGES; i++) {
        const url = `${base}people/me/connections?pageSize=1000&personFields=${G_FIELDS}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
        const res = await check(await request(url, { headers: headers() }), 'Google Contacts');
        const data = await res.json();
        for (const p of data.connections || []) out.push({ id: p.resourceName, etag: p.etag, updated: updatedOf(p), contact: fromGoogle(p) });
        pageToken = data.nextPageToken;
        if (!pageToken) break;
      }
      return out;
    },
    async create(contact) {
      const res = await check(await request(`${base}people:createContact?personFields=metadata`, { method: 'POST', headers: headers(), body: JSON.stringify(toGoogle(contact)) }), 'Google Contacts');
      const p = await res.json();
      return { id: p.resourceName, etag: p.etag };
    },
    async update(entry, contact) {
      const url = `${base}${entry.id}:updateContact?updatePersonFields=${G_UPDATE}&personFields=metadata`;
      const res = await request(url, { method: 'PATCH', headers: headers(), body: JSON.stringify({ ...toGoogle(contact), etag: entry.etag }) });
      if (res.status === 400 && /etag/i.test(await res.clone().text().catch(() => ''))) throw Object.assign(new Error('Changed on the server meanwhile'), { code: 'CONFLICT' });
      const p = await (await check(res, 'Google Contacts')).json();
      return { etag: p.etag };
    },
    async remove(entry) {
      const res = await request(`${base}${entry.id}:deleteContact`, { method: 'DELETE', headers: headers() });
      if (res.status === 404) return;
      await check(res, 'Google Contacts');
    }
  };
}

/* ------------------------------------------------------------------ */
/* Microsoft Graph                                                     */
/* ------------------------------------------------------------------ */

/** A Graph contact as a contact. */
function fromGraph(c) {
  const addr = (a, type) => (a && (a.street || a.city || a.postalCode || a.countryOrRegion || a.state)
    ? { type, street: a.street || '', city: a.city || '', region: a.state || '', zip: a.postalCode || '', country: a.countryOrRegion || '' } : null);
  return {
    name: c.displayName || '', first: c.givenName || '', last: c.surname || '',
    emails: (c.emailAddresses || []).filter((e) => e.address).map((e) => ({ type: 'other', value: e.address })),
    phones: [
      ...(c.mobilePhone ? [{ type: 'mobile', value: c.mobilePhone }] : []),
      ...(c.homePhones || []).map((value) => ({ type: 'home', value })),
      ...(c.businessPhones || []).map((value) => ({ type: 'work', value }))
    ],
    org: c.companyName || '', title: c.jobTitle || '',
    addresses: [addr(c.homeAddress, 'home'), addr(c.businessAddress, 'work'), addr(c.otherAddress, 'other')].filter(Boolean),
    birthday: c.birthday ? String(c.birthday).slice(0, 10) : '',
    website: c.businessHomePage || '',
    notes: c.personalNotes || ''
  };
}

/** A contact as a Graph contact. Graph has three addresses (home, work, other) and one mobile number. */
function toGraph(c) {
  const phones = c.phones || [];
  const mobile = phones.find((p) => p.type === 'mobile');
  const addr = (type) => {
    const a = (c.addresses || []).find((x) => x.type === type) || (type === 'other' ? (c.addresses || []).find((x) => x.type === 'mobile') : null);
    return a ? { street: a.street, city: a.city, state: a.region, postalCode: a.zip, countryOrRegion: a.country } : {};
  };
  return {
    displayName: c.name || '', givenName: c.first || '', surname: c.last || '',
    emailAddresses: (c.emails || []).slice(0, 3).map((e) => ({ address: e.value, name: c.name || e.value })),
    mobilePhone: mobile?.value || null,
    homePhones: phones.filter((p) => p.type === 'home').map((p) => p.value),
    businessPhones: phones.filter((p) => p !== mobile && p.type !== 'home').map((p) => p.value),
    companyName: c.org || null, jobTitle: c.title || null,
    homeAddress: addr('home'), businessAddress: addr('work'), otherAddress: addr('other'),
    birthday: c.birthday ? `${c.birthday}T11:59:00Z` : null,
    businessHomePage: c.website || null,
    personalNotes: c.notes || null
  };
}

function microsoft(token, base = 'https://graph.microsoft.com/v1.0/') {
  const headers = () => ({ Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' });
  return {
    photos: false,
    async list() {
      const out = [];
      let url = `${base}me/contacts?$top=500`;
      for (let i = 0; url && i < MAX_PAGES; i++) {
        const data = await (await check(await request(url, { headers: headers() }), 'Microsoft')).json();
        for (const c of data.value || []) {
          const t = Date.parse(c.lastModifiedDateTime);
          out.push({ id: c.id, etag: c.changeKey || c['@odata.etag'] || '', updated: Number.isNaN(t) ? null : t, contact: fromGraph(c) });
        }
        url = data['@odata.nextLink'];
      }
      return out;
    },
    async create(contact) {
      const c = await (await check(await request(`${base}me/contacts`, { method: 'POST', headers: headers(), body: JSON.stringify(toGraph(contact)) }), 'Microsoft')).json();
      return { id: c.id, etag: c.changeKey || c['@odata.etag'] || '' };
    },
    async update(entry, contact) {
      const c = await (await check(await request(`${base}me/contacts/${encodeURIComponent(entry.id)}`, { method: 'PATCH', headers: headers(), body: JSON.stringify(toGraph(contact)) }), 'Microsoft')).json();
      return { etag: c.changeKey || c['@odata.etag'] || '' };
    },
    async remove(entry) {
      const res = await request(`${base}me/contacts/${encodeURIComponent(entry.id)}`, { method: 'DELETE', headers: headers() });
      if (res.status === 404) return;
      await check(res, 'Microsoft');
    }
  };
}

/* ------------------------------------------------------------------ */
/* Synchronisation                                                     */
/* ------------------------------------------------------------------ */

/** The fields of a server contact that MailSpace takes over (photos only where synchronised). */
function remoteFields(remote, withPhoto) {
  const out = {};
  for (const k of FIELDS) out[k] = remote[k] ?? (Array.isArray(remote[k]) ? [] : '');
  for (const k of ['emails', 'phones', 'addresses']) out[k] = remote[k] || [];
  if (withPhoto) out.photo = remote.photo || '';
  return out;
}

/** The normalised shape of a server contact (to compare it with a local one). */
const shaped = (c) => contacts.normalize({ ...c, uid: 'x' });

/**
 * Synchronise one linked address book.
 * @param {string} accountId
 * @param {object} adapter cardDav(), google() or microsoft()
 * @returns {Promise<{pulled:number, pushed:number, deleted:number, conflicts:number}>}
 */
async function syncLink(accountId, adapter) {
  const state = loadState(accountId);
  const withPhoto = !!adapter.photos;
  const remote = await adapter.list();
  const byId = new Map(remote.map((r) => [r.id, r]));
  const stats = { pulled: 0, pushed: 0, deleted: 0, conflicts: 0 };
  const local = () => new Map(contacts.all().map((c) => [c.uid, c]));
  let mine = local();

  /* Safety: a server that suddenly lost most linked contacts is not trusted. */
  const linked = Object.values(state.items);
  const gone = linked.filter((s) => !byId.has(s.id)).length;
  if (linked.length > 5 && gone > linked.length / 2) {
    throw Object.assign(new Error('The server reports most contacts as deleted; nothing was changed.'), { code: 'CONTACTS_MASS_DELETE' });
  }

  const mapped = new Set();
  const apply = (uid, fields) => {
    const c = mine.get(uid);
    const merged = { ...(c || {}), ...fields, uid, deleted: false };
    try {
      const saved = contacts.saveContact(merged);
      mine.set(uid, saved);
      return saved;
    } catch {
      return null; // a server entry without name, address or phone
    }
  };

  /* 1. Linked contacts. */
  for (const [uid, s] of Object.entries(state.items)) {
    const c = mine.get(uid);
    const r = byId.get(s.id);
    if (r) mapped.add(r.id);
    const localGone = !c || c.deleted;
    const localChanged = !localGone && fingerprint(c, withPhoto) !== s.hash;
    const remoteChanged = !!r && r.etag !== s.etag;
    try {
      if (!r && localGone) {
        delete state.items[uid];
      } else if (!r) {
        if (localChanged) {
          // Deleted on the server but changed here: create it again.
          const created = await adapter.create(c);
          state.items[uid] = { id: created.id, etag: created.etag, hash: fingerprint(c, withPhoto) };
          stats.pushed++;
        } else {
          contacts.deleteContacts([uid]);
          mine = local();
          delete state.items[uid];
          stats.deleted++;
        }
      } else if (localGone) {
        if (remoteChanged) {
          // Deleted here but changed on the server: it comes back.
          const saved = apply(uid, remoteFields(r.contact, withPhoto));
          if (saved) state.items[uid] = { id: r.id, etag: r.etag, hash: fingerprint(saved, withPhoto) };
          stats.pulled++;
        } else {
          await adapter.remove(r);
          delete state.items[uid];
          stats.deleted++;
        }
      } else if (localChanged && remoteChanged) {
        stats.conflicts++;
        const localTime = Date.parse(c.rev) || 0;
        if (r.updated && localTime > r.updated) {
          const u = await adapter.update(r, c);
          state.items[uid] = { id: r.id, etag: u.etag, hash: fingerprint(c, withPhoto) };
          stats.pushed++;
        } else {
          const saved = apply(uid, remoteFields(r.contact, withPhoto));
          if (saved) state.items[uid] = { id: r.id, etag: r.etag, hash: fingerprint(saved, withPhoto) };
          stats.pulled++;
        }
      } else if (localChanged) {
        const u = await adapter.update(r, c);
        state.items[uid] = { id: r.id, etag: u.etag, hash: fingerprint(c, withPhoto) };
        stats.pushed++;
      } else if (remoteChanged) {
        const saved = apply(uid, remoteFields(r.contact, withPhoto));
        if (saved) state.items[uid] = { id: r.id, etag: r.etag, hash: fingerprint(saved, withPhoto) };
        stats.pulled++;
      }
    } catch (err) {
      // A conflict (changed on the server during the synchronisation) is
      // settled next time; other errors stop the synchronisation.
      if (err.code !== 'CONFLICT') throw err;
    }
  }

  /* 2. New on the server: link to a contact with the same address, else add. */
  const linkedUids = new Set(Object.keys(state.items));
  for (const r of remote) {
    if (mapped.has(r.id)) continue;
    const rc = shaped(r.contact);
    const addresses = new Set(rc.emails.map((e) => e.value.toLowerCase()));
    const nameKey = (x) => String(x.name || '').trim().toLowerCase();
    const match = [...mine.values()].find((c) => !c.deleted && !linkedUids.has(c.uid) &&
      (c.emails.some((e) => addresses.has(e.value.toLowerCase())) || (!c.emails.length && !rc.emails.length && nameKey(c) && nameKey(c) === nameKey(rc))));
    if (match) {
      // First synchronisation: fill in what is missing on either side.
      contacts.importContacts([{ ...rc, uid: match.uid }]);
      mine = local();
      const merged = mine.get(match.uid);
      if (fingerprint(merged, withPhoto) !== fingerprint({ ...rc, photo: withPhoto ? rc.photo : '' }, withPhoto)) {
        const u = await adapter.update(r, merged).catch((err) => { if (err.code === 'CONFLICT') return null; throw err; });
        if (!u) continue;
        state.items[match.uid] = { id: r.id, etag: u.etag, hash: fingerprint(merged, withPhoto) };
        stats.pushed++;
      } else {
        state.items[match.uid] = { id: r.id, etag: r.etag, hash: fingerprint(merged, withPhoto) };
      }
      linkedUids.add(match.uid);
      continue;
    }
    const uid = crypto.randomUUID();
    const saved = apply(uid, remoteFields(r.contact, withPhoto));
    if (!saved) continue;
    state.items[uid] = { id: r.id, etag: r.etag, hash: fingerprint(saved, withPhoto) };
    linkedUids.add(uid);
    stats.pulled++;
  }

  /* 3. New in MailSpace (not collected automatically): create on the server. */
  for (const c of mine.values()) {
    if (c.deleted || c.collected || linkedUids.has(c.uid)) continue;
    const created = await adapter.create(c);
    state.items[c.uid] = { id: created.id, etag: created.etag, hash: fingerprint(c, withPhoto) };
    stats.pushed++;
    // Keep the state current: an error later must not create it twice.
    saveState(accountId, state);
  }

  saveState(accountId, state);
  return stats;
}

module.exports = {
  GOOGLE_RW_SCOPE, MICROSOFT_RW_SCOPE,
  setDirectory, loadState, forget, fingerprint, mergeVCard,
  cardDav, cardDavBooks, google, microsoft, syncLink,
  fromGoogle, toGoogle, fromGraph, toGraph
};
