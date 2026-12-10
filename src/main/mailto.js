'use strict';
/**
 * mailto: links (RFC 6068), for MailSpace as the default mail program.
 */

/**
 * Parse a mailto: URL into the fields of the composer.
 * @param {string} url e.g. "mailto:a@example.org?cc=b@example.org&subject=Hi"
 * @returns {{to:string, cc:string, bcc:string, subject:string, body:string}|null}
 */
function parseMailto(url) {
  if (!/^mailto:/i.test(String(url || ''))) return null;
  const rest = String(url).slice(7);
  const q = rest.indexOf('?');
  const dec = (s) => { try { return decodeURIComponent(s.replace(/\+/g, '%2B')); } catch { return s; } };
  const out = { to: dec(q < 0 ? rest : rest.slice(0, q)), cc: '', bcc: '', subject: '', body: '' };
  if (q >= 0) {
    for (const pair of rest.slice(q + 1).split('&')) {
      const [k, v = ''] = pair.split('=');
      const key = dec(k).toLowerCase();
      const value = dec(v);
      if (key === 'to') out.to = [out.to, value].filter(Boolean).join(', ');
      else if (key === 'cc' || key === 'bcc') out[key] = [out[key], value].filter(Boolean).join(', ');
      else if (key === 'subject' || key === 'body') out[key] = value;
    }
  }
  out.body = out.body.replace(/\r\n/g, '\n');
  return out;
}

/** Find a mailto: URL in a command line (Windows and Linux pass it as argument). */
function fromArgv(argv) {
  return (argv || []).find((a) => /^mailto:/i.test(a)) || null;
}

module.exports = { parseMailto, fromArgv };
