'use strict';
/**
 * Synchronising the address book between MailSpace installations.
 *
 * No extra server or cloud service is needed: the address book travels
 * through a mail account the user chooses (settings.contactsSync.accountId).
 * The account gets a folder "MailSpace" holding one message whose
 * attachment is the address book as JSON (including the "tombstones" of
 * deleted contacts). A synchronisation
 *   1. reads the newest such message (if any) and merges it into the local
 *      address book - per contact, the newer change wins (contacts.mergeRemote);
 *   2. stores the merged address book as a new message in the folder;
 *   3. removes the older messages.
 * Every installation that uses the same account therefore ends up with the
 * same contacts. The data stays in the user's own mailbox.
 *
 * POP3 accounts cannot be used (their folders exist only on one computer).
 */
const MailComposer = require('nodemailer/lib/mail-composer');
const { simpleParser } = require('mailparser');
const contacts = require('./contacts');

const FOLDER = 'MailSpace';
const SUBJECT = 'MailSpace address book';
const FORMAT = 'mailspace-contacts';
const FILE = 'mailspace-contacts.json';

/** The address book as a MIME message with a JSON attachment. */
async function buildMessage(email, list) {
  const json = JSON.stringify({ format: FORMAT, version: 1, updated: new Date().toISOString(), contacts: list });
  return new MailComposer({
    from: email, to: email, subject: SUBJECT, date: new Date(),
    text: 'This message holds the MailSpace address book for synchronising it between installations. Please do not delete it.',
    attachments: [{ filename: FILE, content: Buffer.from(json, 'utf8'), contentType: 'application/json' }]
  }).compile().build();
}

/** Contacts of a sync message, or null when it is none. */
async function readMessage(raw) {
  const parsed = await simpleParser(raw);
  const att = (parsed.attachments || []).find((a) => a.filename === FILE);
  if (!att) return null;
  try {
    const data = JSON.parse(att.content.toString('utf8'));
    return data?.format === FORMAT && Array.isArray(data.contacts) ? data.contacts : null;
  } catch {
    return null;
  }
}

/**
 * Synchronise through an account.
 * @param {string} accountId
 * @param {object} mail the functions of mail.js (ensureFolder, listMessages,
 *        getRaw, append, expunge)
 * @param {string} email the account's address (sender of the message)
 * @returns {Promise<{contacts:number, received:boolean}>}
 */
async function sync(accountId, mail, email) {
  const folder = await mail.ensureFolder(accountId, FOLDER);
  const { messages } = await mail.listMessages(accountId, folder, 0);
  const ours = messages.filter((m) => m.subject === SUBJECT).sort((a, b) => b.date.localeCompare(a.date));
  let received = false;
  for (const m of ours) {
    const list = await readMessage(await mail.getRaw(accountId, folder, m.uid)).catch(() => null);
    if (list) { contacts.mergeRemote(list); received = true; break; }
  }
  const raw = await buildMessage(email, contacts.all());
  await mail.append(accountId, folder, raw);
  for (const m of ours) await mail.expunge(accountId, folder, m.uid).catch(() => {});
  return { contacts: contacts.list().length, received };
}

module.exports = { sync, buildMessage, readMessage, FOLDER, SUBJECT };
