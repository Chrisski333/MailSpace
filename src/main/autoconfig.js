'use strict';
/**
 * Automatic account setup ("Autoconfig / Autodiscover").
 *
 * For an e-mail address whose provider MailSpace does not know (see
 * providers.js guessProvider), the server settings are looked up the way
 * Thunderbird and Outlook do it, in this order:
 *
 *  1. The provider's own configuration file (Mozilla "autoconfig"):
 *       https://autoconfig.<domain>/mail/config-v1.1.xml?emailaddress=<address>
 *       https://<domain>/.well-known/autoconfig/mail/config-v1.1.xml
 *  2. Mozilla's database of providers (ISPDB):
 *       https://autoconfig.thunderbird.net/v1.1/<domain>
 *     Only the domain is sent there, never the address.
 *  3. The domain's mail servers (DNS MX records). Domains hosted by a
 *     known provider (Google Workspace, Microsoft 365, iCloud, Fastmail)
 *     get that provider's preset - with browser sign-in where it has one;
 *     for others the ISPDB is asked for the mail server's domain.
 *  4. Microsoft Autodiscover ("POX", as used by Outlook for Exchange
 *     servers and many hosting providers):
 *       https://autodiscover.<domain>/autodiscover/autodiscover.xml
 *       https://<domain>/autodiscover/autodiscover.xml
 *       and the server named by the DNS record _autodiscover._tcp.<domain>
 *     Its IMAP / POP3 / SMTP entries are used; a server that offers only
 *     Exchange's own protocol becomes an "Exchange Server" account.
 *  5. DNS SRV records (RFC 6186, RFC 8314): _imaps._tcp, _imap._tcp,
 *     _pop3s._tcp, _submissions._tcp, _submission._tcp - and _jmap._tcp
 *     (RFC 8620) for JMAP servers.
 *  6. Probing common names: imap.<domain>, mail.<domain> (IMAP, port 993)
 *     and smtp.<domain>, mail.<domain> (SMTP, ports 465 and 587). Only a
 *     server that answers like an IMAP/SMTP server with a valid TLS
 *     certificate counts.
 *
 * Only encrypted connections are accepted: configuration files are only
 * fetched over https, and servers without SSL/TLS or STARTTLS are left
 * out. The password is never sent anywhere during the search (Autodiscover
 * is asked without signing in; servers that answer only to signed-in
 * clients are skipped).
 *
 * The result is a suggestion for the account dialog, which shows it and
 * lets the user change it before the account is created.
 */
const dns = require('node:dns').promises;
const net = require('node:net');
const tls = require('node:tls');

/** Time limit of one request / one connection attempt. */
const TIMEOUT = 8000;
/** Configuration files larger than this are ignored. */
const MAX_BODY = 512 * 1024;
const ISPDB = 'https://autoconfig.thunderbird.net/v1.1/';

/**
 * Network functions; replaced in tests (setNetwork).
 *  fetch: like the Fetch API; in the main process Electron's net.fetch, which
 *         uses the system's proxy settings.
 */
let io = {
  fetch: (...args) => {
    try {
      const { net: enet } = require('electron');
      if (enet?.fetch) return enet.fetch(...args);
    } catch { /* not in Electron (tests) */ }
    return fetch(...args);
  },
  resolveMx: (d) => dns.resolveMx(d),
  resolveSrv: (d) => dns.resolveSrv(d),
  probe: probeServer
};
function setNetwork(overrides) { io = { ...io, ...overrides }; }

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** Lower-case domain of an address, or '' if it is none. */
function domainOf(email) {
  const m = /^[^\s@]+@([a-z0-9.-]+\.[a-z]{2,})$/i.exec(String(email || '').trim());
  return m ? m[1].toLowerCase().replace(/\.$/, '') : '';
}

/** A host name as DNS allows it (no URLs, no spaces, no ports). */
const validHost = (h) => /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(String(h || ''));

/** GET (or POST) a text over https; null on any problem. */
async function getText(url, opts = {}) {
  try {
    const res = await io.fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT), ...opts });
    // A redirect must not leave https (the answer decides where the password goes).
    if (!res.ok || (res.url && !/^https:/i.test(res.url))) return null;
    const text = await res.text();
    return text.length > MAX_BODY ? null : text;
  } catch {
    return null;
  }
}

/** Text of the first element with this (local) name, or ''. */
function tag(xml, name) {
  const m = new RegExp(`<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>`, 'i').exec(xml);
  return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() : '';
}
/** All elements with this name: [{ attrs, body }]. */
function tags(xml, name) {
  const out = [];
  const re = new RegExp(`<(?:[\\w-]+:)?${name}(\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>`, 'gi');
  let m;
  while ((m = re.exec(xml))) out.push({ attrs: m[1] || '', body: m[2] });
  return out;
}
const attr = (attrs, name) => new RegExp(`${name}\\s*=\\s*"([^"]*)"`, 'i').exec(attrs)?.[1] || '';

/** Fill the placeholders of an autoconfig user name. */
function userName(pattern, email) {
  const [local, domain] = String(email).split('@');
  return String(pattern || '%EMAILADDRESS%')
    .replace(/%EMAILADDRESS%/g, email).replace(/%EMAILLOCALPART%/g, local).replace(/%EMAILDOMAIN%/g, domain);
}

/* ------------------------------------------------------------------ */
/* Mozilla autoconfig (config-v1.1.xml)                                */
/* ------------------------------------------------------------------ */

/**
 * Read a config-v1.1.xml file: the first usable (encrypted) IMAP or POP3
 * server and the first usable SMTP server. IMAP is preferred over POP3.
 * @returns {null | {protocol, incoming, smtp, username, oauth}}
 */
function parseAutoconfig(xml, email) {
  if (!xml || !/<clientConfig/i.test(xml)) return null;
  const server = (s) => {
    const socket = tag(s.body, 'socketType').toUpperCase();
    const host = tag(s.body, 'hostname').toLowerCase();
    const port = Number(tag(s.body, 'port'));
    if (!validHost(host) || !(port > 0 && port < 65536) || !['SSL', 'STARTTLS'].includes(socket)) return null;
    const auths = tags(s.body, 'authentication').map((a) => a.body.trim().toLowerCase());
    return { type: attr(s.attrs, 'type').toLowerCase(), host, port, secure: socket === 'SSL', username: userName(tag(s.body, 'username'), email), oauth: auths.includes('oauth2') };
  };
  const incoming = tags(xml, 'incomingServer').map(server).filter(Boolean);
  const outgoing = tags(xml, 'outgoingServer').map(server).filter((s) => s && s.type === 'smtp');
  const inc = incoming.find((s) => s.type === 'imap') || incoming.find((s) => s.type === 'pop3');
  if (!inc || !outgoing.length) return null;
  const out = outgoing[0];
  return {
    protocol: inc.type,
    incoming: { host: inc.host, port: inc.port, secure: inc.secure },
    smtp: { host: out.host, port: out.port, secure: out.secure },
    username: inc.username,
    oauth: inc.oauth
  };
}

/** The provider's own file and the ISPDB entry of a domain. */
async function fromAutoconfig(domain, email) {
  const own = [
    `https://autoconfig.${domain}/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(email)}`,
    `https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`
  ];
  for (const url of own) {
    const r = parseAutoconfig(await getText(url), email);
    if (r) return { ...r, source: 'autoconfig' };
  }
  return fromIspdb(domain, email);
}

async function fromIspdb(domain, email) {
  const r = parseAutoconfig(await getText(ISPDB + encodeURIComponent(domain)), email);
  return r ? { ...r, source: 'ispdb' } : null;
}

/* ------------------------------------------------------------------ */
/* MX records: domains hosted by a known provider                      */
/* ------------------------------------------------------------------ */

/** Mail servers of known providers -> MailSpace preset (providers.js). */
const HOSTED = [
  [/(^|\.)(google|googlemail)\.com$/, 'gmail'],
  [/\.mail\.protection\.outlook\.com$/, 'exchange'],
  [/(^|\.)outlook\.com$/, 'exchange'],
  [/(^|\.)mail\.icloud\.com$/, 'icloud'],
  [/(^|\.)messagingengine\.com$/, 'fastmail']
];

/** The registrable part of a host name ("mx1.mail.example.co.uk" -> "example.co.uk", roughly). */
function baseDomain(host) {
  const parts = host.toLowerCase().replace(/\.$/, '').split('.');
  // Two-part public suffixes such as co.uk, com.au, co.jp.
  const twoPart = parts.length > 2 && /^(co|com|net|org|ac|gov|or|ne)$/.test(parts[parts.length - 2]) && parts[parts.length - 1].length === 2;
  return parts.slice(twoPart ? -3 : -2).join('.');
}

async function fromMx(domain, email) {
  const mx = await io.resolveMx(domain).catch(() => []);
  if (!mx.length) return null;
  const best = [...mx].sort((a, b) => a.priority - b.priority)[0].exchange.toLowerCase().replace(/\.$/, '');
  for (const [re, provider] of HOSTED) {
    if (re.test(best)) return { provider, source: 'mx', mx: best };
  }
  // The mail server's own domain may be known to the ISPDB (a hoster).
  const base = baseDomain(best);
  if (base && base !== domain) {
    const r = await fromIspdb(base, email);
    if (r) return { ...r, source: 'mx', mx: best };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Microsoft Autodiscover (POX)                                        */
/* ------------------------------------------------------------------ */

const AUTODISCOVER_REQUEST = (email) => `<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006">
  <Request>
    <EMailAddress>${email.replace(/[<>&"']/g, '')}</EMailAddress>
    <AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema>
  </Request>
</Autodiscover>`;

/**
 * Read an Autodiscover answer: IMAP/POP3/SMTP entries, or Exchange only.
 * @returns {null | {protocol, incoming, smtp, username} | {provider:'exchangeServer'} | {redirect:string}}
 */
function parseAutodiscover(xml, email) {
  if (!xml || !/<Autodiscover/i.test(xml)) return null;
  const redirect = tag(xml, 'RedirectAddr');
  if (redirect && /@/.test(redirect)) return { redirect: redirect.trim() };
  const protocols = tags(xml, 'Protocol').map((p) => {
    const type = tag(p.body, 'Type').toUpperCase();
    const host = tag(p.body, 'Server').toLowerCase();
    const port = Number(tag(p.body, 'Port'));
    const ssl = tag(p.body, 'SSL').toLowerCase() !== 'off';
    const enc = tag(p.body, 'Encryption').toLowerCase();
    return { type, host, port, ssl, enc, login: tag(p.body, 'LoginName') };
  });
  const usable = (p) => validHost(p.host) && p.port > 0 && p.port < 65536 && (p.ssl || ['tls', 'ssl'].includes(p.enc));
  // SSL on port 993/995/465 means implicit TLS; on other ports STARTTLS.
  const secure = (p) => (p.enc === 'tls' ? false : p.enc === 'ssl' ? true : [993, 995, 465].includes(p.port));
  const inc = protocols.find((p) => p.type === 'IMAP' && usable(p)) || protocols.find((p) => p.type === 'POP3' && usable(p));
  const out = protocols.find((p) => p.type === 'SMTP' && usable(p));
  if (inc && out) {
    return {
      protocol: inc.type === 'IMAP' ? 'imap' : 'pop3',
      incoming: { host: inc.host, port: inc.port, secure: secure(inc) },
      smtp: { host: out.host, port: out.port, secure: secure(out) },
      username: inc.login || email
    };
  }
  if (protocols.some((p) => p.type === 'EXCH' || p.type === 'EXPR')) return { provider: 'exchangeServer' };
  return null;
}

async function fromAutodiscover(domain, email, depth = 0) {
  const urls = [`https://autodiscover.${domain}/autodiscover/autodiscover.xml`, `https://${domain}/autodiscover/autodiscover.xml`];
  const srv = await io.resolveSrv(`_autodiscover._tcp.${domain}`).catch(() => []);
  for (const s of srv.sort((a, b) => a.priority - b.priority)) {
    const host = s.name.toLowerCase().replace(/\.$/, '');
    if (validHost(host)) urls.push(`https://${host}${s.port && s.port !== 443 ? `:${s.port}` : ''}/autodiscover/autodiscover.xml`);
  }
  for (const url of urls) {
    const r = parseAutodiscover(await getText(url, {
      method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8' }, body: AUTODISCOVER_REQUEST(email)
    }), email);
    if (!r) continue;
    // Another address to ask for (at most twice).
    if (r.redirect) {
      const next = domainOf(r.redirect);
      if (next && depth < 2) return fromAutodiscover(next, r.redirect, depth + 1);
      continue;
    }
    return { ...r, source: 'autodiscover' };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* DNS SRV records (RFC 6186, RFC 8314, RFC 8620)                      */
/* ------------------------------------------------------------------ */

/** The best target of an SRV name ("." means: no such service). */
async function srv(name) {
  const list = await io.resolveSrv(name).catch(() => []);
  const best = list.filter((s) => s.name && s.name !== '.').sort((a, b) => a.priority - b.priority || b.weight - a.weight)[0];
  if (!best) return null;
  const host = best.name.toLowerCase().replace(/\.$/, '');
  return validHost(host) && best.port > 0 ? { host, port: best.port } : null;
}

async function fromSrv(domain, email) {
  const [jmap, imaps, imap, pop3s, subs, sub] = await Promise.all(
    ['_jmap._tcp', '_imaps._tcp', '_imap._tcp', '_pop3s._tcp', '_submissions._tcp', '_submission._tcp'].map((s) => srv(`${s}.${domain}`)));
  // JMAP: the server sends itself; MailSpace finds the session through
  // https://host/.well-known/jmap (backends/jmap.js).
  if (jmap) return { protocol: 'jmap', provider: 'jmap', incoming: { host: jmap.host, port: jmap.port, secure: true }, smtp: { host: '', port: 0, secure: true }, username: email, source: 'srv' };
  const out = subs ? { ...subs, secure: true } : sub ? { ...sub, secure: false } : null;
  // _imap._tcp is plain IMAP; MailSpace then uses STARTTLS on it.
  const inc = imaps ? { ...imaps, secure: true, protocol: 'imap' } : imap ? { ...imap, secure: false, protocol: 'imap' } : pop3s ? { ...pop3s, secure: true, protocol: 'pop3' } : null;
  if (!inc || !out) return null;
  return { protocol: inc.protocol, incoming: { host: inc.host, port: inc.port, secure: inc.secure }, smtp: { host: out.host, port: out.port, secure: out.secure }, username: email, source: 'srv' };
}

/* ------------------------------------------------------------------ */
/* Probing common server names                                         */
/* ------------------------------------------------------------------ */

/**
 * Does a server answer like a mail server? Connects with TLS (port 993 /
 * 465, certificate checked) or plainly (587, STARTTLS later) and reads the
 * greeting: "* OK" for IMAP, "220" for SMTP.
 */
function probeServer(host, port, kind) {
  return new Promise((resolve) => {
    const implicit = port === 993 || port === 465 || port === 995;
    const opts = { host, port, servername: host, timeout: TIMEOUT };
    const sock = implicit ? tls.connect({ ...opts, rejectUnauthorized: true }) : net.connect(opts);
    let buf = '';
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(TIMEOUT, () => done(false));
    sock.on('error', () => done(false));
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      if (!buf.includes('\n')) return;
      done(kind === 'imap' ? /^\* OK/i.test(buf) : /^220[ -]/.test(buf));
    });
  });
}

async function fromGuess(domain, email) {
  const imapHosts = [`imap.${domain}`, `mail.${domain}`];
  const smtpHosts = [`smtp.${domain}`, `mail.${domain}`];
  let inc = null;
  for (const host of imapHosts) {
    if (await io.probe(host, 993, 'imap')) { inc = { host, port: 993, secure: true }; break; }
  }
  if (!inc) return null;
  for (const host of smtpHosts) {
    if (await io.probe(host, 465, 'smtp')) return { protocol: 'imap', incoming: inc, smtp: { host, port: 465, secure: true }, username: email, source: 'guess' };
    if (await io.probe(host, 587, 'smtp')) return { protocol: 'imap', incoming: inc, smtp: { host, port: 587, secure: false }, username: email, source: 'guess' };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* All together                                                        */
/* ------------------------------------------------------------------ */

/**
 * Find the settings for an address.
 * @param {string} email
 * @returns {Promise<null | {
 *   source: 'autoconfig'|'ispdb'|'mx'|'autodiscover'|'srv'|'guess',
 *   provider?: string,           // a preset of providers.js (gmail, exchange, …)
 *   protocol?: 'imap'|'pop3'|'jmap',
 *   incoming?: {host, port, secure}, smtp?: {host, port, secure},
 *   username?: string, oauth?: boolean }>}
 */
async function discover(email) {
  const address = String(email || '').trim();
  const domain = domainOf(address);
  if (!domain) return null;
  // Steps 1-3 at once (each is quick or fails quickly); the first in the
  // order of trust that has an answer wins.
  const [own, mx] = await Promise.all([fromAutoconfig(domain, address), fromMx(domain, address)]);
  // A domain hosted by Google/Microsoft/Apple/Fastmail: their preset (with
  // browser sign-in) is better than generic IMAP settings.
  if (mx?.provider) return mx;
  if (own) return own;
  if (mx) return mx;
  const [ad, sv] = await Promise.all([fromAutodiscover(domain, address), fromSrv(domain, address)]);
  if (ad && !ad.provider) return ad;
  if (sv) return sv;
  if (ad) return ad;
  return fromGuess(domain, address);
}

module.exports = { discover, parseAutoconfig, parseAutodiscover, domainOf, baseDomain, setNetwork, validHost };
