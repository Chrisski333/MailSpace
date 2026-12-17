'use strict';
/**
 * S/MIME for MailSpace (point 19): the encryption and signature standard of
 * Outlook, Apple Mail and most companies, with certificates of a
 * certification authority (CA).
 *
 *  - import of the own certificate with its key from a .p12/.pfx file
 *  - sign (detached, "multipart/signed"), encrypt (AES-256), decrypt
 *  - check signatures: the signature itself, the certificate's validity
 *    and its chain up to a known root certificate (Node's built-in list of
 *    trusted roots, the same Mozilla list Firefox uses)
 *  - certificates of others are collected from their signed messages
 *    (that is how S/MIME exchanges keys)
 *
 * Signing, encrypting and decrypting use node-forge (BSD licence; pure
 * JavaScript, works the same on every system). Signatures are checked
 * with a small CMS reader below and Node's own crypto, which also handles
 * the elliptic-curve certificates node-forge cannot read.
 *
 * Limits: the own key must be an RSA key (practically all S/MIME
 * certificates are); messages encrypted with AES-GCM ("AuthEnvelopedData")
 * cannot be read yet; revocation lists (CRL/OCSP) are not asked online.
 */
const crypto = require('node:crypto');
const tls = require('node:tls');

let forgeLib = null;
/** node-forge, loaded when first needed. */
function forge() {
  if (!forgeLib) forgeLib = require('node-forge');
  return forgeLib;
}

/** Error with a code the window translates. */
function fail(message, code) {
  return Object.assign(new Error(message), { code });
}

/** OIDs used below. */
const OID = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  envelopedData: '1.2.840.113549.1.7.3',
  authEnvelopedData: '1.2.840.113549.1.9.16.1.23',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5'
};

/** Hash names by OID (digest algorithms). */
const HASHES = {
  '1.3.14.3.2.26': 'sha1', '2.16.840.1.101.3.4.2.4': 'sha224', '2.16.840.1.101.3.4.2.1': 'sha256',
  '2.16.840.1.101.3.4.2.2': 'sha384', '2.16.840.1.101.3.4.2.3': 'sha512'
};

/** Signature algorithms by OID: [hash or '' (use the digest algorithm), padding]. */
const SIGNATURES = {
  '1.2.840.113549.1.1.1': ['', 'pkcs1'], '1.2.840.113549.1.1.5': ['sha1', 'pkcs1'], '1.2.840.113549.1.1.14': ['sha224', 'pkcs1'],
  '1.2.840.113549.1.1.11': ['sha256', 'pkcs1'], '1.2.840.113549.1.1.12': ['sha384', 'pkcs1'], '1.2.840.113549.1.1.13': ['sha512', 'pkcs1'],
  '1.2.840.113549.1.1.10': ['', 'pss'],
  '1.2.840.10045.2.1': ['', 'ecdsa'], '1.2.840.10045.4.1': ['sha1', 'ecdsa'], '1.2.840.10045.4.3.2': ['sha256', 'ecdsa'],
  '1.2.840.10045.4.3.3': ['sha384', 'ecdsa'], '1.2.840.10045.4.3.4': ['sha512', 'ecdsa'],
  '1.3.101.112': ['', 'eddsa']
};

/* ------------------------------------------------------------------ */
/* Certificates                                                        */
/* ------------------------------------------------------------------ */

/** PEM text of a DER certificate. */
function toPem(der) {
  const b64 = Buffer.from(der).toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

/** Node X509Certificate of PEM text or DER bytes, or null. */
function x509(input) {
  try { return new crypto.X509Certificate(input); } catch { return null; }
}

/** E-mail addresses of a certificate (subject alternative names and the subject). */
function emailsOfCert(cert) {
  const out = new Set();
  for (const m of String(cert.subjectAltName || '').matchAll(/email:([^,\s]+)/gi)) out.add(m[1].toLowerCase());
  for (const m of String(cert.subject || '').matchAll(/(?:^|\n)(?:emailAddress|E)=([^\n]+)/g)) out.add(m[1].trim().toLowerCase());
  return [...out];
}

/** "CN" of a distinguished name in Node's multi-line form. */
function commonName(dn) {
  return /(?:^|\n)CN=([^\n]+)/.exec(String(dn || ''))?.[1] || String(dn || '').split('\n').pop() || '';
}

/**
 * Description of a certificate for storage and display.
 * @param {string|Buffer} input PEM or DER
 */
function certInfo(input) {
  const cert = x509(input);
  if (!cert) throw fail('This is no certificate.', 'SMIME_NO_CERT');
  return {
    fingerprint: cert.fingerprint256.replace(/:/g, '').toLowerCase(),
    emails: emailsOfCert(cert),
    label: commonName(cert.subject),
    subject: cert.subject,
    issuer: commonName(cert.issuer),
    serial: cert.serialNumber,
    created: new Date(cert.validFrom).toISOString(),
    expires: new Date(cert.validTo).toISOString(),
    expired: Date.parse(cert.validTo) < Date.now(),
    algorithm: cert.publicKey.asymmetricKeyType === 'rsa'
      ? `RSA ${cert.publicKey.asymmetricKeyDetails?.modulusLength || ''}`.trim()
      : String(cert.publicKey.asymmetricKeyType || '').toUpperCase(),
    pem: cert.toString()
  };
}

/** Read the certificates of a .pem/.crt/.cer file (PEM or DER). */
function readCerts(buf) {
  const text = Buffer.from(buf).toString('latin1');
  const pems = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  if (pems) return pems.map((p) => certInfo(p));
  return [certInfo(Buffer.from(buf))];
}

/**
 * Import the own certificate and key from a PKCS#12 file (.p12 / .pfx).
 * @returns {{info:object, certPem:string, keyPem:string, chain:string[]}}
 */
function importP12(buf, password) {
  const f = forge();
  let p12;
  try {
    const asn1 = f.asn1.fromDer(Buffer.from(buf).toString('binary'));
    p12 = f.pkcs12.pkcs12FromAsn1(asn1, false, String(password || ''));
  } catch (err) {
    if (/mac|password|decrypt|Invalid/i.test(String(err.message || ''))) throw fail('Wrong password for the certificate file.', 'SMIME_PASSWORD');
    throw fail(`The certificate file cannot be read: ${err.message || err}`, 'SMIME_P12');
  }
  const keyBags = [
    ...(p12.getBags({ bagType: f.pki.oids.pkcs8ShroudedKeyBag })[f.pki.oids.pkcs8ShroudedKeyBag] || []),
    ...(p12.getBags({ bagType: f.pki.oids.keyBag })[f.pki.oids.keyBag] || [])
  ];
  const key = keyBags.find((b) => b.key)?.key;
  if (!key) throw fail('The file contains no RSA key.', 'SMIME_P12_KEY');
  const certs = (p12.getBags({ bagType: f.pki.oids.certBag })[f.pki.oids.certBag] || [])
    .map((b) => (b.cert ? f.pki.certificateToPem(b.cert) : b.asn1 ? toPem(Buffer.from(f.asn1.toDer(b.asn1).getBytes(), 'binary')) : ''))
    .filter(Boolean);
  // The own certificate is the one with the key's public key.
  const keyPem = f.pki.privateKeyInfoToPem(f.pki.wrapRsaPrivateKey(f.pki.privateKeyToAsn1(key)));
  const pub = crypto.createPublicKey(crypto.createPrivateKey(keyPem)).export({ type: 'spki', format: 'der' });
  const own = certs.find((pem) => x509(pem)?.publicKey.export({ type: 'spki', format: 'der' }).equals(pub));
  if (!own) throw fail('The file contains no certificate for its key.', 'SMIME_P12_KEY');
  return { info: certInfo(own), certPem: x509(own).toString(), keyPem, chain: certs.filter((c) => c !== own).map((c) => x509(c)?.toString()).filter(Boolean) };
}

/* ------------------------------------------------------------------ */
/* Signing, encrypting, decrypting                                     */
/* ------------------------------------------------------------------ */

/** forge certificate of PEM text (RSA only) or null. */
function forgeCert(pem) {
  try { return forge().pki.certificateFromPem(pem); } catch { return null; }
}

/** DER bytes of a forge ASN.1 object as Buffer. */
function derOf(asn1) {
  return Buffer.from(forge().asn1.toDer(asn1).getBytes(), 'binary');
}

/**
 * Detached signature (SHA-256) of a MIME part.
 * @param {Buffer} content canonical part (CRLF line ends)
 * @returns {Buffer} DER of the CMS SignedData
 */
function sign(content, keyPem, certPem, chain = []) {
  const f = forge();
  const cert = forgeCert(certPem);
  if (!cert) throw fail('The own certificate cannot be used for signing.', 'SMIME_KEY');
  const key = f.pki.privateKeyFromPem(keyPem);
  const p7 = f.pkcs7.createSignedData();
  p7.content = f.util.createBuffer(Buffer.from(content).toString('binary'));
  p7.addCertificate(cert);
  for (const pem of chain) { const c = forgeCert(pem); if (c) p7.addCertificate(c); }
  p7.addSigner({
    key, certificate: cert, digestAlgorithm: f.pki.oids.sha256,
    authenticatedAttributes: [
      { type: f.pki.oids.contentType, value: f.pki.oids.data },
      { type: f.pki.oids.messageDigest },
      { type: f.pki.oids.signingTime, value: new Date() }
    ]
  });
  p7.sign({ detached: true });
  return derOf(p7.toAsn1());
}

/**
 * Encrypt a MIME entity for certificates (AES-256-CBC, RSA key transport:
 * what Outlook, Apple Mail and Thunderbird read).
 * @returns {Buffer} DER of the CMS EnvelopedData
 */
function encrypt(content, certPems) {
  const f = forge();
  const p7 = f.pkcs7.createEnvelopedData();
  for (const pem of certPems) {
    const c = forgeCert(pem);
    if (!c) throw fail('A recipient certificate uses a key type that cannot be used for encryption (only RSA).', 'SMIME_RECIPIENT');
    p7.addRecipient(c);
  }
  p7.content = f.util.createBuffer(Buffer.from(content).toString('binary'));
  p7.encrypt(undefined, f.pki.oids['aes256-CBC']);
  return derOf(p7.toAsn1());
}

/**
 * Decrypt CMS EnvelopedData with one of the own keys.
 * @param {Buffer} der
 * @param {Array<{keyPem:string, certPem:string}>} own
 * @returns {Buffer} the decrypted MIME entity
 */
function decrypt(der, own) {
  const f = forge();
  let asn1;
  try { asn1 = f.asn1.fromDer(Buffer.from(der).toString('binary'), false); } catch { throw fail('Damaged S/MIME message.', 'SMIME_DECRYPT'); }
  const type = contentTypeOf(asn1);
  if (type === OID.authEnvelopedData) throw fail('This message uses AES-GCM encryption, which MailSpace cannot read yet.', 'SMIME_UNSUPPORTED');
  if (type !== OID.envelopedData) throw fail('This is no encrypted S/MIME message.', 'SMIME_DECRYPT');
  let p7;
  try { p7 = f.pkcs7.messageFromAsn1(asn1); } catch (err) { throw fail(`S/MIME: ${err.message || err}`, 'SMIME_UNSUPPORTED'); }
  if (!own.length) throw fail('No own S/MIME certificate.', 'SMIME_NO_KEY');
  for (const k of own) {
    const cert = forgeCert(k.certPem);
    const recipient = cert && p7.findRecipient(cert);
    if (!recipient) continue;
    try {
      p7.decrypt(recipient, f.pki.privateKeyFromPem(k.keyPem));
    } catch (err) {
      throw fail(`S/MIME: ${err.message || err}`, 'SMIME_DECRYPT');
    }
    if (!p7.content) throw fail('The message could not be decrypted.', 'SMIME_DECRYPT');
    return Buffer.from(p7.content.getBytes(), 'binary');
  }
  throw fail('The message is not encrypted for any own certificate.', 'SMIME_NO_KEY');
}

/* ------------------------------------------------------------------ */
/* Checking signatures                                                 */
/* ------------------------------------------------------------------ */

/** contentType OID of a ContentInfo. */
function contentTypeOf(asn1) {
  try { return forge().asn1.derToOid(asn1.value[0].value); } catch { return ''; }
}

/** Bytes of an OCTET STRING (also the constructed BER form in pieces). */
function octets(node) {
  if (!node) return Buffer.alloc(0);
  if (typeof node.value === 'string') return Buffer.from(node.value, 'binary');
  return Buffer.concat((node.value || []).map(octets));
}

/** Time of an UTCTime / GeneralizedTime node. */
function timeOf(node) {
  const f = forge();
  try {
    return node.type === f.asn1.Type.UTCTIME ? f.asn1.utcTimeToDate(node.value) : f.asn1.generalizedTimeToDate(node.value);
  } catch { return null; }
}

/** Root certificates the system trusts (Mozilla's list in Node), parsed once. */
let roots = null;
function rootCerts() {
  if (!roots) roots = tls.rootCertificates.map((pem) => x509(pem)).filter(Boolean);
  return roots;
}

/**
 * Does the chain of `cert` lead to a trusted root?
 * @param {crypto.X509Certificate} cert
 * @param {crypto.X509Certificate[]} pool intermediate certificates (from the message)
 * @param {Array<crypto.X509Certificate|string>} [extraRoots] additional trusted
 *        roots (tests, or an own company authority), parsed or as PEM text
 * @returns {boolean}
 */
function chainTrusted(cert, pool, extraRoots = []) {
  const extra = extraRoots.map((r) => (typeof r === 'string' || Buffer.isBuffer(r) ? x509(r) : r)).filter(Boolean);
  const anchors = [...extra, ...rootCerts()];
  let cur = cert;
  for (let depth = 0; depth < 8; depth++) {
    if (anchors.some((r) => cur.checkIssued(r) && safeVerify(cur, r))) return true;
    // A root certificate sent along in the message is not trusted by itself.
    const next = pool.find((c) => c !== cur && c.fingerprint256 !== cur.fingerprint256 && cur.checkIssued(c) && safeVerify(cur, c));
    if (!next || !next.ca) return false;
    if (Date.parse(next.validTo) < Date.now()) return false;
    cur = next;
  }
  return false;
}

/** cert.verify(issuer.publicKey) without throwing. */
function safeVerify(cert, issuer) {
  try { return cert.verify(issuer.publicKey); } catch { return false; }
}

/**
 * Check an S/MIME signature.
 * @param {Buffer} der CMS SignedData (detached: content separately)
 * @param {Buffer|null} content the signed part (detached signatures)
 * @param {{extraRoots?:Array<crypto.X509Certificate|string>}} [opts]
 * @returns {{status:'good'|'bad'|'error', reason?:string, content:Buffer|null,
 *            signer:object|null, certPem:string, trusted:boolean, signedAt:string|null}}
 *   `content`: the signed data (from the signature for opaque signatures).
 */
function verify(der, content, opts = {}) {
  const f = forge();
  const out = { status: 'error', reason: '', content: content || null, signer: null, certPem: '', trusted: false, signedAt: null };
  let asn1;
  try { asn1 = f.asn1.fromDer(Buffer.from(der).toString('binary'), false); } catch { out.reason = 'damaged'; return out; }
  if (contentTypeOf(asn1) !== OID.signedData) { out.reason = 'notSigned'; return out; }
  // ContentInfo -> [0] -> SignedData
  const sd = asn1.value[1]?.value?.[0];
  const fields = sd?.value || [];
  const encap = fields[2];
  // Opaque signature: the content is inside ("application/pkcs7-mime; smime-type=signed-data").
  const inner = encap?.value?.[1]?.value?.[0];
  if (!content && inner) out.content = octets(inner);
  if (!out.content) { out.reason = 'noContent'; return out; }
  const certs = [];
  let signerInfos = null;
  for (const node of fields.slice(3)) {
    if (node.tagClass === f.asn1.Class.CONTEXT_SPECIFIC && node.type === 0) {
      for (const c of node.value || []) { const x = x509(derOf(c)); if (x) certs.push(x); }
    } else if (node.tagClass === f.asn1.Class.UNIVERSAL && node.type === f.asn1.Type.SET) {
      signerInfos = node.value;
    }
  }
  const si = signerInfos?.[0];
  if (!si) { out.reason = 'noSigner'; return out; }
  const parts = si.value;
  // version, sid, digestAlgorithm, [0] signedAttrs?, signatureAlgorithm, signature, [1]?
  let i = 1;
  const sid = parts[i++];
  const digestOid = f.asn1.derToOid(parts[i++].value[0].value);
  let attrs = null;
  if (parts[i].tagClass === f.asn1.Class.CONTEXT_SPECIFIC && parts[i].type === 0) attrs = parts[i++];
  const sigOid = f.asn1.derToOid(parts[i++].value[0].value);
  const signature = octets(parts[i]);
  const hash = HASHES[digestOid];
  const [sigHash, padding] = SIGNATURES[sigOid] || [];
  if (!hash || !padding) { out.reason = 'algorithm'; return out; }

  // What is signed: the attributes (with the content's hash inside) or the content.
  let signed = out.content;
  if (attrs) {
    let digest = null;
    for (const a of attrs.value) {
      const oid = f.asn1.derToOid(a.value[0].value);
      const value = a.value[1]?.value?.[0];
      if (oid === OID.messageDigest) digest = octets(value);
      if (oid === OID.signingTime) out.signedAt = timeOf(value)?.toISOString() || null;
    }
    const actual = crypto.createHash(hash).update(out.content).digest();
    if (!digest || !digest.equals(actual)) { out.status = 'bad'; out.reason = 'changed'; return finishSigner(out, certs, sid, opts); }
    // The attributes are signed as a SET (tag 0x31), not as [0].
    signed = derOf(f.asn1.create(f.asn1.Class.UNIVERSAL, f.asn1.Type.SET, true, attrs.value));
  }
  // The signer's certificate: the serial number in the signature selects it;
  // every certificate of the message is tried when the signer is named by
  // its key identifier.
  const serial = sid.tagClass === f.asn1.Class.UNIVERSAL ? Buffer.from(sid.value[1].value, 'binary').toString('hex').replace(/^(00)+/, '').toUpperCase() : '';
  const candidates = certs.filter((c) => !serial || c.serialNumber.replace(/^0+/, '').toUpperCase() === serial.replace(/^0+/, ''));
  for (const cert of candidates.length ? candidates : certs) {
    const ok = verifyWith(cert, sigHash || hash, padding, signed, signature);
    if (ok) {
      out.status = 'good';
      out.signer = certInfo(cert.raw);
      out.certPem = cert.toString();
      const at = out.signedAt ? Date.parse(out.signedAt) : Date.now();
      const inTime = at >= Date.parse(cert.validFrom) && at <= Date.parse(cert.validTo) + 86400000;
      out.trusted = inTime && chainTrusted(cert, certs, opts.extraRoots || []);
      if (!inTime) out.reason = 'expired';
      else if (!out.trusted) out.reason = 'untrusted';
      return out;
    }
  }
  out.status = candidates.length || certs.length ? 'bad' : 'error';
  out.reason = candidates.length || certs.length ? 'changed' : 'noCert';
  return finishSigner(out, certs, sid, opts);
}

/** Fill in the presumed signer of a failed signature (for the message). */
function finishSigner(out, certs) {
  const c = certs.find((x) => !x.ca) || certs[0];
  if (c && !out.signer) { out.signer = certInfo(c.raw); out.certPem = c.toString(); }
  return out;
}

/** Check a raw signature with a certificate's public key. */
function verifyWith(cert, hash, padding, data, signature) {
  try {
    const key = cert.publicKey;
    if (padding === 'eddsa') return crypto.verify(null, data, key, signature);
    if (padding === 'pss') return crypto.verify(hash, data, { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_AUTO }, signature);
    if (padding === 'ecdsa') return crypto.verify(hash, data, { key, dsaEncoding: 'der' }, signature);
    return crypto.verify(hash, data, { key, padding: crypto.constants.RSA_PKCS1_PADDING }, signature);
  } catch { return false; }
}

module.exports = {
  certInfo, readCerts, importP12, sign, encrypt, decrypt, verify, chainTrusted, emailsOfCert, x509, toPem, OID
};
