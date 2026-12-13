'use strict';
/**
 * Small facts about a message that the message list shows next to the
 * subject, worked out the same way for every backend:
 *
 *  - priority: "high", "low" or "" (normal). Mail programs write it in
 *    different headers: X-Priority (1 = highest … 5 = lowest, Thunderbird,
 *    Apple Mail), Importance (Outlook, RFC 2156), Priority (RFC 2156:
 *    urgent / non-urgent) and X-MSMail-Priority (old Outlook versions).
 *  - attachments: does the message carry files? Taken from the MIME
 *    structure, without downloading the message: parts marked as
 *    attachment, or named files that are not part of the HTML body
 *    (pictures of a newsletter inside multipart/related are not counted).
 */

/** Headers that carry a priority, lower case. */
const PRIORITY_HEADERS = ['x-priority', 'importance', 'priority', 'x-msmail-priority'];

/**
 * Priority of a message.
 * @param {(name:string) => (string|undefined)} get header value by lower-case name
 * @returns {'high'|'low'|''}
 */
function priorityOf(get) {
  const x = String(get('x-priority') || '').trim();
  const n = parseInt(x, 10);
  if (n === 1 || n === 2) return 'high';
  if (n === 4 || n === 5) return 'low';
  const words = [get('importance'), get('priority'), get('x-msmail-priority')].map((v) => String(v || '').trim().toLowerCase());
  if (words.some((w) => w === 'high' || w === 'urgent')) return 'high';
  if (words.some((w) => w === 'low' || w === 'non-urgent')) return 'low';
  return '';
}

/**
 * Header lines ("Name: value", folded lines allowed) as a lookup function.
 * @param {Buffer|string} block raw header block (e.g. ImapFlow's `headers`)
 */
function headerLookup(block) {
  const map = new Map();
  const text = String(block || '').replace(/\r?\n[ \t]+/g, ' ');
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) {
      const name = line.slice(0, i).trim().toLowerCase();
      if (!map.has(name)) map.set(name, line.slice(i + 1).trim());
    }
  }
  return (name) => map.get(name);
}

/**
 * Does an IMAP BODYSTRUCTURE (as ImapFlow returns it) contain attachments?
 * @param {object} node structure node: {type, disposition, parameters, dispositionParameters, childNodes}
 */
function structureHasAttachments(node, inRelated = false) {
  if (!node) return false;
  const type = String(node.type || '').toLowerCase();
  if (node.childNodes?.length) {
    const related = inRelated || type === 'multipart/related';
    return node.childNodes.some((child) => structureHasAttachments(child, related));
  }
  const disposition = String(node.disposition || '').toLowerCase();
  if (disposition === 'attachment') return true;
  const named = !!(node.dispositionParameters?.filename || node.parameters?.name);
  // Inline parts of the HTML body (images of a newsletter) are no attachments.
  if (inRelated || disposition === 'inline') return false;
  if (type.startsWith('text/')) return named;
  // Another message attached ("forward as attachment") or any file.
  return type === 'message/rfc822' || named || /^(application|audio|video|image)\//.test(type);
}

/**
 * Priority of a message parsed by mailparser. Its simpleParser() does not
 * offer a `priority` property: it folds X-Priority, Importance and
 * X-MSMail-Priority into one normalised header "priority" ("high", "normal"
 * or "low"), so the headers map is read instead.
 * @param {{headers?: Map<string, any>}} parsed result of simpleParser()
 * @returns {'high'|'low'|''}
 */
function parsedPriority(parsed) {
  const headers = parsed?.headers;
  if (!headers || typeof headers.get !== 'function') return '';
  return priorityOf((name) => {
    const v = headers.get(name);
    // Structured header values are objects with a `text` property.
    return v && typeof v === 'object' ? v.text || v.value || '' : v;
  });
}

module.exports = { PRIORITY_HEADERS, priorityOf, parsedPriority, headerLookup, structureHasAttachments };
