'use strict';
/**
 * CSV import and export of the address book.
 *
 * Import understands the CSV files of Outlook, Google Contacts, Thunderbird
 * and Apple-related tools in English and German (column names are matched
 * case-insensitively; the separator , ; or tab is detected). Export writes
 * the Google/Outlook-compatible English column names, separated by commas,
 * with a byte order mark so that spreadsheet programs read UTF-8 correctly.
 */

/** Our fields and the column names that mean them. */
const COLUMNS = {
  name: ['name', 'display name', 'full name', 'anzeigename', 'vollständiger name', 'file as'],
  first: ['first name', 'given name', 'vorname'],
  last: ['last name', 'family name', 'surname', 'nachname'],
  email1: ['e-mail address', 'email address', 'e-mail 1 - value', 'primary email', 'e-mail-adresse', 'e-mail', 'email', 'erste e-mail-adresse'],
  email2: ['e-mail 2 address', 'e-mail 2 - value', 'secondary email', 'e-mail 2: adresse', 'e-mail 2', 'zweite e-mail-adresse'],
  email3: ['e-mail 3 address', 'e-mail 3 - value', 'e-mail 3: adresse', 'e-mail 3'],
  mobile: ['mobile phone', 'mobile', 'mobile number', 'mobiltelefon', 'handy'],
  home: ['home phone', 'telefon privat', 'privat'],
  work: ['business phone', 'work phone', 'telefon geschäftlich', 'geschäftlich', 'dienstlich'],
  phone: ['phone 1 - value', 'phone', 'telefon', 'primary phone'],
  org: ['company', 'organization', 'organization name', 'organization 1 - name', 'firma', 'organisation'],
  title: ['job title', 'title', 'organization 1 - title', 'position', 'berufsbezeichnung'],
  street: ['home street', 'street', 'address 1 - street', 'straße privat', 'straße', 'privatadresse'],
  city: ['home city', 'city', 'address 1 - city', 'ort privat', 'ort', 'stadt'],
  region: ['home state', 'state', 'address 1 - region', 'bundesland privat', 'bundesland', 'region'],
  zip: ['home postal code', 'postal code', 'zip', 'address 1 - postal code', 'postleitzahl privat', 'postleitzahl', 'plz'],
  country: ['home country/region', 'country', 'address 1 - country', 'land/region privat', 'land'],
  birthday: ['birthday', 'geburtstag'],
  website: ['web page', 'website', 'website 1 - value', 'webseite', 'webadresse'],
  notes: ['notes', 'note', 'notizen', 'anmerkungen'],
  categories: ['categories', 'group membership', 'kategorien', 'labels']
};

/** Find the separator: the one that appears most often in the first line. */
function separatorOf(text) {
  const first = text.split(/\r?\n/)[0] || '';
  const count = (ch) => first.split(ch).length - 1;
  return [',', ';', '\t'].sort((a, b) => count(b) - count(a))[0];
}

/** Parse CSV text (RFC 4180, quotes with "" inside) into rows. */
function parseCsv(text, sep = separatorOf(text)) {
  const rows = [];
  let row = [];
  let cur = '';
  let quoted = false;
  const s = String(text).replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') quoted = false;
      else cur += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === sep) { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cur); cur = '';
      if (row.some((x) => x !== '')) rows.push(row);
      row = [];
    } else cur += ch;
  }
  row.push(cur);
  if (row.some((x) => x !== '')) rows.push(row);
  return rows;
}

/** "17.05.1980", "05/17/1980" or "1980-05-17" -> "YYYY-MM-DD" (or ''). */
function parseDate(v) {
  const t = String(v || '').trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(t);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(t);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return '';
}

/** Parse a CSV address book into contacts (as for contacts.normalize). */
function parseContactsCsv(text) {
  const rows = parseCsv(text);
  if (rows.length < 2) return [];
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const col = {};
  for (const [field, names] of Object.entries(COLUMNS)) {
    const i = head.findIndex((h) => names.includes(h));
    if (i >= 0) col[field] = i;
  }
  const get = (row, f) => (col[f] != null ? String(row[col[f]] ?? '').trim() : '');
  return rows.slice(1).map((row) => {
    const emails = ['email1', 'email2', 'email3'].map((f) => get(row, f))
      // Google writes several addresses as "a ::: b" into one cell.
      .flatMap((v) => v.split(/\s*:::\s*/)).filter((v) => v.includes('@')).map((value) => ({ type: 'other', value }));
    const phones = [['mobile', 'mobile'], ['home', 'home'], ['work', 'work'], ['phone', 'other']]
      .map(([f, type]) => ({ type, value: get(row, f) })).filter((p) => p.value);
    const address = { type: 'home', street: get(row, 'street'), city: get(row, 'city'), region: get(row, 'region'), zip: get(row, 'zip'), country: get(row, 'country') };
    return {
      name: get(row, 'name'), first: get(row, 'first'), last: get(row, 'last'),
      emails, phones, org: get(row, 'org'), title: get(row, 'title'),
      addresses: [address].filter((a) => a.street || a.city || a.zip || a.country),
      birthday: parseDate(get(row, 'birthday')), website: get(row, 'website'), notes: get(row, 'notes'),
      categories: get(row, 'categories').split(/\s*(?::::|;|,)\s*/).map((x) => x.replace(/^\* /, '').trim()).filter((x) => x && !/^\* ?mycontacts$/i.test(x) && x !== 'myContacts')
    };
  });
}

/** Quote a CSV cell when needed; cells starting with = + - @ are protected against spreadsheet formulas. */
function cell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const EXPORT_HEAD = ['Name', 'First Name', 'Last Name', 'E-mail Address', 'E-mail 2 Address', 'E-mail 3 Address',
  'Mobile Phone', 'Home Phone', 'Business Phone', 'Company', 'Job Title', 'Home Street', 'Home City', 'Home State',
  'Home Postal Code', 'Home Country/Region', 'Birthday', 'Web Page', 'Notes', 'Categories'];

/** Contacts as CSV text. */
function exportContactsCsv(contacts) {
  const lines = [EXPORT_HEAD.join(',')];
  for (const c of contacts) {
    const phone = (t) => c.phones.find((p) => p.type === t)?.value || '';
    const a = c.addresses[0] || {};
    lines.push([c.name, c.first, c.last, c.emails[0]?.value, c.emails[1]?.value, c.emails[2]?.value,
      phone('mobile'), phone('home'), phone('work') || phone('other'), c.org, c.title,
      a.street, a.city, a.region, a.zip, a.country, c.birthday, c.website, c.notes, c.categories.join(';')].map(cell).join(','));
  }
  return '﻿' + lines.join('\r\n') + '\r\n';
}

module.exports = { parseCsv, parseContactsCsv, exportContactsCsv };
