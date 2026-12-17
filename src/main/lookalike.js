'use strict';
/**
 * Phishing hint for first contacts (point 20 of the suggestion list).
 *
 * A typical attack: mail from "rechnung@paypa1.com" or "chef@firma-gmbh.de"
 * when the real ones are paypal.com and firma.de - a domain that looks
 * almost like one the user knows. MailSpace warns when
 *
 *   1. the sender is not in the address book (a first contact; addresses
 *      the user wrote to are collected there automatically), and
 *   2. the sender's domain is not one of the known domains (domains of the
 *      address book and of the user's own accounts), but
 *   3. looks very much like one of them:
 *        - "homoglyph": the same after replacing look-alike characters
 *          (Cyrillic "а" for "a", "0" for "o", "rn" for "m", "1" for "l", …),
 *          also for internationalised domains (punycode "xn--…");
 *        - "typo": the name differs by one character (by two for long
 *          names), e.g. a swapped, doubled, missing or added letter;
 *        - "tld": the same name with another ending (firma.de / firma.com);
 *        - "contains": the known domain is hidden in a longer one
 *          (paypal.com.konto-check.net, firma-de.secure-mail.com).
 *
 * Big free mail providers (gmail.com, gmx.de, …) are only compared by
 * look-alike characters and typos: their other endings (gmx.net, gmx.at)
 * are genuine and used by different people anyway.
 *
 * Everything is computed locally; nothing is looked up on the internet.
 */
const { domainToUnicode } = require('node:url');

/**
 * Look-alike characters, mapped to the Latin letter they imitate. Covers
 * the Cyrillic and Greek letters that are commonly used in attacks and a
 * few Latin ones that are hard to tell apart. (Full-width forms need no
 * entry: NFKD normalisation turns them into ASCII.)
 */
const CONFUSABLES = {
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ԛ: 'q', ԝ: 'w', һ: 'h', ӏ: 'l', ɡ: 'g', ո: 'n', ս: 'u',
  α: 'a', ο: 'o', ν: 'v', ι: 'i', κ: 'k', ρ: 'p', τ: 't', υ: 'u', χ: 'x', ε: 'e', β: 'b', μ: 'u', η: 'n',
  ı: 'i', ł: 'l', ǀ: 'l', ℓ: 'l', ꞁ: 'l', ⅼ: 'l'
};

/**
 * "Skeleton" of a name: what it looks like at a glance. Marks are removed
 * (é → e), look-alike letters replaced, and character groups that read
 * alike unified (rn → m, vv → w, cl → d, 0 → o, 1/i/I → l, 5 → s).
 */
function skeleton(name) {
  let s = String(name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  s = [...s].map((c) => CONFUSABLES[c] || c).join('');
  return s.replace(/rn/g, 'm').replace(/vv/g, 'w').replace(/cl/g, 'd').replace(/0/g, 'o').replace(/[1i|]/g, 'l').replace(/5/g, 's').replace(/[-_.]/g, '');
}

/** Damerau-Levenshtein distance (a swap of two neighbours counts as one). */
function distance(a, b, max = 3) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/** Second-level endings under which names are registered ("co.uk", "com.au"). */
const SECOND_LEVEL = /^(co|com|net|org|gov|edu|ac|or|ne|go|gv|ltd|plc|nhs|sch)$/;

/**
 * Split a domain into its registrable name and ending:
 * "mail.firma.co.uk" -> { name: "firma", tld: "co.uk", base: "firma.co.uk" }.
 * A rough rule (no public suffix list): a short second-level label in
 * front of a two-letter country code belongs to the ending.
 */
function splitDomain(domain) {
  const labels = String(domain || '').toLowerCase().replace(/\.$/, '').split('.').filter(Boolean);
  if (labels.length < 2) return null;
  let n = 1;
  if (labels.length >= 3 && labels[labels.length - 1].length === 2 && SECOND_LEVEL.test(labels[labels.length - 2])) n = 2;
  const tld = labels.slice(-n).join('.');
  const name = labels[labels.length - n - 1];
  return { name, tld, base: `${name}.${tld}`, labels };
}

/** Large free mail providers: other endings of these are not suspicious. */
const FREEMAIL = new Set(['gmail', 'googlemail', 'gmx', 'web', 'outlook', 'hotmail', 'live', 'msn', 'yahoo', 'ymail', 'icloud', 'me', 'mac',
  'aol', 'proton', 'protonmail', 'pm', 'posteo', 'mailbox', 't-online', 'freenet', 'arcor', 'yandex', 'mail', 'zoho', 'fastmail',
  'tutanota', 'tuta', 'tutamail', 'gmx-topmail', 'online', 'orange', 'free', 'libero', 'virgilio', 'seznam', 'centrum', 'wp', 'o2', 'interia',
  'onet', 'laposte', 'sfr', 'telenet', 'ziggo', 'kpnmail', 'bluewin', 'hispeed', 'a1', 'chello']);

/**
 * Domain in Unicode (punycode "xn--…" decoded), lower case, or ''.
 */
function unicodeDomain(domain) {
  const d = String(domain || '').trim().toLowerCase().replace(/\.$/, '');
  if (!d) return '';
  try { return domainToUnicode(d) || d; } catch { return d; }
}

/**
 * Compare a sender's domain with the known ones.
 * @param {string} domain the sender's domain
 * @param {Iterable<string>} known domains of contacts and own accounts
 * @returns {{domain: string, similar: string, reason: 'homoglyph'|'typo'|'tld'|'contains'}|null}
 */
function lookalike(domain, known) {
  const d = unicodeDomain(domain);
  const sender = splitDomain(d);
  if (!sender) return null;
  const knownBases = new Map();
  for (const k of known) {
    const p = splitDomain(unicodeDomain(k));
    if (p) knownBases.set(p.base, p);
  }
  // Mail from a known organisation (also from a subdomain) is not a first contact of this kind.
  if (knownBases.has(sender.base)) return null;
  const senderSkeleton = skeleton(sender.name);
  let best = null;
  const rank = { homoglyph: 0, contains: 1, typo: 2, tld: 3 };
  const consider = (reason, similar) => { if (!best || rank[reason] < rank[best.reason]) best = { domain: d, similar, reason }; };
  for (const k of knownBases.values()) {
    if (k.name.length < 3) continue; // "t.co", "o2.de": too short to compare
    const free = FREEMAIL.has(k.name);
    // 1. Same look, different characters (also different ending: "paypaI.com" for "paypal.com").
    if (sender.name !== k.name && senderSkeleton === skeleton(k.name) && senderSkeleton.length >= 3) { consider('homoglyph', k.base); continue; }
    // 2. The known domain hidden in a longer one.
    if (!free && k.name.length >= 4) {
      const flat = sender.labels.join('.');
      const hidden = flat.includes(`${k.base}.`) || flat.includes(`${k.base}-`) ||
        sender.labels.slice(0, -1).some((l) => l !== k.name && (l.startsWith(`${k.name}-`) || l.endsWith(`-${k.name}`) || l === `${k.name}${k.tld.replace(/\./g, '')}`));
      if (hidden) { consider('contains', k.base); continue; }
    }
    // 3. One or two typing errors in the name.
    if (sender.name !== k.name && k.name.length >= 5) {
      const allowed = k.name.length >= 10 ? 2 : 1;
      if (distance(sender.name, k.name, allowed) <= allowed) { consider('typo', k.base); continue; }
    }
    // 4. Same name, other ending.
    if (!free && sender.name === k.name && sender.tld !== k.tld && k.name.length >= 4) consider('tld', k.base);
  }
  return best;
}

/**
 * The hint for a received message, or null.
 * @param {{address?: string}} from the sender
 * @param {object} deps { isContact(address) -> bool, knownDomains() -> Iterable<string> }
 */
function firstContactHint(from, deps) {
  const address = String(from?.address || '').trim().toLowerCase();
  const at = address.lastIndexOf('@');
  if (at < 1) return null;
  if (deps.isContact(address)) return null;
  return lookalike(address.slice(at + 1), deps.knownDomains());
}

module.exports = { lookalike, firstContactHint, skeleton, distance, splitDomain, unicodeDomain };
