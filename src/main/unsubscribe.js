'use strict';
/**
 * Unsubscribing from newsletters and mailing lists with one click.
 *
 * Senders of bulk mail name in the header "List-Unsubscribe" (RFC 2369)
 * how to leave the list: an address to write to (mailto:) and/or a web
 * address. With "List-Unsubscribe-Post: List-Unsubscribe=One-Click"
 * (RFC 8058) the web address may be called with a POST request and no
 * further page: that is the real one-click way (Gmail and Apple Mail use
 * it as well).
 *
 * The order of preference:
 *   1. one-click POST to an https: address (nothing to open, no cookies),
 *   2. a message to the mailto: address (sent from the receiving account),
 *   3. the web page, opened in the browser after asking (some lists want a
 *      confirmation there).
 *
 * The window only learns that a message can be unsubscribed from; the
 * action reads the headers again in the main process, so a manipulated
 * request from the window cannot make MailSpace call any other address.
 */

/** Longest time a one-click request may take. */
const TIMEOUT_MS = 20000;

/**
 * Read the unsubscribe ways of a message from its header lines (as given
 * by mailparser's `headerLines`: [{ key, line }]).
 * @returns {{oneClick: string|null, mailto: string|null, web: string|null}|null}
 *          null when the message names no way to unsubscribe
 */
function parse(headerLines) {
  const value = (name) => {
    const h = (headerLines || []).find((x) => x.key === name);
    // "Name: value", folded lines unfolded.
    return h ? h.line.slice(h.line.indexOf(':') + 1).replace(/\r?\n[ \t]+/g, ' ').trim() : '';
  };
  const list = value('list-unsubscribe');
  if (!list) return null;
  // The addresses stand in angle brackets, separated by commas.
  const urls = [...list.matchAll(/<\s*([^>]+?)\s*>/g)].map((m) => m[1].replace(/\s+/g, ''));
  const https = urls.find((u) => /^https:\/\//i.test(u) && validUrl(u)) || null;
  const web = https || urls.find((u) => /^http:\/\//i.test(u) && validUrl(u)) || null;
  const mailto = urls.find((u) => /^mailto:[^@\s]+@[^@\s]+/i.test(u)) || null;
  const post = /List-Unsubscribe\s*=\s*One-Click/i.test(value('list-unsubscribe-post'));
  const result = { oneClick: post && https ? https : null, mailto, web };
  return result.oneClick || result.mailto || result.web ? result : null;
}

/**
 * A stable name for the newsletter or mailing list a message comes from,
 * used to hide the newsletter note for all of its messages ("Don't show
 * for this newsletter"). It is the List-Id (RFC 2919, the part in angle
 * brackets) when the message has one, otherwise the sender's address.
 * Lower case, at most 300 characters; '' when neither is known.
 * @param {Array<{key:string, line:string}>} headerLines
 * @param {string} [fromAddress]
 */
function listKey(headerLines, fromAddress = '') {
  const h = (headerLines || []).find((x) => x.key === 'list-id');
  if (h) {
    const value = h.line.slice(h.line.indexOf(':') + 1).replace(/\r?\n[ \t]+/g, ' ').trim();
    const id = (value.match(/<\s*([^>]+?)\s*>/)?.[1] || value).trim().toLowerCase();
    if (id) return `list:${id}`.slice(0, 300);
  }
  const from = String(fromAddress || '').trim().toLowerCase();
  return from ? `from:${from}`.slice(0, 300) : '';
}

/** Is it a well-formed web address (no user name or password in it)? */
function validUrl(u) {
  try {
    const url = new URL(u);
    return !url.username && !url.password;
  } catch { return false; }
}

/**
 * Split a mailto: address into recipient, subject and text.
 * @returns {{to: string, subject: string, text: string}}
 */
function parseMailto(u) {
  const [addr, query = ''] = u.slice('mailto:'.length).split('?');
  const params = new URLSearchParams(query);
  const get = (k) => { for (const [key, v] of params) if (key.toLowerCase() === k) return v; return ''; };
  return {
    to: decodeURIComponent(addr),
    subject: get('subject') || 'unsubscribe',
    text: get('body') || 'unsubscribe'
  };
}

/**
 * Send the one-click request (RFC 8058): a POST with the body
 * "List-Unsubscribe=One-Click", without cookies or other credentials.
 * @param {string} url https address from the header
 * @param {Function} [fetchFn] for tests
 */
async function oneClick(url, fetchFn = globalThis.fetch) {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'List-Unsubscribe=One-Click',
    credentials: 'omit',
    redirect: 'follow',
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (!res.ok) {
    throw Object.assign(new Error(`The list answered with HTTP ${res.status}.`), { code: 'UNSUBSCRIBE_FAILED', vars: { detail: `HTTP ${res.status}` } });
  }
  return true;
}

module.exports = { parse, parseMailto, oneClick, listKey };
