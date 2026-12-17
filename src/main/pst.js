'use strict';
/**
 * Outlook data files (.pst, and offline copies .ost) - reading for the
 * import (point 16 of the suggestion list).
 *
 * Outlook keeps mail, contacts, calendars and tasks of an account in one
 * binary file (the "Personal Storage Table", [MS-PST]). There is no MIME
 * inside: every message is a set of MAPI properties (sender, recipients,
 * subject, plain / HTML / RTF body, attachments as separate objects).
 * This module reads such a file with the library pst-extractor (MIT; a
 * port of java-libpst, no native code, works on every platform) and
 *
 *  - lists the mail folders with the number of messages (`listFolders`),
 *  - turns the messages of a folder back into ordinary RFC 5322 messages
 *    (`.eml` sources) with nodemailer's MIME composer (`messagesOf`),
 *  - reads the contacts, for MailSpace's address book (`contactsOf`).
 *
 * Calendar items, tasks, notes and journal entries are skipped: MailSpace
 * has no calendar or task management.
 *
 * The file is only read, never changed. pst-extractor reads it piece by
 * piece (it is not loaded into memory as a whole), so files of several
 * gigabytes work; the import runs in the import/export process
 * (workers/impex-service.js) so the window stays responsive.
 */
const path = require('node:path');
const MailComposer = require('nodemailer/lib/mail-composer');

/** pst-extractor is loaded on first use (it is only needed for this import). */
let lib = null;
function pstLib() {
  if (!lib) lib = require('pst-extractor');
  return lib;
}

/** MAPI property ids that pst-extractor has no named getter for. */
const PR_FLAG_STATUS = 0x1090; // 2 = flagged ("follow up"), 1 = completed
const PR_SENDER_SMTP_ADDRESS = 0x5d01;
const PR_SENT_REPRESENTING_SMTP_ADDRESS = 0x5d02;

/** Largest attachment taken over (bigger ones are replaced by a note). */
const MAX_ATTACHMENT = 100 * 1024 * 1024;
/** Embedded messages (a mail attached to a mail) are followed this deep. */
const MAX_DEPTH = 3;

/**
 * Message classes that are not mail: appointments, contacts, tasks, notes,
 * journal entries and Outlook's internal items. Everything else (IPM.Note
 * and its variants, posts, meeting requests, delivery reports) is mail.
 */
const NOT_MAIL = /^IPM\.(Appointment|Contact|DistList|Task|StickyNote|Activity|Configuration|Microsoft|Outlook\.Recall|Schedule\.Inquiry|Aggregation|AbchPerson|Conversation|Sharing\.Index|ConversationAction)/i;

/**
 * Folder types: a folder holds mail when its container class is empty
 * (older files: "Deleted Items", personal folders) or IPF.Note / IPF.Imap.
 */
const isMailFolder = (cls) => !cls || /^IPF\.(Note|Imap)/i.test(cls);
const isContactFolder = (cls) => /^IPF\.Contact/i.test(cls || '');

/**
 * Folders of the file's own administration (search folders, views, the
 * "Finder" of an .ost): they hold no messages of their own and often
 * cannot be read at all.
 */
const SYSTEM_FOLDERS = new Set(['search root', 'spam search folder 2', 'finder', 'common views', 'views', 'shortcuts', 'root - public',
  'non_ipm_subtree', 'reminders', 'tracked mail processing', 'to-do search', 'contact search', 'eforms registry',
  'freebusy data', 'schedule', 'deferred action', 'conversation action settings', 'quick step settings', 'yammer root',
  'recoverable items', 'sync issues', 'files', 'externalcontacts']);

/** Open a file; the caller closes it with close(). */
function open(file) {
  const { PSTFile } = pstLib();
  return new PSTFile(path.resolve(file));
}

/** Close a file (errors are ignored: it is only read). */
function close(pst) {
  try { pst?.close(); } catch { /* already closed */ }
}

/**
 * pst-extractor writes notes about unreadable parts with console.log /
 * console.error. They mean nothing to a user (the part is skipped here as
 * well), so they are silenced while the library works.
 */
function quietly(fn) {
  const { log, error } = console;
  console.log = () => {};
  console.error = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
    console.error = error;
  }
}

/** A property read that may fail on damaged files: `fallback` then. */
function safe(fn, fallback = null) {
  try {
    const v = fn();
    return v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

/**
 * All folders of the file, depth first: [{ id, names, folder, cls, count }].
 * `names` is the path from the root (without the nameless root itself).
 * Unreadable folders are left out with their subfolders.
 */
function allFolders(pst) {
  const out = [];
  const walk = (folder, names) => {
    const subs = safe(() => (folder.hasSubfolders ? folder.getSubFolders() : []), []);
    for (const f of subs) {
      const name = safe(() => f.displayName, '') || '';
      if (SYSTEM_FOLDERS.has(name.trim().toLowerCase())) continue;
      const entry = {
        id: String(safe(() => f.descriptorNodeId, out.length)),
        names: [...names, name || '?'],
        folder: f,
        cls: safe(() => f.containerClass, '') || '',
        count: safe(() => f.contentCount, 0) || 0
      };
      out.push(entry);
      walk(f, entry.names);
    }
  };
  quietly(() => walk(pst.getRootFolder(), []));
  return out;
}

/**
 * Remove the wrapper folders every file has above the user's folders
 * ("Top of Personal Folders", "Root - Mailbox/IPM_SUBTREE", localised
 * names in other languages): the longest path prefix all mail folders
 * share. The last name of every folder is always kept.
 */
function trimPrefix(list) {
  const counted = list.filter((x) => x.count);
  if (!counted.length) return list.map((x) => ({ ...x, path: x.names }));
  let n = Math.min(...counted.map((x) => x.names.length - 1));
  for (let i = 0; i < n; i++) {
    if (!counted.every((x) => x.names[i] === counted[0].names[i])) { n = i; break; }
  }
  // Wrappers above the common part get an empty path and are left out.
  return list.map((x) => ({ ...x, path: x.names.slice(n) }));
}

/**
 * The mail folders of a file, for the import dialog: [{ id, path: [names],
 * count }] in tree order, and the number of contacts. Folders without
 * messages are listed when a subfolder has some (they keep the tree).
 */
function listFolders(pst) {
  const all = allFolders(pst);
  const mail = all.filter((x) => isMailFolder(x.cls));
  // Keep folders with messages and the folders above them.
  const keep = new Set();
  for (const x of mail) {
    if (!x.count) continue;
    for (let i = 1; i <= x.names.length; i++) keep.add(x.names.slice(0, i).join('\u0000'));
  }
  const listed = trimPrefix(mail.filter((x) => keep.has(x.names.join('\u0000'))));
  const contacts = all.filter((x) => isContactFolder(x.cls)).reduce((n, x) => n + x.count, 0);
  return {
    name: safe(() => pst.getMessageStore().displayName, '') || '',
    folders: listed.filter((x) => x.path.length).map((x) => ({ id: x.id, path: x.path, count: x.count })),
    contacts
  };
}

/* ------------------------------------------------------------------ */
/* Messages                                                            */
/* ------------------------------------------------------------------ */

/** A plain SMTP address, or '' (Exchange-internal X.500 names are no addresses). */
function smtp(value) {
  const v = String(value || '').trim();
  return /^[^\s@<>"]+@[^\s@<>"]+$/.test(v) ? v : '';
}

/**
 * Exchange stores internal senders and recipients with an X.500 name
 * ("/o=First Organization/ou=…/cn=Recipients/cn=…"); the SMTP address is a
 * separate property, if it was stored at all. Without one the name is kept
 * with an address of the reserved domain ".invalid" (RFC 2606), so the
 * message stays well-formed and nobody can be written to by mistake.
 */
function person(name, ...candidates) {
  const address = candidates.map(smtp).find(Boolean) || '';
  const n = String(name || '').trim();
  if (address) return { name: n && n !== address ? n : '', address };
  if (!n) return null;
  return { name: n, address: 'unknown@unknown.invalid' };
}

/** The sender of a message. */
function senderOf(m) {
  return person(
    safe(() => m.senderName, '') || safe(() => m.sentRepresentingName, ''),
    safe(() => (m.senderAddrtype === 'SMTP' ? m.senderEmailAddress : ''), ''),
    safe(() => m.getStringItem(PR_SENDER_SMTP_ADDRESS), ''),
    safe(() => (m.sentRepresentingAddressType === 'SMTP' ? m.sentRepresentingEmailAddress : ''), ''),
    safe(() => m.getStringItem(PR_SENT_REPRESENTING_SMTP_ADDRESS), ''),
    safe(() => m.senderEmailAddress, '')
  );
}

/** Recipients by kind: { to, cc, bcc } (MAPI recipient types 1, 2, 3). */
function recipientsOf(m) {
  const out = { to: [], cc: [], bcc: [] };
  const n = safe(() => m.numberOfRecipients, 0) || 0;
  for (let i = 0; i < n; i++) {
    const r = safe(() => m.getRecipient(i));
    if (!r) continue;
    const p = person(safe(() => r.displayName, ''), safe(() => r.smtpAddress, ''),
      safe(() => (r.addrType === 'SMTP' ? r.emailAddress : ''), ''), safe(() => r.emailAddress, ''));
    if (!p) continue;
    const kind = { 2: 'cc', 3: 'bcc' }[safe(() => r.recipientType, 1)] || 'to';
    out[kind].push(p);
  }
  return out;
}

/**
 * Header fields taken over from the original internet headers (when the
 * message came in by SMTP, Outlook keeps them): they matter for threads,
 * replies and mailing lists. Structural fields (content type, encoding)
 * are not: the body is composed anew.
 */
const KEPT_HEADERS = new Set(['references', 'reply-to', 'list-id', 'list-unsubscribe', 'list-unsubscribe-post', 'list-post',
  'auto-submitted', 'precedence', 'x-mailer', 'user-agent', 'organization', 'disposition-notification-to']);

/** Unfolded header fields of a header block: [{ key, value }] (value with original folding). */
function headerFields(text) {
  const out = [];
  for (const line of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
    if (/^[ \t]/.test(line) && out.length) { out[out.length - 1].value += `\r\n${line}`; continue; }
    const m = /^([!-9;-~]+):[ \t]?(.*)$/.exec(line);
    if (m) out.push({ key: m[1], value: m[2] });
  }
  return out;
}

/** A header's value from a header block ('' if missing). */
function headerValue(fields, name) {
  const f = fields.find((x) => x.key.toLowerCase() === name);
  return f ? f.value.replace(/\r\n[ \t]+/g, ' ').trim() : '';
}

/**
 * Text of an RTF body, for messages that have neither a plain nor an HTML
 * body (old Outlook versions). Rough: control words and groups that are
 * not text (fonts, colours, pictures) are removed, \par becomes a line
 * break, \'xx and \uN characters are decoded (Windows-1252 assumed).
 */
function rtfToText(rtf) {
  let s = String(rtf || '');
  if (!s.startsWith('{\\rtf')) return '';
  // Drop ignorable destinations and tables that are not text.
  s = s.replace(/\{\\\*[^{}]*(\{[^{}]*\}[^{}]*)*\}/g, '')
    .replace(/\{\\(fonttbl|colortbl|stylesheet|info|pict|object|header|footer)[^{}]*(\{[^{}]*(\{[^{}]*\}[^{}]*)*\}[^{}]*)*\}/g, '');
  const cp1252 = new TextDecoder('windows-1252');
  s = s.replace(/\\'([0-9a-f]{2})/gi, (_, h) => cp1252.decode(Uint8Array.of(parseInt(h, 16))))
    .replace(/\\u(-?\d+)\??/g, (_, n) => String.fromCharCode(Number(n) < 0 ? Number(n) + 65536 : Number(n)))
    .replace(/\\(par|line)\b ?/g, '\n').replace(/\\tab\b ?/g, '\t')
    .replace(/\\[a-z]+-?\d* ?/gi, '').replace(/\\([{}\\])/g, '$1').replace(/[{}]/g, '');
  return s.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** The bytes of an attachment (null when it cannot be read or is too large). */
function attachmentBytes(a) {
  const size = safe(() => a.filesize, 0) || safe(() => a.size, 0) || 0;
  if (size > MAX_ATTACHMENT) return null;
  const stream = safe(() => a.fileInputStream);
  if (!stream) return size === 0 ? Buffer.alloc(0) : null;
  const len = safe(() => stream.length?.toNumber?.() ?? stream.length, size) || size;
  const buf = Buffer.alloc(Number(len) || 0);
  if (!buf.length) return buf;
  return safe(() => { stream.readCompletely(buf); return buf; });
}

/**
 * Compose the RFC 5322 source of a message.
 * @param {object} m pst-extractor PSTMessage
 * @param {number} [depth] nesting of embedded messages
 * @returns {Promise<Buffer>}
 */
async function messageSource(m, depth = 0) {
  const headers = headerFields(safe(() => m.transportMessageHeaders, ''));
  const recipients = recipientsOf(m);
  const from = senderOf(m) || (headerValue(headers, 'from') || undefined);
  const date = safe(() => m.messageDeliveryTime) || safe(() => m.clientSubmitTime) || safe(() => m.creationTime) || undefined;
  const html = safe(() => m.bodyHTML, '') || '';
  let text = safe(() => m.body, '') || '';
  if (!html && !text) text = rtfToText(safe(() => m.bodyRTF, ''));

  const attachments = [];
  const n = safe(() => m.numberOfAttachments, 0) || 0;
  for (let i = 0; i < n; i++) {
    const a = quietly(() => safe(() => m.getAttachment(i)));
    if (!a) continue;
    const method = safe(() => a.attachMethod, 1);
    if (method === 5) {
      // An attached message ("item attachment"): composed the same way.
      const inner = depth < MAX_DEPTH ? safe(() => a.embeddedPSTMessage) : null;
      if (!inner) continue;
      const raw = await messageSource(inner, depth + 1).catch(() => null);
      if (!raw) continue;
      const subject = safe(() => inner.subject, '') || 'message';
      attachments.push({ filename: `${subject.replace(/[\\/:*?"<>|\r\n]+/g, ' ').slice(0, 120).trim() || 'message'}.eml`, content: raw, contentType: 'message/rfc822' });
      continue;
    }
    if (method !== 1 && method !== 6) continue; // links to files on the old computer
    const content = attachmentBytes(a);
    const filename = safe(() => a.longFilename, '') || safe(() => a.filename, '') || `attachment-${i + 1}`;
    if (!content) {
      attachments.push({ filename: `${filename}.txt`, content: `The attachment "${filename}" could not be taken over from the Outlook data file.\n`, contentType: 'text/plain; charset=utf-8' });
      continue;
    }
    const cid = String(safe(() => a.contentId, '') || '').replace(/^<|>$/g, '');
    const att = { filename, content, contentType: safe(() => a.mimeTag, '') || undefined };
    // Pictures shown inside the HTML text (cid: links) stay inline.
    if (cid && html.includes(`cid:${cid}`)) { att.cid = cid; att.contentDisposition = 'inline'; }
    attachments.push(att);
  }

  // S/MIME: Outlook keeps a signed message's complete MIME structure as an
  // attachment; that structure is the message (the signature stays valid).
  const cls = safe(() => m.messageClass, '') || '';
  if (/^IPM\.Note\.SMIME\.MultipartSigned/i.test(cls) && attachments.length === 1 && Buffer.isBuffer(attachments[0].content) &&
      /^(content-type|mime-version):/i.test(attachments[0].content.subarray(0, 200).toString('latin1').trimStart())) {
    return smimeSource(m, recipients, from, date, attachments[0].content);
  }

  const mail = {
    from,
    to: recipients.to, cc: recipients.cc, bcc: recipients.bcc,
    subject: safe(() => m.subject, '') || '',
    date: date instanceof Date && !Number.isNaN(date.getTime()) ? date : undefined,
    messageId: safe(() => m.internetMessageId, '') || headerValue(headers, 'message-id') || undefined,
    inReplyTo: safe(() => m.inReplyToId, '') || headerValue(headers, 'in-reply-to') || undefined,
    html: html || undefined,
    text: text || (html ? undefined : ''),
    attachments,
    headers: headers.filter((h) => KEPT_HEADERS.has(h.key.toLowerCase())).map((h) => ({ key: h.key, value: h.value, prepared: true }))
  };
  const priority = safe(() => m.importance, 1);
  if (priority === 2) mail.priority = 'high';
  else if (priority === 0) mail.priority = 'low';
  const compiled = new MailComposer(mail).compile();
  compiled.keepBcc = true; // sent messages keep their Bcc recipients
  return compiled.build();
}

/**
 * A signed S/MIME message: the original headers on top of the stored MIME
 * structure (taken unchanged, otherwise the signature would break).
 */
async function smimeSource(m, recipients, from, date, body) {
  const envelope = new MailComposer({
    from, to: recipients.to, cc: recipients.cc, bcc: recipients.bcc,
    subject: safe(() => m.subject, '') || '',
    date: date instanceof Date && !Number.isNaN(date.getTime()) ? date : undefined,
    messageId: safe(() => m.internetMessageId, '') || undefined,
    text: ''
  }).compile();
  envelope.keepBcc = true;
  const top = (await envelope.build()).toString('latin1').split(/\r\n\r\n/)[0]
    .split(/\r\n(?![ \t])/).filter((l) => !/^(content-type|content-transfer-encoding|mime-version):/i.test(l)).join('\r\n');
  return Buffer.concat([Buffer.from(`${top}\r\nMIME-Version: 1.0\r\n`, 'latin1'), body]);
}

/** Flags of a message for the upload: { seen, flagged, answered, draft, date }. */
function flagsOf(m) {
  const verb = safe(() => m.lastVerbExecuted, 0);
  const date = safe(() => m.messageDeliveryTime) || safe(() => m.clientSubmitTime) || null;
  return {
    seen: !!safe(() => m.isRead, true),
    flagged: safe(() => m.getIntItem(PR_FLAG_STATUS, 0), 0) === 2,
    answered: verb === 102 || verb === 103, // reply, reply to all
    draft: !!safe(() => m.isUnsent, false) && !safe(() => m.isSubmitted, false),
    date: date instanceof Date && !Number.isNaN(date.getTime()) ? date : undefined
  };
}

/**
 * Reader over the messages of one folder, a portion at a time.
 * @returns {{ next: (n: number) => Promise<Array<{raw: Buffer, flags: object, messageId: string}>>, skipped: () => number }}
 */
function messagesOf(pst, folderId) {
  const entry = allFolders(pst).find((x) => x.id === String(folderId));
  if (!entry) throw Object.assign(new Error('Folder not found in the Outlook data file'), { code: 'NOT_FOUND' });
  const folder = entry.folder;
  let done = false;
  let skipped = 0;
  return {
    async next(count) {
      const out = [];
      while (!done && out.length < count) {
        let m;
        try {
          m = quietly(() => folder.getNextChild());
        } catch {
          skipped++;
          continue;
        }
        if (!m) { done = true; break; }
        const cls = safe(() => m.messageClass, '') || '';
        if (NOT_MAIL.test(cls)) continue;
        try {
          const raw = await messageSource(m);
          out.push({ raw, flags: flagsOf(m), messageId: safe(() => m.internetMessageId, '') || '' });
        } catch {
          skipped++;
        }
      }
      return out;
    },
    skipped: () => skipped
  };
}

/* ------------------------------------------------------------------ */
/* Contacts                                                            */
/* ------------------------------------------------------------------ */

/** "YYYY-MM-DD" of a date, or ''. */
const day = (d) => (d instanceof Date && !Number.isNaN(d.getTime()) && d.getUTCFullYear() > 1601 ? d.toISOString().slice(0, 10) : '');

/**
 * The contacts of all contact folders, in the shape of MailSpace's address
 * book (contacts.js normalises them further).
 */
function contactsOf(pst) {
  const out = [];
  for (const x of allFolders(pst).filter((f) => isContactFolder(f.cls) && f.count)) {
    for (;;) {
      let c;
      try { c = quietly(() => x.folder.getNextChild()); } catch { continue; }
      if (!c) break;
      if (!/^IPM\.Contact/i.test(safe(() => c.messageClass, '') || '')) continue;
      const g = (k) => String(safe(() => c[k], '') || '').trim();
      const emails = [['email1EmailAddress', 'email1AddressType'], ['email2EmailAddress', 'email2AddressType'], ['email3EmailAddress', 'email3AddressType']]
        .map(([v]) => smtp(g(v))).filter(Boolean).map((value, i) => ({ type: i === 0 ? 'work' : 'other', value }));
      const phones = [['mobileTelephoneNumber', 'mobile'], ['businessTelephoneNumber', 'work'], ['homeTelephoneNumber', 'home'],
        ['primaryTelephoneNumber', 'other'], ['otherTelephoneNumber', 'other']].map(([k, type]) => ({ type, value: g(k) })).filter((p) => p.value);
      const addresses = [];
      const work = { type: 'work', street: g('workAddressStreet') || g('businessAddressStreet'), city: g('workAddressCity') || g('businessAddressCity'),
        region: g('workAddressState') || g('businessAddressStateOrProvince'), zip: g('workAddressPostalCode') || g('businessPostalCode'),
        country: g('workAddressCountry') || g('businessAddressCountry') };
      const home = { type: 'home', street: g('homeAddressStreet'), city: g('homeAddressCity'), region: g('homeAddressStateOrProvince'),
        zip: g('homeAddressPostalCode'), country: g('homeAddressCountry') };
      for (const a of [home, work]) if (a.street || a.city || a.zip) addresses.push(a);
      const first = g('givenName');
      const last = g('surname');
      const name = g('displayName') || [first, last].filter(Boolean).join(' ');
      if (!name && !emails.length) continue;
      out.push({
        name, first, last, org: g('companyName'), title: g('title'),
        emails, phones, addresses,
        birthday: day(safe(() => c.birthday)),
        website: g('businessHomePage') || g('personalHomePage'),
        notes: g('body').slice(0, 10000)
      });
    }
  }
  return out;
}

/**
 * For the import (mail.js importPst): the folder `name` directly below `parent` ('' = top level) in a folder
 * list. Every backend lists folders depth first with a `depth`, so the
 * parent of a folder is the nearest folder above it that is one level
 * higher.
 */
function childFolder(folders, parent, name) {
  const stack = [];
  for (const f of folders) {
    const depth = f.depth || 0;
    stack.length = depth;
    const up = depth ? stack[depth - 1] : '';
    if (up === parent && f.name === name) return f.path;
    stack[depth] = f.path;
  }
  return null;
}

module.exports = { childFolder, open, close, listFolders, messagesOf, contactsOf, messageSource, rtfToText, headerFields, person, trimPrefix, NOT_MAIL };
