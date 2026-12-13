'use strict';
/**
 * Read receipts (Message Disposition Notifications, RFC 8098).
 *
 * A sender asks for a receipt with the header "Disposition-Notification-To".
 * MailSpace never answers on its own unless the user chose "always" in the
 * settings; by default the reading pane asks (see app.js). The answer is a
 * multipart/report message with three parts:
 *   1. a short human-readable text,
 *   2. message/disposition-notification (machine-readable),
 *   3. the header of the original message (text/rfc822-headers).
 * It carries "Auto-Submitted: auto-replied", so that no automatic answer
 * (vacation notice etc.) comes back. Like Thunderbird, the user's own
 * address is the envelope sender: many providers refuse an empty one from
 * signed-in users.
 */
const crypto = require('node:crypto');

/** Header lines may not contain line breaks (header injection). */
const clean = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim();

/** RFC 2047 encoding for a header value that is not plain ASCII. */
function encodeWord(text) {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  return `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

/** First address of a Disposition-Notification-To header value, or ''. */
function receiptAddress(value) {
  const text = clean(Array.isArray(value) ? value[0] : value?.text ?? value);
  const m = /<([^<>\s]+@[^<>\s]+)>/.exec(text) || /([^\s<>,;"]+@[^\s<>,;"]+)/.exec(text);
  return m ? m[1] : '';
}

/**
 * Build the receipt.
 * @param {{from:{name?:string, address:string}, to:string, original:{subject?:string,
 *         messageId?:string, date?:string, headerText?:string}, text:string, subjectPrefix:string,
 *         product?:string}} opts text: the human-readable part (already translated)
 * @returns {{raw: Buffer, envelope: {from: string, to: string[]}}}
 */
function buildReceipt({ from, to, original, text, subjectPrefix, product = 'MailSpace' }) {
  const boundary = `----=_MailSpace_MDN_${crypto.randomUUID()}`;
  const date = new Date().toUTCString().replace('GMT', '+0000');
  const fromAddr = clean(from.address);
  const fromHeader = from.name ? `${encodeWord(clean(from.name))} <${fromAddr}>` : fromAddr;
  const subject = encodeWord(`${clean(subjectPrefix)} ${clean(original.subject)}`.trim());
  const domain = fromAddr.split('@')[1] || 'mailspace.invalid';
  const crlf = (s) => s.replace(/\r?\n/g, '\r\n');
  const head = [
    `From: ${fromHeader}`,
    `To: <${clean(to)}>`,
    `Subject: ${subject}`,
    `Date: ${date}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    original.messageId ? `In-Reply-To: ${clean(original.messageId)}` : null,
    original.messageId ? `References: ${clean(original.messageId)}` : null,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-replied',
    `Content-Type: multipart/report; report-type=disposition-notification; boundary="${boundary}"`
  ].filter(Boolean).join('\r\n');
  const report = [
    `Reporting-UA: ${clean(product)}`,
    `Final-Recipient: rfc822; ${fromAddr}`,
    original.messageId ? `Original-Message-ID: ${clean(original.messageId)}` : null,
    'Disposition: manual-action/MDN-sent-manually; displayed'
  ].filter(Boolean).join('\r\n');
  const body = [
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(crlf(text), 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n'),
    `--${boundary}`,
    'Content-Type: message/disposition-notification',
    '',
    report,
    `--${boundary}`,
    'Content-Type: text/rfc822-headers',
    '',
    crlf(String(original.headerText || '').trim()),
    `--${boundary}--`,
    ''
  ].join('\r\n');
  return { raw: Buffer.from(`${head}\r\n\r\n${body}`, 'utf8'), envelope: { from: fromAddr, to: [clean(to)] } };
}

/** The header block of a raw message (everything before the first empty line). */
function headerBlock(raw) {
  const text = Buffer.from(raw).toString('utf8');
  const end = text.search(/\r?\n\r?\n/);
  return end < 0 ? text : text.slice(0, end);
}

module.exports = { buildReceipt, receiptAddress, headerBlock };
