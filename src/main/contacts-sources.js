'use strict';
/**
 * Taking over contacts that already exist in the user's accounts.
 *
 *  - Google: the Google People API (the contacts and the "other contacts"
 *    Gmail collects). Needs a one-time permission "see your contacts"
 *    (contacts.readonly, contacts.other.readonly); only an access token is
 *    used, nothing is stored.
 *  - Microsoft (Outlook.com, Microsoft 365, Exchange Online): Microsoft
 *    Graph /me/contacts with the one-time permission Contacts.Read.
 *  - iCloud and other CardDAV servers (Nextcloud, Fastmail, mailbox.org,
 *    Posteo, ...): CardDAV (RFC 6352) with the account's user name and
 *    (app-specific) password.
 *  - Every account: the people one wrote to, read from the "Sent" folder
 *    (mail.js recipientsOf).
 *
 * Every function returns contacts in the form of contacts.normalize();
 * merging them into the address book is done by contacts.importContacts().
 */
const { parseVCards } = require('./vcard');

/** Time limit of one request. */
const TIMEOUT = 30000;
/** Safety limit for paging. */
const MAX_PAGES = 50;

async function getJson(url, token) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw Object.assign(new Error(`The contacts service answered ${res.status}. ${text.slice(0, 300)}`), { status: res.status });
  }
  return res.json();
}

/* ------------------------------------------------------------------ */
/* Google People API                                                   */
/* ------------------------------------------------------------------ */

const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/contacts.readonly https://www.googleapis.com/auth/contacts.other.readonly openid email';
const GOOGLE_FIELDS = 'names,emailAddresses,phoneNumbers,organizations,addresses,birthdays,urls,biographies,photos';

/** At most this many photos are downloaded per account (one request each). */
const MAX_PHOTOS = 1000;

/** Run fn over the items, a few at a time. */
async function eachLimit(items, limit, fn) {
  let i = 0;
  const worker = async () => { while (i < items.length) { const item = items[i++]; await fn(item); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * Download a picture as a data URL ('' if it is none or fails). The main
 * process makes it small before storing (contacts.cleanPhoto).
 */
async function pictureAsDataUrl(url, token) {
  try {
    const res = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(TIMEOUT) });
    const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!res.ok || !/^image\/(jpeg|png|gif|webp)$/.test(type)) return '';
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > 10 * 1024 * 1024) return '';
    return `data:${type};base64,${buf.toString('base64')}`;
  } catch {
    return '';
  }
}

const gType = (t) => (/mobile/i.test(t || '') ? 'mobile' : /work/i.test(t || '') ? 'work' : /home/i.test(t || '') ? 'home' : 'other');

/** One People API person as a contact. */
function fromGooglePerson(p) {
  const n = p.names?.[0] || {};
  const b = p.birthdays?.find((x) => x.date?.year)?.date;
  const org = p.organizations?.[0] || {};
  return {
    name: n.displayName || '', first: n.givenName || '', last: n.familyName || '',
    emails: (p.emailAddresses || []).map((e) => ({ type: gType(e.type), value: e.value })),
    phones: (p.phoneNumbers || []).map((x) => ({ type: gType(x.type), value: x.value })),
    org: org.name || '', title: org.title || '',
    addresses: (p.addresses || []).map((a) => ({ type: gType(a.type), street: a.streetAddress || '', city: a.city || '', region: a.region || '', zip: a.postalCode || '', country: a.country || '' })),
    birthday: b ? `${b.year}-${String(b.month).padStart(2, '0')}-${String(b.day).padStart(2, '0')}` : '',
    website: p.urls?.[0]?.value || '',
    notes: p.biographies?.[0]?.value || '',
    // Address of the own photo (not Google's generated letter picture),
    // downloaded by googleContacts.
    photoUrl: (p.photos || []).find((x) => !x.default && /^https:\/\//.test(x.url || ''))?.url || ''
  };
}

/** All contacts and "other contacts" of a Google account. */
async function googleContacts(token) {
  const out = [];
  const pages = async (base, key) => {
    let pageToken = '';
    for (let i = 0; i < MAX_PAGES; i++) {
      const res = await getJson(base + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''), token);
      out.push(...(res[key] || []).map(fromGooglePerson));
      pageToken = res.nextPageToken;
      if (!pageToken) break;
    }
  };
  await pages(`https://people.googleapis.com/v1/people/me/connections?pageSize=1000&personFields=${GOOGLE_FIELDS}`, 'connections');
  // Photos: Google's picture addresses take a size suffix (=s160).
  await eachLimit(out.filter((c) => c.photoUrl).slice(0, MAX_PHOTOS), 6, async (c) => {
    c.photo = await pictureAsDataUrl(c.photoUrl.replace(/=s\d+(-c)?$/, '') + '=s160');
  });
  for (const c of out) delete c.photoUrl;
  // "Other contacts" (people one corresponded with) - optional.
  await pages('https://people.googleapis.com/v1/otherContacts?pageSize=1000&readMask=names,emailAddresses,phoneNumbers', 'otherContacts')
    .catch(() => {});
  return out;
}

/* ------------------------------------------------------------------ */
/* Microsoft Graph                                                     */
/* ------------------------------------------------------------------ */

const MICROSOFT_SCOPE = 'https://graph.microsoft.com/Contacts.Read openid email';

/** One Graph contact as a contact. */
function fromGraphContact(c) {
  const addr = (a, type) => (a && (a.street || a.city || a.postalCode || a.countryOrRegion)
    ? { type, street: a.street || '', city: a.city || '', region: a.state || '', zip: a.postalCode || '', country: a.countryOrRegion || '' } : null);
  return {
    name: c.displayName || '', first: c.givenName || '', last: c.surname || '',
    emails: (c.emailAddresses || []).map((e) => ({ type: 'other', value: e.address })),
    phones: [
      ...(c.mobilePhone ? [{ type: 'mobile', value: c.mobilePhone }] : []),
      ...(c.homePhones || []).map((value) => ({ type: 'home', value })),
      ...(c.businessPhones || []).map((value) => ({ type: 'work', value }))
    ],
    org: c.companyName || '', title: c.jobTitle || '',
    addresses: [addr(c.homeAddress, 'home'), addr(c.businessAddress, 'work'), addr(c.otherAddress, 'other')].filter(Boolean),
    birthday: c.birthday ? String(c.birthday).slice(0, 10) : '',
    website: c.businessHomePage || '',
    notes: c.personalNotes || '',
    categories: c.categories || [],
    graphId: c.id
  };
}

/** All contacts of a Microsoft account. */
async function microsoftContacts(token) {
  const out = [];
  let url = 'https://graph.microsoft.com/v1.0/me/contacts?$top=500';
  for (let i = 0; url && i < MAX_PAGES; i++) {
    const res = await getJson(url, token);
    out.push(...(res.value || []).map(fromGraphContact));
    url = res['@odata.nextLink'];
  }
  // Photos: Graph has no field telling whether a contact has one, so each
  // is asked for (a missing photo answers 404). Stops when throttled.
  let throttled = false;
  await eachLimit(out.filter((c) => c.graphId).slice(0, MAX_PHOTOS), 4, async (c) => {
    if (throttled) return;
    const id = encodeURIComponent(c.graphId);
    const res = await fetch(`https://graph.microsoft.com/v1.0/me/contacts/${id}/photo/$value`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT) }).catch(() => null);
    if (res?.status === 429) { throttled = true; return; }
    const type = (res?.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (res?.ok && /^image\/(jpeg|png|gif|webp)$/.test(type)) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length && buf.length < 10 * 1024 * 1024) c.photo = `data:${type};base64,${buf.toString('base64')}`;
    }
  });
  for (const c of out) delete c.graphId;
  return out;
}

/* ------------------------------------------------------------------ */
/* CardDAV (iCloud and others)                                         */
/* ------------------------------------------------------------------ */

/** Unescape the XML entities that occur in text content. */
const xmlText = (s) => String(s).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&amp;/g, '&');

/** Contents of all elements with this local name (any namespace prefix). */
function elements(xml, name) {
  const re = new RegExp(`<(?:[A-Za-z0-9_-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_-]+:)?${name}>`, 'g');
  return [...String(xml).matchAll(re)].map((m) => m[1]);
}

/** The <response> blocks of a multistatus answer. */
const responses = (xml) => elements(xml, 'response');

/**
 * One WebDAV request. Redirects are followed by fetch; only https is used
 * (a password must never travel unencrypted).
 */
async function dav(url, method, auth, body, depth = '0') {
  if (!/^https:\/\//i.test(url)) throw Object.assign(new Error('CardDAV needs an https:// address.'), { code: 'CARDDAV_HTTPS' });
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Basic ${Buffer.from(`${auth.user}:${auth.pass}`).toString('base64')}`, Depth: depth, 'Content-Type': 'application/xml; charset=utf-8' },
    body,
    signal: AbortSignal.timeout(TIMEOUT)
  });
  if (res.status === 401) throw Object.assign(new Error('The CardDAV server refused the user name or password.'), { code: 'CARDDAV_AUTH' });
  if (!res.ok && res.status !== 207) throw new Error(`The CardDAV server answered ${res.status}.`);
  return { text: await res.text(), url: res.url || url };
}

const PROP = (inner) => `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop>${inner}</d:prop></d:propfind>`;

/** Known CardDAV start addresses of providers. */
const CARDDAV_HOSTS = {
  icloud: 'https://contacts.icloud.com/'
};

/**
 * All contacts of all address books of a CardDAV account.
 * @param {string} start the server address (e.g. https://contacts.icloud.com/
 *        or https://cloud.example.org/remote.php/dav/)
 * @param {{user:string, pass:string}} auth
 */
async function cardDavContacts(start, auth) {
  let base = start;
  // 1. Who is the user? (well-known URL first, RFC 6764)
  let principal = null;
  for (const url of [new URL('/.well-known/carddav', start).href, start]) {
    try {
      const r = await dav(url, 'PROPFIND', auth, PROP('<d:current-user-principal/>'));
      const href = elements(elements(r.text, 'current-user-principal')[0] || '', 'href')[0];
      if (href) { principal = new URL(xmlText(href.trim()), r.url).href; base = r.url; break; }
    } catch (err) {
      if (err.code === 'CARDDAV_AUTH' || err.code === 'CARDDAV_HTTPS') throw err;
    }
  }
  if (!principal) throw Object.assign(new Error('No CardDAV address book was found at this address.'), { code: 'CARDDAV_NONE' });
  // 2. Where are the address books?
  const r2 = await dav(principal, 'PROPFIND', auth, PROP('<card:addressbook-home-set/>'));
  const homeHref = elements(elements(r2.text, 'addressbook-home-set')[0] || '', 'href')[0];
  if (!homeHref) throw Object.assign(new Error('No CardDAV address book was found at this address.'), { code: 'CARDDAV_NONE' });
  const home = new URL(xmlText(homeHref.trim()), r2.url || base).href;
  // 3. Which address books are there?
  const r3 = await dav(home, 'PROPFIND', auth, PROP('<d:resourcetype/>'), '1');
  const books = responses(r3.text)
    .filter((resp) => /<(?:[A-Za-z0-9_-]+:)?addressbook[\s/>]/.test(resp))
    .map((resp) => new URL(xmlText(elements(resp, 'href')[0].trim()), r3.url || home).href);
  // 4. The vCards of every address book.
  const out = [];
  for (const book of books) {
    const query = '<?xml version="1.0" encoding="utf-8"?><card:addressbook-query xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav">' +
      '<d:prop><card:address-data/></d:prop></card:addressbook-query>';
    const r = await dav(book, 'REPORT', auth, query, '1');
    for (const data of elements(r.text, 'address-data')) out.push(...parseVCards(xmlText(data)));
  }
  return out;
}

module.exports = {
  GOOGLE_SCOPE, MICROSOFT_SCOPE, CARDDAV_HOSTS,
  googleContacts, microsoftContacts, cardDavContacts, fromGooglePerson, fromGraphContact, elements, xmlText
};
