'use strict';
/**
 * vCard import and export (RFC 6350 / vCard 4.0, 3.0 and 2.1).
 *
 * Export writes vCard 3.0: it is understood by Apple Contacts, Thunderbird,
 * Outlook, Google Contacts and every phone. Import reads 2.1, 3.0 and 4.0,
 * including folded lines, escaped characters, QUOTED-PRINTABLE values
 * (2.1) and parameters in both the old ("TYPE=WORK;TYPE=VOICE" or "WORK")
 * and the new form ("TYPE=work,voice").
 *
 * Photos and other binary values are skipped.
 */

/* ------------------------------------------------------------------ */
/* Export                                                              */
/* ------------------------------------------------------------------ */

/** Escape a text value (RFC 6350 3.4). */
const esc = (v) => String(v ?? '').replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');

/**
 * Fold a line at 75 octets (RFC 6350 3.2), never inside a UTF-8 character.
 */
function fold(line) {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line;
  const parts = [];
  let start = 0;
  let limit = 75;
  while (start < bytes.length) {
    let end = Math.min(start + limit, bytes.length);
    // Step back to the start of a UTF-8 character (continuation bytes are 10xxxxxx).
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    parts.push(bytes.subarray(start, end).toString('utf8'));
    start = end;
    limit = 74; // continuation lines start with a space
  }
  return parts.join('\r\n ');
}

const TYPE_OUT = { home: 'HOME', work: 'WORK', mobile: 'CELL', other: 'OTHER' };

/** One contact as a vCard 3.0 text. */
function toVCard(c) {
  const lines = ['BEGIN:VCARD', 'VERSION:3.0', `UID:${esc(c.uid)}`];
  lines.push(`FN:${esc(c.name || c.emails?.[0]?.value || '')}`);
  lines.push(`N:${esc(c.last)};${esc(c.first)};;;`);
  if (c.org) lines.push(`ORG:${esc(c.org)}`);
  if (c.title) lines.push(`TITLE:${esc(c.title)}`);
  for (const e of c.emails || []) {
    const t = e.type === 'mobile' ? 'OTHER' : TYPE_OUT[e.type] || 'OTHER';
    lines.push(`EMAIL;TYPE=INTERNET,${t}:${esc(e.value)}`);
  }
  for (const p of c.phones || []) {
    const t = p.type === 'mobile' ? 'CELL' : `${TYPE_OUT[p.type] || 'OTHER'},VOICE`;
    lines.push(`TEL;TYPE=${t}:${esc(p.value)}`);
  }
  for (const a of c.addresses || []) {
    const t = TYPE_OUT[a.type] === 'CELL' ? 'OTHER' : TYPE_OUT[a.type] || 'OTHER';
    lines.push(`ADR;TYPE=${t}:;;${esc(a.street)};${esc(a.city)};${esc(a.region)};${esc(a.zip)};${esc(a.country)}`);
  }
  if (c.birthday) lines.push(`BDAY:${c.birthday}`);
  if (c.website) lines.push(`URL:${esc(c.website)}`);
  if (c.notes) lines.push(`NOTE:${esc(c.notes)}`);
  if (c.categories?.length) lines.push(`CATEGORIES:${c.categories.map(esc).join(',')}`);
  // Photo: inline as in vCard 3.0 (ENCODING=b), which all programs read.
  const photo = /^data:image\/(jpeg|png|gif|webp);base64,(.+)$/.exec(c.photo || '');
  if (photo) lines.push(`PHOTO;ENCODING=b;TYPE=${photo[1].toUpperCase()}:${photo[2]}`);
  if (c.rev) lines.push(`REV:${c.rev}`);
  lines.push('END:VCARD');
  return lines.map(fold).join('\r\n') + '\r\n';
}

/** Several contacts as one .vcf file. */
function exportVCards(contacts) {
  return contacts.map(toVCard).join('');
}

/* ------------------------------------------------------------------ */
/* Import                                                              */
/* ------------------------------------------------------------------ */

/** Undo the escaping of a text value. */
function unesc(v) {
  return String(v).replace(/\\([\\,;nN:])/g, (m, ch) => (ch === 'n' || ch === 'N' ? '\n' : ch));
}

/** Split at a separator that is not escaped. */
function splitUnescaped(v, sep) {
  const out = [];
  let cur = '';
  for (let i = 0; i < v.length; i++) {
    if (v[i] === '\\' && i + 1 < v.length) { cur += v[i] + v[i + 1]; i++; continue; }
    if (v[i] === sep) { out.push(cur); cur = ''; continue; }
    cur += v[i];
  }
  out.push(cur);
  return out;
}

/** Decode QUOTED-PRINTABLE (vCard 2.1) in the given charset. */
function decodeQP(value, charset) {
  const bytes = [];
  const s = value.replace(/=\r?\n/g, '');
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { bytes.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; } else bytes.push(...Buffer.from(s[i], 'utf8'));
  }
  try { return new TextDecoder(charset || 'utf-8').decode(Uint8Array.from(bytes)); } catch { return Buffer.from(bytes).toString('utf8'); }
}

/**
 * Split a vCard file into logical lines: unfold continuation lines
 * (starting with a space or tab) and soft line breaks of 2.1
 * QUOTED-PRINTABLE values (a line ending in "=").
 */
function logicalLines(text) {
  const raw = String(text).replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  const out = [];
  for (const line of raw) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length) { out[out.length - 1] += line.slice(1); continue; }
    const prev = out[out.length - 1];
    if (prev && /QUOTED-PRINTABLE/i.test(prev.split(':')[0]) && prev.endsWith('=')) { out[out.length - 1] = prev + '\n' + line; continue; }
    out.push(line);
  }
  return out;
}

/** Parse "item1.EMAIL;TYPE=work,pref;CHARSET=UTF-8:value". */
function parseLine(line) {
  const colon = (() => {
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '"') quoted = !quoted;
      else if (line[i] === ':' && !quoted) return i;
    }
    return -1;
  })();
  if (colon < 0) return null;
  const [nameRaw, ...paramParts] = line.slice(0, colon).split(';');
  const name = nameRaw.replace(/^[^.]*\./, '').toUpperCase(); // drop "item1." groups
  const params = { TYPE: [] };
  for (const p of paramParts) {
    const eq = p.indexOf('=');
    if (eq < 0) { params.TYPE.push(p.toLowerCase()); continue; } // 2.1: "WORK"
    const k = p.slice(0, eq).toUpperCase();
    const v = p.slice(eq + 1).replace(/^"|"$/g, '');
    if (k === 'TYPE') params.TYPE.push(...v.toLowerCase().split(','));
    else params[k] = v;
  }
  let value = line.slice(colon + 1);
  if (/^quoted-printable$/i.test(params.ENCODING || '') || params.TYPE.includes('quoted-printable')) value = decodeQP(value, params.CHARSET);
  return { name, params, value };
}

/** Our type (home/work/mobile/other) from vCard TYPE parameters. */
function typeOf(types, isPhone) {
  if (isPhone && (types.includes('cell') || types.includes('mobile'))) return 'mobile';
  if (types.includes('work')) return 'work';
  if (types.includes('home')) return 'home';
  return 'other';
}

/** "1980-05-17", "19800517" or "--0517" (no year) -> "YYYY-MM-DD" or ''. */
function parseDate(v) {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(String(v).trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

/**
 * A contact photo from a PHOTO line as a data URL, or ''. Accepted are
 * inline pictures: vCard 4.0 "data:image/jpeg;base64,…" and vCard 2.1/3.0
 * "ENCODING=b" / "ENCODING=BASE64" with TYPE=JPEG/PNG/GIF. Links to
 * pictures elsewhere are not followed (that would tell the server when
 * the address book is opened).
 */
function photoOf(params, value) {
  const v = String(value || '').replace(/\s+/g, '');
  if (/^data:image\/(jpeg|png|gif|webp);base64,/i.test(v)) return v.replace(/^data:image\/([a-z]+)/i, (m, t) => `data:image/${t.toLowerCase()}`);
  if (!/^(b|base64)$/i.test(params.ENCODING || '') && !params.TYPE.includes('base64')) return '';
  const type = params.TYPE.find((x) => ['jpeg', 'jpg', 'png', 'gif', 'webp'].includes(x)) || 'jpeg';
  if (!/^[A-Za-z0-9+/]+=*$/.test(v)) return '';
  return `data:image/${type === 'jpg' ? 'jpeg' : type};base64,${v}`;
}

/** Parse a .vcf text into contacts (as for contacts.normalize). */
function parseVCards(text) {
  const contacts = [];
  let c = null;
  for (const line of logicalLines(text)) {
    if (/^BEGIN:VCARD$/i.test(line.trim())) { c = { emails: [], phones: [], addresses: [], categories: [] }; continue; }
    if (/^END:VCARD$/i.test(line.trim())) { if (c) contacts.push(c); c = null; continue; }
    if (!c) continue;
    const p = parseLine(line);
    if (!p) continue;
    const { name, params, value } = p;
    switch (name) {
      case 'UID': c.uid = unesc(value).replace(/^urn:uuid:/i, ''); break;
      case 'FN': c.name = unesc(value); break;
      case 'N': {
        const [last = '', first = ''] = splitUnescaped(value, ';').map(unesc);
        c.last = last; c.first = first;
        break;
      }
      case 'ORG': c.org = splitUnescaped(value, ';').map(unesc).filter(Boolean).join(', '); break;
      case 'TITLE': c.title = unesc(value); break;
      case 'EMAIL': c.emails.push({ type: typeOf(params.TYPE, false), value: unesc(value).replace(/^mailto:/i, '') }); break;
      case 'TEL': c.phones.push({ type: typeOf(params.TYPE, true), value: unesc(value).replace(/^tel:/i, '') }); break;
      case 'ADR': {
        const [, , street = '', city = '', region = '', zip = '', country = ''] = splitUnescaped(value, ';').map(unesc);
        c.addresses.push({ type: typeOf(params.TYPE, false), street, city, region, zip, country });
        break;
      }
      case 'BDAY': c.birthday = parseDate(value); break;
      case 'URL': if (!c.website) c.website = unesc(value); break;
      case 'NOTE': c.notes = unesc(value); break;
      case 'CATEGORIES': c.categories.push(...splitUnescaped(value, ',').map(unesc).map((x) => x.trim()).filter(Boolean)); break;
      case 'PHOTO': { const p = photoOf(params, value); if (p) c.photo = p; break; }
      default: break;
    }
  }
  return contacts;
}

module.exports = { toVCard, exportVCards, parseVCards, fold };
