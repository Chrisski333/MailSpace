'use strict';
/**
 * Online checks of S/MIME certificates (3.3.1):
 *
 *  - missing intermediate certificates: many signed messages carry only
 *    the signer's certificate. Its "Authority Information Access"
 *    extension names where the issuing certificate can be downloaded
 *    ("CA Issuers"); MailSpace fetches it there, as browsers do.
 *  - revocation: was a certificate of the chain revoked (key stolen,
 *    employee left, ...)? MailSpace asks the authority's OCSP responder
 *    (RFC 6960) and, if there is none or it does not answer, downloads its
 *    certificate revocation list (CRL, RFC 5280). Both answers are signed
 *    by the authority and checked here; anything that cannot be checked
 *    counts as "unknown", never as "good".
 *
 * Like browsers, a revocation check that cannot be done (offline, server
 * down) does not make a signature invalid ("soft fail"); the details show
 * that it could not be checked. Answers are cached in memory until the
 * authority's "next update" time (at most a day).
 *
 * Privacy: an OCSP question tells the authority which certificate is being
 * checked (not by whom it was sent or what the message says). The check
 * can be switched off in the settings.
 */
const crypto = require('node:crypto');
const A = require('./asn1');
const smime = require('./smime');

const TIMEOUT = 6000;
const MAX_CRL = 20 * 1024 * 1024;
const MAX_ISSUER = 256 * 1024;
const DAY = 86400000;

/** Hash names by OID. */
const HASHES = {
  '1.3.14.3.2.26': 'sha1', '2.16.840.1.101.3.4.2.4': 'sha224', '2.16.840.1.101.3.4.2.1': 'sha256',
  '2.16.840.1.101.3.4.2.2': 'sha384', '2.16.840.1.101.3.4.2.3': 'sha512'
};

/** Signature algorithms of certificates, OCSP answers and CRLs: [hash, kind]. */
const SIG_ALGS = {
  '1.2.840.113549.1.1.5': ['sha1', 'pkcs1'], '1.2.840.113549.1.1.14': ['sha224', 'pkcs1'], '1.2.840.113549.1.1.11': ['sha256', 'pkcs1'],
  '1.2.840.113549.1.1.12': ['sha384', 'pkcs1'], '1.2.840.113549.1.1.13': ['sha512', 'pkcs1'],
  '1.2.840.113549.1.1.10': ['', 'pss'],
  '1.2.840.10045.4.1': ['sha1', 'ecdsa'], '1.2.840.10045.4.3.2': ['sha256', 'ecdsa'], '1.2.840.10045.4.3.3': ['sha384', 'ecdsa'],
  '1.2.840.10045.4.3.4': ['sha512', 'ecdsa'], '1.3.101.112': ['', 'eddsa']
};

const OID = {
  ocspBasic: '1.3.6.1.5.5.7.48.1.1',
  ocspSigning: '1.3.6.1.5.5.7.3.9',
  crlDistributionPoints: '2.5.29.31',
  authorityInfoAccess: '1.3.6.1.5.5.7.1.1',
  aiaOcsp: '1.3.6.1.5.5.7.48.1',
  aiaCaIssuers: '1.3.6.1.5.5.7.48.2',
  signedData: '1.2.840.113549.1.7.2'
};

/** Reasons of revocation (RFC 5280 CRLReason) as text for the details. */
const REASONS = ['unspecified', 'keyCompromise', 'cACompromise', 'affiliationChanged', 'superseded',
  'cessationOfOperation', 'certificateHold', '', 'removeFromCRL', 'privilegeWithdrawn', 'aACompromise'];

/* ------------------------------------------------------------------ */
/* Network                                                             */
/* ------------------------------------------------------------------ */

/**
 * Download with a time limit and a size limit. Replaceable for tests.
 * @returns {Promise<Buffer|null>} null when it failed
 */
let fetcher = async (url, { method = 'GET', body = null, type = null, max = MAX_CRL } = {}) => {
  // Only plain web addresses: OCSP and CRLs are usually http (the answers
  // are signed, so http is how authorities publish them).
  if (!/^https?:\/\//i.test(url)) return null;
  try {
    const res = await fetch(url, {
      method, body,
      headers: type ? { 'Content-Type': type } : undefined,
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT)
    });
    if (!res.ok) return null;
    const len = Number(res.headers.get('content-length') || 0);
    if (len > max) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > max ? null : buf;
  } catch {
    return null;
  }
};

/** Replace the download function (tests). Returns the previous one. */
function setFetcher(fn) {
  const old = fetcher;
  fetcher = fn;
  return old;
}

/* ------------------------------------------------------------------ */
/* Certificate details                                                 */
/* ------------------------------------------------------------------ */

/** URIs of a GeneralNames list ([6] uniformResourceIdentifier). */
function urisOf(generalNames) {
  return A.kids(generalNames).filter((n) => A.isCtx(n, 6)).map((n) => Buffer.from(n.value).toString('latin1'));
}

/** OCSP and "CA Issuers" addresses of a certificate (Authority Information Access). */
function accessInfo(parts) {
  const out = { ocsp: [], issuers: [] };
  const ext = parts.extensions.get(OID.authorityInfoAccess);
  if (!ext) return out;
  try {
    for (const ad of A.kids(A.decode(ext))) {
      const [method, location] = A.kids(ad);
      if (!A.isCtx(location, 6)) continue;
      const uri = Buffer.from(location.value).toString('latin1');
      if (A.oidOf(method) === OID.aiaOcsp) out.ocsp.push(uri);
      if (A.oidOf(method) === OID.aiaCaIssuers) out.issuers.push(uri);
    }
  } catch { /* damaged extension */ }
  return out;
}

/** Addresses of the revocation lists of a certificate (CRL distribution points). */
function crlUrls(parts) {
  const ext = parts.extensions.get(OID.crlDistributionPoints);
  if (!ext) return [];
  const out = [];
  try {
    for (const dp of A.kids(A.decode(ext))) {
      const name = A.kids(dp).find((n) => A.isCtx(n, 0));
      const full = A.kids(name).find((n) => A.isCtx(n, 0));
      if (full) out.push(...urisOf(full));
    }
  } catch { /* damaged extension */ }
  return out;
}

/** Check a signature made with `algNode` by the key of `cert`. */
function signatureValid(cert, algNode, data, signature) {
  const algOid = A.algOf(algNode);
  const [hash, kind] = SIG_ALGS[algOid] || [];
  if (!kind) return false;
  const key = cert.publicKey;
  try {
    if (kind === 'eddsa') return crypto.verify(null, data, key, signature);
    if (kind === 'ecdsa') return crypto.verify(hash, data, { key, dsaEncoding: 'der' }, signature);
    if (kind === 'pss') {
      // RSASSA-PSS-params: [0] hash (default SHA-1), [2] salt length (default 20).
      let pssHash = 'sha1';
      let salt = 20;
      for (const p of A.kids(A.kids(algNode)[1])) {
        if (A.isCtx(p, 0)) pssHash = HASHES[A.algOf(A.kids(p)[0])] || 'sha1';
        if (A.isCtx(p, 2)) salt = A.intOf(A.kids(p)[0]);
      }
      return crypto.verify(pssHash, data, { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: salt }, signature);
    }
    return crypto.verify(hash, data, { key, padding: crypto.constants.RSA_PKCS1_PADDING }, signature);
  } catch {
    return false;
  }
}

/** Did `issuer` issue `cert`? (name and signature; never throws) */
function issuedBy(cert, issuer) {
  try { return cert.checkIssued(issuer) && cert.verify(issuer.publicKey); } catch { return false; }
}

/** Certificates in a download: DER, PEM, or a "certs-only" PKCS#7 (.p7c). */
function certsOfDownload(buf) {
  const text = buf.toString('latin1');
  const pems = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  if (pems) return pems.map((p) => smime.x509(p)).filter(Boolean);
  const one = smime.x509(buf);
  if (one) return [one];
  try {
    const ci = A.decode(buf);
    if (A.oidOf(A.kids(ci)[0]) !== OID.signedData) return [];
    const sd = A.kids(A.kids(A.kids(ci)[1])[0]);
    const certs = sd.find((n) => A.isCtx(n, 0));
    return A.kids(certs).map((c) => smime.x509(Buffer.from(A.raw(c)))).filter(Boolean);
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ */
/* Chain                                                               */
/* ------------------------------------------------------------------ */

const issuerCache = new Map(); // url -> X509Certificate[]

/**
 * Build the chain, downloading missing issuer certificates (AIA "CA
 * Issuers") when allowed.
 * @returns {Promise<crypto.X509Certificate[]|null>}
 */
async function completeChain(cert, pool, extraRoots, at, online) {
  let chain = smime.buildChain(cert, pool, extraRoots, at);
  if (chain || !online) return chain;
  const known = [...pool];
  let cur = cert;
  for (let step = 0; step < 4 && !chain; step++) {
    // Follow the certificates already linked from the pool to the top.
    let top = cur;
    for (let i = 0; i < 8; i++) {
      const up = known.find((c) => c.fingerprint256 !== top.fingerprint256 && issuedBy(top, c));
      if (!up) break;
      top = up;
    }
    const urls = accessInfo(smime.certParts(top)).issuers.slice(0, 2);
    let found = null;
    for (const url of urls) {
      let certs = issuerCache.get(url);
      if (!certs) {
        const buf = await fetcher(url, { max: MAX_ISSUER });
        certs = buf ? certsOfDownload(buf) : [];
        issuerCache.set(url, certs);
      }
      found = certs.find((c) => c.ca && issuedBy(top, c));
      if (found) break;
    }
    if (!found) return null;
    known.push(found);
    chain = smime.buildChain(cert, known, extraRoots, at);
    cur = found;
  }
  return chain;
}

/* ------------------------------------------------------------------ */
/* OCSP (RFC 6960)                                                     */
/* ------------------------------------------------------------------ */

/** CertID of a certificate (SHA-1, as all responders understand). */
function certId(parts, issuerParts) {
  const nameHash = crypto.createHash('sha1').update(parts.issuerRaw).digest();
  const keyHash = crypto.createHash('sha1').update(issuerParts.publicKeyBits).digest();
  return { der: A.seq(A.alg('1.3.14.3.2.26', A.nul()), A.octets(nameHash), A.octets(keyHash), parts.serialRaw), nameHash, keyHash };
}

/** The DER of an OCSP request for one certificate. */
function ocspRequest(id) {
  return A.seq(A.seq(A.seq(A.seq(id.der))));
}

/**
 * Read and check an OCSP answer.
 * @returns {{status:'good'|'revoked'|'unknown', revokedAt?:string, reason?:string, until:number}|null}
 *   null when the answer is unusable (wrong signature, other certificate, too old)
 */
function readOcspResponse(buf, parts, issuer, issuerParts, id, now = Date.now()) {
  try {
    const resp = A.kids(A.decode(buf));
    if (A.intOf(resp[0]) !== 0 || !A.isCtx(resp[1], 0)) return null; // not "successful"
    const [type, octet] = A.kids(A.kids(resp[1])[0]);
    if (A.oidOf(type) !== OID.ocspBasic) return null;
    const basic = A.kids(A.decode(A.bytes(octet)));
    const [tbs, sigAlg, sigBits, certsNode] = basic;
    const signature = A.bitString(sigBits);
    const fields = A.kids(tbs);
    let i = A.isCtx(fields[0], 0) ? 1 : 0;
    i++; // responderID (the signature check below decides)
    i++; // producedAt
    const responses = A.kids(fields[i]);

    // Who signed: the issuer itself, or a responder certificate the issuer
    // made for this purpose (extended key usage "OCSP signing").
    const tbsRaw = A.raw(tbs);
    let signer = null;
    if (signatureValid(issuer, sigAlg, tbsRaw, signature)) {
      signer = issuer;
    } else if (certsNode) {
      for (const c of A.kids(A.kids(certsNode)[0])) {
        const x = smime.x509(Buffer.from(A.raw(c)));
        if (!x || !issuedBy(x, issuer)) continue;
        if (!(x.keyUsage || []).includes(OID.ocspSigning)) continue;
        if (Date.parse(x.validTo) < now || Date.parse(x.validFrom) > now + DAY) continue;
        if (signatureValid(x, sigAlg, tbsRaw, signature)) { signer = x; break; }
      }
    }
    if (!signer) return null;

    for (const single of responses) {
      const f = A.kids(single);
      const [, nameHash, keyHash, serial] = A.kids(f[0]);
      if (A.intHex(serial) !== parts.serial || !A.bytes(nameHash).equals(id.nameHash) || !A.bytes(keyHash).equals(id.keyHash)) continue;
      const status = f[1];
      const thisUpdate = A.timeOf(f[2])?.getTime() || 0;
      const nextNode = f.slice(3).find((n) => A.isCtx(n, 0));
      const nextUpdate = nextNode ? A.timeOf(A.kids(nextNode)[0])?.getTime() : null;
      // Not yet valid (clock skew of 5 minutes allowed) or outdated.
      if (thisUpdate > now + 300000) return null;
      if (nextUpdate && nextUpdate < now) return null;
      if (!nextUpdate && thisUpdate < now - 7 * DAY) return null;
      const until = Math.min(nextUpdate || now + 3600000, now + DAY);
      if (A.isCtx(status, 0)) return { status: 'good', until };
      if (A.isCtx(status, 1)) {
        const info = A.kids(status);
        const reasonNode = info.find((n) => A.isCtx(n, 0));
        return {
          status: 'revoked', until,
          revokedAt: A.timeOf(info[0])?.toISOString() || null,
          reason: reasonNode ? REASONS[A.intOf(A.kids(reasonNode)[0])] || '' : ''
        };
      }
      return { status: 'unknown', until };
    }
    return null;
  } catch {
    return null;
  }
}

/** Ask the OCSP responders of a certificate. */
async function ocsp(parts, issuer, issuerParts) {
  const id = certId(parts, issuerParts);
  for (const url of accessInfo(parts).ocsp.slice(0, 2)) {
    const buf = await fetcher(url, { method: 'POST', body: ocspRequest(id), type: 'application/ocsp-request', max: MAX_ISSUER });
    const answer = buf && readOcspResponse(buf, parts, issuer, issuerParts, id);
    if (answer && answer.status !== 'unknown') return { ...answer, source: 'ocsp' };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Revocation lists (RFC 5280)                                         */
/* ------------------------------------------------------------------ */

const crlCache = new Map(); // url -> { issuerFp, revoked: Map(serial -> {at, reason}), until }

/**
 * Read and check a CRL of `issuer`.
 * @returns {{revoked:Map<string,{at:string|null, reason:string}>, until:number}|null}
 */
function readCrl(buf, issuer, issuerParts, now = Date.now()) {
  try {
    let der = buf;
    const text = buf.toString('latin1');
    const pem = /-----BEGIN X509 CRL-----([\s\S]*?)-----END X509 CRL-----/.exec(text);
    if (pem) der = Buffer.from(pem[1].replace(/\s+/g, ''), 'base64');
    const [tbs, sigAlg, sigBits] = A.kids(A.decode(der));
    if (!signatureValid(issuer, sigAlg, A.raw(tbs), A.bitString(sigBits))) return null;
    const f = A.kids(tbs);
    let i = A.is(f[0], A.T.INTEGER) ? 1 : 0; // version
    i++; // signature algorithm
    const issuerName = f[i++];
    if (!Buffer.from(A.raw(issuerName)).equals(issuerParts.subjectRaw)) return null;
    const thisUpdate = A.timeOf(f[i++])?.getTime() || 0;
    let nextUpdate = null;
    if (f[i] && (A.is(f[i], A.T.UTC_TIME) || A.is(f[i], A.T.GENERALIZED_TIME))) nextUpdate = A.timeOf(f[i++])?.getTime() || null;
    if (thisUpdate > now + 300000) return null;
    if (nextUpdate && nextUpdate < now) return null;
    const revoked = new Map();
    if (f[i] && A.is(f[i], A.T.SEQUENCE)) {
      for (const entry of A.kids(f[i])) {
        const e = A.kids(entry);
        let reason = '';
        const exts = e[2];
        for (const ext of A.kids(exts)) {
          const k = A.kids(ext);
          if (A.oidOf(k[0]) === '2.5.29.21') {
            try { reason = REASONS[A.intOf(A.decode(A.bytes(k[k.length - 1])))] || ''; } catch { /* no reason */ }
          }
        }
        revoked.set(A.intHex(e[0]), { at: A.timeOf(e[1])?.toISOString() || null, reason });
      }
    }
    return { revoked, until: Math.min(nextUpdate || now + 3600000, now + DAY) };
  } catch {
    return null;
  }
}

/** Look the certificate up in its revocation lists. */
async function crl(parts, issuer, issuerParts) {
  for (const url of crlUrls(parts).slice(0, 2)) {
    let list = crlCache.get(url);
    if (!list || list.until < Date.now() || list.issuerFp !== issuer.fingerprint256) {
      const buf = await fetcher(url, { max: MAX_CRL });
      const read = buf && readCrl(buf, issuer, issuerParts);
      if (!read) continue;
      list = { ...read, issuerFp: issuer.fingerprint256 };
      crlCache.set(url, list);
    }
    const hit = list.revoked.get(parts.serial);
    if (hit) return { status: 'revoked', revokedAt: hit.at, reason: hit.reason, source: 'crl', until: list.until };
    return { status: 'good', source: 'crl', until: list.until };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Together                                                            */
/* ------------------------------------------------------------------ */

const statusCache = new Map(); // fingerprint -> { result, until }

/** Revocation state of one certificate (cached). */
async function revocationOf(cert, issuer) {
  const key = `${cert.fingerprint256}|${issuer.fingerprint256}`;
  const cached = statusCache.get(key);
  if (cached && cached.until > Date.now()) return cached.result;
  const parts = smime.certParts(cert);
  const issuerParts = smime.certParts(issuer);
  // Intermediate certificates of many authorities name no OCSP responder
  // and no list: there is nothing to ask, which is not a doubt.
  if (!accessInfo(parts).ocsp.length && !crlUrls(parts).length) return { status: 'none', source: '' };
  const result = (await ocsp(parts, issuer, issuerParts)) || (await crl(parts, issuer, issuerParts));
  if (result) {
    statusCache.set(key, { result, until: result.until });
    return result;
  }
  return { status: 'unknown', source: '' };
}

/**
 * Check a signer's certificate: chain (with downloaded intermediates) and
 * revocation of every certificate in it below the root.
 * @param {string} certPem the signer's certificate
 * @param {string[]} poolPems other certificates of the message
 * @param {{extraRoots?:string[], at?:number, online?:boolean, revocation?:boolean}} [opts]
 *   online: download missing intermediates; revocation: ask OCSP / CRL
 * @returns {Promise<{trusted:boolean, reason:string, chain:string[],
 *   revocation:'good'|'revoked'|'unknown'|'off', revokedAt?:string|null, revokedReason?:string, revocationSource?:string}>}
 */
async function check(certPem, poolPems = [], opts = {}) {
  const at = opts.at || Date.now();
  const cert = smime.x509(certPem);
  if (!cert) return { trusted: false, reason: 'untrusted', chain: [], revocation: 'off' };
  const pool = poolPems.map((p) => smime.x509(p)).filter(Boolean);
  const chain = await completeChain(cert, pool, opts.extraRoots || [], at, opts.online !== false);
  const out = { trusted: !!chain, reason: chain ? '' : 'untrusted', chain: (chain || []).map((c) => c.toString()), revocation: 'off' };
  if (!chain || opts.revocation === false || opts.online === false) return out;
  // Every certificate below the root; the root itself cannot be revoked this way.
  const results = [];
  for (let i = 0; i < chain.length - 1; i++) results.push(await revocationOf(chain[i], chain[i + 1]));
  const revoked = results.find((r) => r.status === 'revoked');
  if (revoked) {
    return { ...out, trusted: false, reason: 'revoked', revocation: 'revoked', revokedAt: revoked.revokedAt || null, revokedReason: revoked.reason || '', revocationSource: revoked.source };
  }
  // "good" needs a signed answer for the signer's own certificate and no
  // doubt about the others.
  const all = results.length > 0 && results[0].status === 'good' && results.every((r) => r.status === 'good' || r.status === 'none');
  return { ...out, revocation: all ? 'good' : 'unknown', revocationSource: all ? results[0].source : '' };
}

/** Forget cached answers (tests, settings change). */
function clearCache() {
  issuerCache.clear();
  crlCache.clear();
  statusCache.clear();
}

module.exports = { check, completeChain, revocationOf, readOcspResponse, readCrl, ocspRequest, certId, accessInfo, crlUrls, setFetcher, clearCache };
