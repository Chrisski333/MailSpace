'use strict';
/**
 * Export of mail into a new Outlook data file (.pst, Unicode format).
 *
 * The messaging layer of [MS-PST] (section 2.4) needs a fair number of
 * internal nodes besides folders and messages: the message store, the
 * name-to-id map, the root folder, search folders and queues, and table
 * templates whose column sets Outlook expects. Instead of inventing them,
 * MailSpace starts from an empty data file made by Outlook
 * (pst-template/Empty.pst, published by Microsoft under the MIT license
 * in github.com/microsoft/outlook-pst-rs). All its nodes are copied into
 * the new file; MailSpace then adds its folders under "Top of Outlook data
 * file" (the IPM subtree) and the messages into them, and rebuilds the
 * tables that list them. The node database itself (blocks, B-trees,
 * allocation maps) is written from scratch by pstndb.js.
 *
 * Messages are written as they arrive, so big exports need little memory:
 * only one row per message is kept until finish() writes the folder
 * tables.
 *
 * Each message keeps its full original header block
 * (PR_TRANSPORT_MESSAGE_HEADERS), its text and HTML body and its
 * attachments; the recipient table lists To, Cc and Bcc.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readPst, NdbWriter } = require('./pstndb');
const { PT, parsePc, parseTc, buildPc, buildTc, SubnodeIds } = require('./pstltp');

const TEMPLATE = path.join(__dirname, 'pst-template', 'Empty.pst');

/* Node ids of the template ([MS-PST] 2.4.1). */
const NID_MESSAGE_STORE = 0x21;
const NID_IPM_SUBTREE = 0x8022; // "Top of Outlook data file"
const NID_HIERARCHY_TEMPLATE = 0x60d;
const NID_CONTENTS_TEMPLATE = 0x60e;
const NID_ASSOC_TEMPLATE = 0x60f;
const NID_ATTACHMENT_TABLE = 0x671;
const NID_RECIPIENT_TABLE = 0x692;

/* NID types. */
const T = { FOLDER: 0x02, MESSAGE: 0x04, ATTACHMENT: 0x05, HIERARCHY: 0x0d, CONTENTS: 0x0e, ASSOC: 0x0f };
const nidOf = (index, type) => ((index << 5) | type) >>> 0;

/* Property ids used here ([MS-OXPROPS]). */
const P = {
  IMPORTANCE: 0x0017, MESSAGE_CLASS: 0x001a, PRIORITY: 0x0026, SENSITIVITY: 0x0036, SUBJECT: 0x0037,
  CLIENT_SUBMIT_TIME: 0x0039, SENT_REPRESENTING_NAME: 0x0042, SENT_REPRESENTING_ADDRTYPE: 0x0064,
  SENT_REPRESENTING_EMAIL: 0x0065, CONVERSATION_TOPIC: 0x0070, TRANSPORT_HEADERS: 0x007d,
  SENDER_NAME: 0x0c1a, SENDER_ADDRTYPE: 0x0c1e, SENDER_EMAIL: 0x0c1f, RECIPIENT_TYPE: 0x0c15,
  DISPLAY_BCC: 0x0e02, DISPLAY_CC: 0x0e03, DISPLAY_TO: 0x0e04, DELIVERY_TIME: 0x0e06,
  MESSAGE_FLAGS: 0x0e07, MESSAGE_SIZE: 0x0e08, MESSAGE_STATUS: 0x0e17, HASATTACH: 0x0e1b,
  NORMALIZED_SUBJECT: 0x0e1d, RESPONSIBILITY: 0x0e0f, ATTACH_SIZE: 0x0e20, RECORD_KEY: 0x0ff9,
  OBJECT_TYPE: 0x0ffe, ENTRYID: 0x0fff, BODY: 0x1000, HTML: 0x1013, NATIVE_BODY: 0x1016,
  MESSAGE_ID: 0x1035, REFERENCES: 0x1039, IN_REPLY_TO: 0x1042, FLAG_STATUS: 0x1090,
  DISPLAY_NAME: 0x3001, ADDRTYPE: 0x3002, EMAIL: 0x3003, CREATION_TIME: 0x3007,
  LAST_MODIFIED: 0x3008, SEARCH_KEY: 0x300b, CONTENT_COUNT: 0x3602, CONTENT_UNREAD: 0x3603,
  SUBFOLDERS: 0x360a, CONTAINER_CLASS: 0x3613, ATTACH_DATA: 0x3701, ATTACH_EXTENSION: 0x3703,
  ATTACH_FILENAME: 0x3704, ATTACH_METHOD: 0x3705, ATTACH_LONG_FILENAME: 0x3707,
  RENDERING_POSITION: 0x370b, ATTACH_MIME_TAG: 0x370e, ATTACH_CONTENT_ID: 0x3712,
  ATTACH_FLAGS: 0x3714, DISPLAY_TYPE: 0x3900, SMTP_ADDRESS: 0x39fe, DISPLAY_NAME_7BIT: 0x39ff,
  SEND_RICH_INFO: 0x3a40, INTERNET_CPID: 0x3fde, SENDER_SMTP: 0x5d01, SENT_REPRESENTING_SMTP: 0x5d02,
  ATTACHMENT_HIDDEN: 0x7ffe
};

/* Store entry id properties that hold the store's unique id. */
const STORE_UID_PROPS = [0x35e0, 0x35e3, 0x35e6, 0x35e7];

/** JavaScript date -> FILETIME (100 ns since 1601) as BigInt. */
function filetime(date) {
  const ms = date instanceof Date && !Number.isNaN(date.getTime()) ? date.getTime() : Date.now();
  return (BigInt(ms) + 11644473600000n) * 10000n;
}

/** Subject without reply/forward prefixes (Outlook's "conversation topic"). */
function normalizedSubject(s) {
  return String(s || '').replace(/^\s*((re|aw|fw|fwd|wg|sv|vs|tr|r|rif|antw|odp|vb|ynt)\s*(\[\d+\])?\s*:\s*)+/i, '');
}

/** Names of an address list, as Outlook shows them in "To" / "Cc". */
function displayList(list) {
  return (list || []).map((a) => a.name || a.address).filter(Boolean).join('; ');
}

/** Flatten mailparser address objects into [{ name, address }]. */
function addresses(field) {
  const out = [];
  const add = (v) => {
    if (!v) return;
    if (Array.isArray(v)) return v.forEach(add);
    if (v.value) return add(v.value);
    if (v.group) return add(v.group);
    if (v.address || v.name) out.push({ name: v.name || '', address: v.address || '' });
  };
  add(field);
  return out;
}

/** One-off entry id of an SMTP recipient ([MS-OXCDATA] 2.2.5.1). */
function oneOffEntryId(name, address) {
  const providerUid = Buffer.from('812b1fa4bea310199d6e00dd010f5402', 'hex');
  const str = (s) => Buffer.from(`${s}\0`, 'utf16le');
  const flags = Buffer.alloc(4);
  const version = Buffer.alloc(4);
  /* Version 0, flags: MAPI_UNICODE (0x8000) | send as plain or rich text as Outlook decides. */
  version.writeUInt16LE(0, 0);
  version.writeUInt16LE(0x8000 | 0x0001, 2);
  return Buffer.concat([flags, providerUid, version, str(name || address), str('SMTP'), str(address)]);
}

/** Search key of an address: "SMTP:ADDRESS" in capitals with a terminating zero. */
const searchKey = (address) => Buffer.from(`SMTP:${String(address).toUpperCase()}\0`, 'latin1');

/** Shorten a file name to 8.3 form for PR_ATTACH_FILENAME. */
function shortName(name) {
  const ext = path.extname(name).slice(1, 4);
  const base = path.basename(name, path.extname(name)).replace(/[^A-Za-z0-9]/g, '').slice(0, 6) || 'FILE';
  return `${base.toUpperCase()}~1${ext ? `.${ext.toUpperCase()}` : ''}`;
}

/**
 * The header block of a raw message (everything before the first empty
 * line). Headers are ASCII by the standard; 8-bit headers are read as
 * UTF-8 when they are valid UTF-8, else as latin1 (no byte gets lost).
 */
function headerBlock(raw) {
  const bytes = raw.subarray(0, Math.min(raw.length, 1024 * 1024));
  const m = /\r?\n\r?\n/.exec(bytes.toString('latin1'));
  const head = m ? bytes.subarray(0, m.index + 2) : bytes;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(head);
  } catch {
    return head.toString('latin1');
  }
}

/** Importance from the message headers: 0 low, 1 normal, 2 high. */
function importanceOf(headers) {
  const imp = String(headers.get('importance') || '').toLowerCase();
  if (imp === 'high') return 2;
  if (imp === 'low') return 0;
  const prio = parseInt(String(headers.get('x-priority') || ''), 10);
  if (prio === 1 || prio === 2) return 2;
  if (prio === 4 || prio === 5) return 0;
  return 1;
}

class PstExport {
  /**
   * @param {string} file target file (overwritten)
   * @param {{ storeName?: string }} [options] storeName: name Outlook shows for the file
   */
  constructor(file, options = {}) {
    const template = readPst(fs.readFileSync(TEMPLATE));
    this.template = template;
    this.ndb = new NdbWriter(file, {
      bidNextB: Number(template.header.readBigUInt64LE(516)),
      bidNextP: Number(template.header.readBigUInt64LE(32))
    });
    this.storeName = options.storeName || 'MailSpace';
    this.rgnid = [];
    for (let i = 0; i < 32; i++) this.rgnid.push(template.header.readUInt32LE(44 + i * 4));
    this.nextFolder = this.rgnid[T.FOLDER] + 1;
    this.nextMessage = this.rgnid[T.MESSAGE] + 1;
    this.rowVer = 0x100;
    this.layouts = {
      hierarchy: parseTc(template.nodes.get(NID_HIERARCHY_TEMPLATE).data),
      contents: parseTc(template.nodes.get(NID_CONTENTS_TEMPLATE).data),
      assoc: parseTc(template.nodes.get(NID_ASSOC_TEMPLATE).data),
      attachments: parseTc(template.nodes.get(NID_ATTACHMENT_TABLE).data),
      recipients: parseTc(template.nodes.get(NID_RECIPIENT_TABLE).data)
    };
    /* Folders created by the export: nid -> { name, parent, rows, unread, children } */
    this.folders = new Map();
    this.messages = 0;
  }

  /**
   * Add a folder. @param {number|null} parent folder id from addFolder(), or null for the top level
   * @returns {number} the folder id (its NID)
   */
  addFolder(parent, name) {
    const parentNid = parent || NID_IPM_SUBTREE;
    const siblings = [...this.folders.values()].filter((f) => f.parent === parentNid).map((f) => f.name.toLowerCase());
    if (parentNid === NID_IPM_SUBTREE) siblings.push('deleted items');
    let unique = String(name || 'Folder').trim() || 'Folder';
    for (let n = 2; siblings.includes(unique.toLowerCase()); n++) unique = `${name} (${n})`;
    const nid = nidOf(this.nextFolder++, T.FOLDER);
    this.folders.set(nid, { nid, name: unique, parent: parentNid, rows: [], count: 0, unread: 0, children: [] });
    if (parent) this.folders.get(parent).children.push(nid);
    return nid;
  }

  /**
   * Add a message to a folder.
   * @param {number} folder id from addFolder()
   * @param {Buffer} raw the message as received (RFC 5322)
   * @param {{ seen?: boolean, flagged?: boolean, answered?: boolean, draft?: boolean, date?: Date|string }} [state]
   */
  async addMessage(folder, raw, state = {}) {
    const f = this.folders.get(folder);
    if (!f) throw new Error('Unknown folder');
    const { simpleParser } = require('mailparser');
    const mail = await simpleParser(raw, { skipImageLinks: true, skipTextLinks: true, skipTextToHtml: true, keepCidLinks: true });
    const nid = nidOf(this.nextMessage++, T.MESSAGE);
    const big = new SubnodeIds();
    const props = [];
    const prop = (id, type, value) => {
      if (value === undefined || value === null || value === '') return;
      props.push({ id, type, value });
    };

    const from = addresses(mail.from)[0] || { name: '', address: '' };
    const to = addresses(mail.to);
    const cc = addresses(mail.cc);
    const bcc = addresses(mail.bcc);
    const sent = mail.date instanceof Date && !Number.isNaN(mail.date.getTime()) ? mail.date : null;
    const received = state.date ? new Date(state.date) : sent || new Date();
    const attachments = (mail.attachments || []).filter((a) => a.content);
    const flags = (state.seen ? 0x01 : 0) | (state.draft ? 0x08 : 0) | (attachments.length ? 0x10 : 0);
    const subject = mail.subject || '';

    prop(P.MESSAGE_CLASS, PT.UNICODE, 'IPM.Note');
    prop(P.SUBJECT, PT.UNICODE, subject);
    prop(P.CONVERSATION_TOPIC, PT.UNICODE, normalizedSubject(subject));
    prop(P.NORMALIZED_SUBJECT, PT.UNICODE, normalizedSubject(subject));
    prop(P.IMPORTANCE, PT.I4, importanceOf(mail.headers));
    prop(P.PRIORITY, PT.I4, 0);
    prop(P.SENSITIVITY, PT.I4, 0);
    if (sent) prop(P.CLIENT_SUBMIT_TIME, PT.SYSTIME, filetime(sent));
    prop(P.DELIVERY_TIME, PT.SYSTIME, filetime(received));
    prop(P.CREATION_TIME, PT.SYSTIME, filetime(received));
    prop(P.LAST_MODIFIED, PT.SYSTIME, filetime(received));
    prop(P.SENDER_NAME, PT.UNICODE, from.name || from.address);
    prop(P.SENDER_EMAIL, PT.UNICODE, from.address);
    prop(P.SENDER_SMTP, PT.UNICODE, from.address);
    if (from.address) prop(P.SENDER_ADDRTYPE, PT.UNICODE, 'SMTP');
    prop(P.SENT_REPRESENTING_NAME, PT.UNICODE, from.name || from.address);
    prop(P.SENT_REPRESENTING_EMAIL, PT.UNICODE, from.address);
    prop(P.SENT_REPRESENTING_SMTP, PT.UNICODE, from.address);
    if (from.address) prop(P.SENT_REPRESENTING_ADDRTYPE, PT.UNICODE, 'SMTP');
    prop(P.DISPLAY_TO, PT.UNICODE, displayList(to));
    prop(P.DISPLAY_CC, PT.UNICODE, displayList(cc));
    prop(P.DISPLAY_BCC, PT.UNICODE, displayList(bcc));
    prop(P.MESSAGE_FLAGS, PT.I4, flags);
    prop(P.MESSAGE_SIZE, PT.I4, Math.min(raw.length, 0x7fffffff));
    prop(P.MESSAGE_STATUS, PT.I4, 0);
    prop(P.HASATTACH, PT.BOOLEAN, attachments.length > 0);
    prop(P.SEARCH_KEY, PT.BINARY, crypto.randomBytes(16));
    prop(P.MESSAGE_ID, PT.UNICODE, mail.messageId);
    prop(P.IN_REPLY_TO, PT.UNICODE, mail.inReplyTo);
    prop(P.REFERENCES, PT.UNICODE, Array.isArray(mail.references) ? mail.references.join(' ') : mail.references);
    prop(P.TRANSPORT_HEADERS, PT.UNICODE, headerBlock(raw));
    prop(P.INTERNET_CPID, PT.I4, 65001);
    if (state.flagged) prop(P.FLAG_STATUS, PT.I4, 2);
    if (state.answered) {
      prop(0x1081, PT.I4, 102); // PR_LAST_VERB_EXECUTED: EXCHIVERB_REPLYTOSENDER
      prop(0x1080, PT.I4, 0x105); // PR_ICON_INDEX: "replied" icon
    }
    if (mail.text) prop(P.BODY, PT.UNICODE, mail.text);
    if (typeof mail.html === 'string' && mail.html) {
      prop(P.HTML, PT.BINARY, Buffer.from(mail.html, 'utf8'));
      prop(P.NATIVE_BODY, PT.I4, 3); // HTML
    } else {
      prop(P.NATIVE_BODY, PT.I4, 1); // plain text
    }

    /* Subnodes: recipient table, attachment table and attachments, big values. */
    const subs = [];
    const recipients = [
      ...to.map((a) => ({ ...a, type: 1 })),
      ...cc.map((a) => ({ ...a, type: 2 })),
      ...bcc.map((a) => ({ ...a, type: 3 }))
    ].filter((r) => r.address);
    const recipientBig = new SubnodeIds(0x100);
    const recipientRows = recipients.map((r, i) => ({
      rowId: i,
      rowVer: this.rowVer++,
      cells: new Map([
        [P.RECIPIENT_TYPE, r.type], [P.RESPONSIBILITY, false], [P.RECORD_KEY, crypto.randomBytes(16)],
        [P.OBJECT_TYPE, 6], [P.ENTRYID, oneOffEntryId(r.name, r.address)],
        [P.DISPLAY_NAME, r.name || r.address], [P.ADDRTYPE, 'SMTP'], [P.EMAIL, r.address],
        [P.SEARCH_KEY, searchKey(r.address)], [P.DISPLAY_TYPE, 0],
        [P.DISPLAY_NAME_7BIT, r.name || r.address], [P.SEND_RICH_INFO, false]
      ])
    }));
    subs.push(this.writeNode(NID_RECIPIENT_TABLE, buildTc(this.layouts.recipients, recipientRows, recipientBig), recipientBig));

    if (attachments.length) {
      const rows = [];
      attachments.forEach((a, i) => {
        const anid = nidOf(0x100 + i, T.ATTACHMENT);
        const name = a.filename || (a.contentType === 'message/rfc822' ? 'message.eml' : `attachment-${i + 1}`);
        const abig = new SubnodeIds();
        const aprops = [
          { id: P.ATTACH_METHOD, type: PT.I4, value: 1 }, // ATTACH_BY_VALUE
          { id: P.ATTACH_SIZE, type: PT.I4, value: a.content.length },
          { id: P.RENDERING_POSITION, type: PT.I4, value: 0xffffffff },
          { id: P.ATTACH_DATA, type: PT.BINARY, value: a.content },
          { id: P.ATTACH_LONG_FILENAME, type: PT.UNICODE, value: name },
          { id: P.ATTACH_FILENAME, type: PT.UNICODE, value: shortName(name) },
          { id: P.DISPLAY_NAME, type: PT.UNICODE, value: name },
          { id: P.ATTACH_MIME_TAG, type: PT.UNICODE, value: a.contentType || 'application/octet-stream' },
          { id: 0x0ffe, type: PT.I4, value: 7 } // PR_OBJECT_TYPE: MAPI_ATTACH
        ];
        if (path.extname(name)) aprops.push({ id: P.ATTACH_EXTENSION, type: PT.UNICODE, value: path.extname(name) });
        if (a.cid) aprops.push({ id: P.ATTACH_CONTENT_ID, type: PT.UNICODE, value: a.cid });
        if (a.related) {
          aprops.push({ id: P.ATTACHMENT_HIDDEN, type: PT.BOOLEAN, value: true });
          aprops.push({ id: P.ATTACH_FLAGS, type: PT.I4, value: 4 }); // ATT_MHTML_REF
        }
        subs.push(this.writeNode(anid, buildPc(aprops, abig), abig));
        rows.push({
          rowId: anid,
          rowVer: this.rowVer++,
          cells: new Map([[P.ATTACH_SIZE, a.content.length], [P.ATTACH_FILENAME, name], [P.ATTACH_METHOD, 1], [P.RENDERING_POSITION, 0xffffffff]])
        });
      });
      const tbig = new SubnodeIds(0x200);
      subs.push(this.writeNode(NID_ATTACHMENT_TABLE, buildTc(this.layouts.attachments, rows, tbig), tbig));
    }

    const pc = buildPc(props, big);
    for (const v of big.values) subs.push({ nid: v.nid, bidData: this.ndb.writeData(v.data), bidSub: 0 });
    this.ndb.addNode(nid, folder, this.ndb.writeData(pc), this.ndb.writeSubnodes(subs));

    /* Contents table row: the message's properties in the template's columns. */
    const cells = new Map();
    for (const p of props) {
      if (p.type === PT.BINARY && p.value.length > 255) continue; // big binaries stay out of the table
      if (p.type === PT.UNICODE && p.value.length > 255) cells.set(p.id, p.value.slice(0, 255));
      else cells.set(p.id, p.value);
    }
    f.rows.push({ rowId: nid, rowVer: this.rowVer++, cells });
    f.count += 1;
    if (!state.seen) f.unread += 1;
    this.messages += 1;
  }

  /**
   * Write a subnode (a heap given as pages) with its own big values.
   * @returns {{nid, bidData, bidSub}} entry for the parent's subnode tree
   */
  writeNode(nid, pages, big) {
    const own = big.values.map((v) => ({ nid: v.nid, bidData: this.ndb.writeData(v.data), bidSub: 0 }));
    return { nid, bidData: this.ndb.writeData(pages), bidSub: this.ndb.writeSubnodes(own) };
  }

  /** Write a top-level node (heap pages plus big values). */
  writeTop(nid, parent, pages, big) {
    const e = this.writeNode(nid, pages, big);
    this.ndb.addNode(nid, parent, e.bidData, e.bidSub);
  }

  /** Copy a template node (its subnodes recursively). */
  copyTemplate(node) {
    const subtree = (subs) => this.ndb.writeSubnodes([...subs.values()].map((s) => ({
      nid: s.nid, bidData: this.ndb.writeData(s.data), bidSub: subtree(s.subs)
    })));
    this.ndb.addNode(node.nid, node.parent, this.ndb.writeData(node.data), subtree(node.subs));
  }

  /** Properties of a folder (also the cells of its row in the parent's folder list). */
  folderProps(f) {
    return [
      { id: P.DISPLAY_NAME, type: PT.UNICODE, value: f.name },
      { id: P.CONTENT_COUNT, type: PT.I4, value: f.count },
      { id: P.CONTENT_UNREAD, type: PT.I4, value: f.unread },
      { id: P.SUBFOLDERS, type: PT.BOOLEAN, value: f.children.length > 0 },
      { id: P.CONTAINER_CLASS, type: PT.UNICODE, value: 'IPF.Note' }
    ];
  }

  folderRow(f) {
    return { rowId: f.nid, rowVer: this.rowVer++, cells: new Map(this.folderProps(f).map((p) => [p.id, p.value])) };
  }

  /** Write folders, the rebuilt top-level folder list, the template's nodes and the indexes. */
  finish() {
    const { nodes } = this.template;
    const index = (nid) => nid >>> 5;

    /* Folders and their three tables. */
    for (const f of this.folders.values()) {
      const big = new SubnodeIds();
      this.writeTop(f.nid, f.parent, buildPc(this.folderProps(f), big), big);
      const i = index(f.nid);
      const hb = new SubnodeIds();
      const children = f.children.map((c) => this.folderRow(this.folders.get(c)));
      this.writeTop(nidOf(i, T.HIERARCHY), 0, buildTc(this.layouts.hierarchy, children, hb), hb);
      const cb = new SubnodeIds();
      this.writeTop(nidOf(i, T.CONTENTS), 0, buildTc(this.layouts.contents, f.rows, cb), cb);
      f.rows = null;
      const ab = new SubnodeIds();
      this.writeTop(nidOf(i, T.ASSOC), 0, buildTc(this.layouts.assoc, [], ab), ab);
    }

    /* The IPM subtree's folder list: its existing rows (Deleted Items)
     * plus the exported top-level folders. */
    const ipmTableNid = nidOf(index(NID_IPM_SUBTREE), T.HIERARCHY);
    const ipmTable = parseTc(nodes.get(ipmTableNid).data, nodes.get(ipmTableNid).subs);
    const rows = ipmTable.rows.map((cells) => ({ rowId: cells.get(0x67f2), rowVer: cells.get(0x67f3), cells }));
    for (const f of this.folders.values()) if (f.parent === NID_IPM_SUBTREE) rows.push(this.folderRow(f));
    const ib = new SubnodeIds();
    this.writeTop(ipmTableNid, nodes.get(ipmTableNid).parent, buildTc(ipmTable, rows, ib), ib);

    /* The message store: a fresh unique id and the chosen name. */
    const store = nodes.get(NID_MESSAGE_STORE);
    const storeProps = parsePc(store.data, store.subs);
    const oldUid = storeProps.get(P.RECORD_KEY).value;
    const uid = crypto.randomBytes(16);
    const props = [...storeProps].map(([id, p]) => {
      let value = p.value;
      if (id === P.RECORD_KEY) value = uid;
      else if (STORE_UID_PROPS.includes(id) && Buffer.isBuffer(value) && value.length >= 20 && value.subarray(4, 20).equals(oldUid)) {
        value = Buffer.from(value);
        uid.copy(value, 4);
      } else if (id === P.DISPLAY_NAME) value = this.storeName;
      return { id, type: p.type, value };
    });
    const sb = new SubnodeIds();
    this.writeTop(NID_MESSAGE_STORE, store.parent, buildPc(props, sb), sb);

    /* Everything else of the template unchanged. */
    for (const node of nodes.values()) {
      if (node.nid === NID_MESSAGE_STORE || node.nid === ipmTableNid) continue;
      this.copyTemplate(node);
    }

    this.rgnid[T.FOLDER] = Math.max(this.rgnid[T.FOLDER], this.nextFolder - 1);
    for (const t of [T.HIERARCHY, T.CONTENTS, T.ASSOC]) this.rgnid[t] = Math.max(this.rgnid[t], this.nextFolder - 1);
    this.rgnid[T.MESSAGE] = Math.max(this.rgnid[T.MESSAGE], this.nextMessage - 1);
    return this.ndb.finish(this.template.header, this.rgnid);
  }

  /** Give up: close the file (the caller removes it). */
  abort() {
    this.ndb.abort();
  }
}

module.exports = { PstExport, filetime, normalizedSubject, oneOffEntryId, shortName };
