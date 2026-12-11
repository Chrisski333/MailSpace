'use strict';
/**
 * Sender verification from the "Authentication-Results" header (RFC 8601).
 *
 * The receiving mail server checks every incoming message and records the
 * results of SPF (was the sending server allowed?), DKIM (is the signature
 * of the sender's domain valid?) and DMARC (do both fit the domain shown in
 * "From"?). MailSpace does not repeat these checks; it only shows what the
 * user's own provider found out.
 *
 * Only the TOPMOST header is used: it is added last, by the user's own
 * provider. Headers further down travelled with the message and could have
 * been written by anyone, including the sender of a phishing mail.
 */

/**
 * Parse one Authentication-Results header value.
 * @param {string} value header value without the "Authentication-Results:" name
 * @returns {{server:string, spf:string, dkim:string, dmarc:string}}
 */
function parseAuthResults(value) {
  const text = String(value || '')
    .replace(/\r?\n[ \t]+/g, ' ')     // unfold continuation lines
    .replace(/\([^()]*\)/g, ' ');     // drop comments "(...)"
  const [server, ...parts] = text.split(';');
  const result = { server: server.trim().split(/\s+/)[0] || '', spf: '', dkim: '', dmarc: '' };
  for (const part of parts) {
    const m = part.trim().match(/^(spf|dkim|dmarc)\s*=\s*([a-z]+)/i);
    if (!m) continue;
    const method = m[1].toLowerCase();
    const verdict = m[2].toLowerCase();
    // A message can carry several DKIM signatures: one valid is enough.
    if (method === 'dkim' && result.dkim === 'pass') continue;
    result[method] = verdict;
  }
  return result;
}

/**
 * Overall verdict for the user interface:
 *  - 'pass': DMARC passed, or (without DMARC) the DKIM signature is valid
 *  - 'fail': DMARC failed, or SPF failed without a valid DKIM signature
 *  - ''    : nothing conclusive (no header, "none", "neutral", ...)
 */
function verdictOf(r) {
  if (!r) return '';
  if (r.dmarc === 'pass') return 'pass';
  if (['fail', 'quarantine', 'reject'].includes(r.dmarc)) return 'fail';
  if (!r.dmarc && r.dkim === 'pass') return 'pass';
  if ((r.spf === 'fail' || r.dkim === 'fail') && r.dkim !== 'pass') return 'fail';
  return '';
}

/**
 * Sender verification of a parsed message (mailparser result).
 * @returns {{verdict:string, server:string, spf:string, dkim:string, dmarc:string}|null}
 */
function senderCheck(parsed) {
  // headerLines keeps the original order; the first entry is the topmost.
  const line = (parsed.headerLines || []).find((h) => h.key === 'authentication-results');
  if (!line) return null;
  const r = parseAuthResults(line.line.replace(/^[^:]*:/, ''));
  return { verdict: verdictOf(r), ...r };
}

module.exports = { parseAuthResults, verdictOf, senderCheck };
