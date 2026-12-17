'use strict';
/**
 * S/MIME for MailSpace (point 19): the encryption and signature standard of
 * Outlook, Apple Mail and most companies, with certificates of a
 * certification authority (CA).
 *
 *  - import of the own certificate with its key from a .p12/.pfx file
 *  - sign (detached, "multipart/signed"), encrypt (AES-256), decrypt
 *  - check signatures: the signature itself, the certificate's validity
 *    and its chain up to a trusted root certificate (Mozilla's list built
 *    into Node plus the roots of the operating system, so company
 *    authorities count too); certcheck.js adds missing intermediate
 *    certificates and asks whether certificates were revoked (OCSP / CRL)
 *  - certificates of others are collected from their signed messages
 *    (that is how S/MIME exchanges keys)
 *
 * RSA and elliptic-curve keys (ECDSA P-256/P-384/P-521, Ed25519 for
 * signatures; ECDH key agreement of RFC 5753 for encryption) are
 * supported, for the own certificate and for others'. Messages encrypted
 * with AES-GCM (AuthEnvelopedData, RFC 5083/5084) or AES-CBC/3DES
 * (EnvelopedData) can be read; MailSpace itself encrypts with AES-256-CBC,
 * which every program reads.
 *
 * The CMS structures are written and read with the small ASN.1 module
 * asn1.js and Node's crypto; node-forge (BSD licence) reads and writes
 * .p12 files and decrypts RSA PKCS#1 v1.5 key transport.
 */
const crypto = require('node:crypto');
const tls = require('node:tls');
const A = require('./asn1');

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
  // node-forge reads RSA keys itself; other keys (elliptic curves) come
  // back as their decrypted PKCS#8 structure.
  const bag = keyBags.find((b) => b.key || b.asn1);
  if (!bag) throw fail('The file contains no key.', 'SMIME_P12_KEY');
  const certs = (p12.getBags({ bagType: f.pki.oids.certBag })[f.pki.oids.certBag] || [])
    .map((b) => (b.cert ? f.pki.certificateToPem(b.cert) : b.asn1 ? toPem(Buffer.from(f.asn1.toDer(b.asn1).getBytes(), 'binary')) : ''))
    .filter(Boolean);
  // The own certificate is the one with the key's public key.
  const keyPem = bag.key
    ? f.pki.privateKeyInfoToPem(f.pki.wrapRsaPrivateKey(f.pki.privateKeyToAsn1(bag.key)))
    : crypto.createPrivateKey({ key: derOf(bag.asn1), format: 'der', type: 'pkcs8' }).export({ type: 'pkcs8', format: 'pem' });
  const pub = crypto.createPublicKey(crypto.createPrivateKey(keyPem)).export({ type: 'spki', format: 'der' });
  const own = certs.find((pem) => x509(pem)?.publicKey.export({ type: 'spki', format: 'der' }).equals(pub));
  if (!own) throw fail('The file contains no certificate for its key.', 'SMIME_P12_KEY');
  return { info: certInfo(own), certPem: x509(own).toString(), keyPem, chain: certs.filter((c) => c !== own).map((c) => x509(c)?.toString()).filter(Boolean) };
}

/** DER bytes of a forge ASN.1 object as Buffer. */
function derOf(asn1) {
  return Buffer.from(forge().asn1.toDer(asn1).getBytes(), 'binary');
}

/* ------------------------------------------------------------------ */
/* Certificates in detail (for CMS)                                    */
/* ------------------------------------------------------------------ */

/**
 * The parts of a certificate CMS needs, read from its DER bytes. Works for
 * every key type (node-forge only reads RSA certificates).
 * @param {string|Buffer|crypto.X509Certificate} input
 * @returns {{der:Buffer, x509:crypto.X509Certificate, issuerRaw:Buffer, subjectRaw:Buffer,
 *   serialRaw:Buffer, serial:string, spkiAlgRaw:Buffer, publicKeyBits:Buffer, ski:Buffer|null,
 *   extensions:Map<string, Buffer>}}
 */
function certParts(input) {
  const x = input instanceof crypto.X509Certificate ? input : x509(input);
  if (!x) throw fail('This is no certificate.', 'SMIME_NO_CERT');
  const der = Buffer.from(x.raw);
  const tbs = A.kids(A.kids(A.decode(der))[0]);
  let i = A.isCtx(tbs[0], 0) ? 1 : 0; // [0] version
  const serialNode = tbs[i++];
  i++; // signature algorithm
  const issuer = tbs[i++];
  i++; // validity
  const subject = tbs[i++];
  const spki = tbs[i++];
  const extensions = new Map();
  for (const node of tbs.slice(i)) {
    if (!A.isCtx(node, 3)) continue;
    for (const ext of A.kids(A.kids(node)[0])) {
      const k = A.kids(ext);
      extensions.set(A.oidOf(k[0]), A.bytes(k[k.length - 1]));
    }
  }
  const publicKeyBits = A.bitString(A.kids(spki)[1]);
  // Subject key identifier: from the extension, else the usual SHA-1 of the key.
  let ski = null;
  if (extensions.has('2.5.29.14')) {
    try { ski = A.bytes(A.decode(extensions.get('2.5.29.14'))); } catch { ski = null; }
  }
  return {
    der, x509: x,
    issuerRaw: Buffer.from(A.raw(issuer)), subjectRaw: Buffer.from(A.raw(subject)),
    serialRaw: Buffer.from(A.raw(serialNode)), serial: A.intHex(serialNode),
    spkiAlgRaw: Buffer.from(A.raw(A.kids(spki)[0])), publicKeyBits,
    ski: ski || crypto.createHash('sha1').update(publicKeyBits).digest(),
    extensions
  };
}

/** IssuerAndSerialNumber of a certificate (DER). */
function issuerAndSerial(parts) {
  return A.seq(parts.issuerRaw, parts.serialRaw);
}

/* ------------------------------------------------------------------ */
/* Signing                                                             */
/* ------------------------------------------------------------------ */

const ALG = {
  rsaEncryption: '1.2.840.113549.1.1.1',
  rsaOaep: '1.2.840.113549.1.1.7',
  ecPublicKey: '1.2.840.10045.2.1',
  ed25519: '1.3.101.112',
  sha1: '1.3.14.3.2.26',
  sha256: '2.16.840.1.101.3.4.2.1', sha384: '2.16.840.1.101.3.4.2.2', sha512: '2.16.840.1.101.3.4.2.3',
  ecdsaSha256: '1.2.840.10045.4.3.2', ecdsaSha384: '1.2.840.10045.4.3.3', ecdsaSha512: '1.2.840.10045.4.3.4',
  contentType: '1.2.840.113549.1.9.3',
  smimeCapabilities: '1.2.840.113549.1.9.15',
  aes128Cbc: '2.16.840.1.101.3.4.1.2', aes192Cbc: '2.16.840.1.101.3.4.1.22', aes256Cbc: '2.16.840.1.101.3.4.1.42',
  aes128Gcm: '2.16.840.1.101.3.4.1.6', aes192Gcm: '2.16.840.1.101.3.4.1.26', aes256Gcm: '2.16.840.1.101.3.4.1.46',
  des3Wrap: '1.2.840.113549.1.9.16.3.6',
  aes128Wrap: '2.16.840.1.101.3.4.1.5', aes192Wrap: '2.16.840.1.101.3.4.1.25', aes256Wrap: '2.16.840.1.101.3.4.1.45',
  desEde3Cbc: '1.2.840.113549.3.7',
  // ECDH key agreement with the X9.63 key derivation (RFC 5753), standard and cofactor variants.
  ecdhSha1: '1.3.133.16.840.63.0.2', ecdhSha224: '1.3.132.1.11.0', ecdhSha256: '1.3.132.1.11.1',
  ecdhSha384: '1.3.132.1.11.2', ecdhSha512: '1.3.132.1.11.3',
  ecdhCofSha1: '1.3.133.16.840.63.0.3', ecdhCofSha224: '1.3.132.1.14.0', ecdhCofSha256: '1.3.132.1.14.1',
  ecdhCofSha384: '1.3.132.1.14.2', ecdhCofSha512: '1.3.132.1.14.3'
};

/** Hash used with a key: SHA-256, or larger for large curves and Ed25519. */
function hashFor(key) {
  const k = key.asymmetricKeyType ? key : crypto.createPrivateKey(key);
  if (k.asymmetricKeyType === 'ed25519') return 'sha512';
  if (k.asymmetricKeyType === 'ec') {
    const curve = k.asymmetricKeyDetails?.namedCurve;
    if (curve === 'secp384r1') return 'sha384';
    if (curve === 'secp521r1') return 'sha512';
  }
  return 'sha256';
}

/** "micalg" parameter of multipart/signed for an own key. */
function micalgFor(keyPem) {
  return `sha-${hashFor(keyPem).slice(3)}`;
}

/**
 * Detached signature of a MIME part: CMS SignedData with signed
 * attributes (content type, time, hash of the content, capabilities).
 * RSA (PKCS#1 v1.5), ECDSA (P-256, P-384, P-521) and Ed25519 keys.
 * @param {Buffer} content canonical part (CRLF line ends)
 * @returns {Buffer} DER of the CMS ContentInfo
 */
function sign(content, keyPem, certPem, chain = []) {
  let key;
  let parts;
  try {
    key = crypto.createPrivateKey(keyPem);
    parts = certParts(certPem);
  } catch {
    throw fail('The own certificate cannot be used for signing.', 'SMIME_KEY');
  }
  const type = key.asymmetricKeyType;
  const hash = hashFor(key);
  const hashOid = ALG[hash];
  const digest = crypto.createHash(hash).update(content).digest();
  const attr = (id, value) => A.seq(A.oid(id), A.set(value));
  // What MailSpace can read, so others may encrypt with it.
  const caps = A.seq(A.alg(ALG.aes256Gcm), A.alg(ALG.aes256Cbc), A.alg(ALG.aes128Gcm), A.alg(ALG.aes128Cbc));
  const attrs = A.set(
    attr(ALG.contentType, A.oid(OID.data)),
    attr(OID.signingTime, A.time(new Date())),
    attr(OID.messageDigest, A.octets(digest)),
    attr(ALG.smimeCapabilities, caps)
  );
  let sigAlg;
  let signature;
  if (type === 'rsa') {
    sigAlg = A.alg(ALG.rsaEncryption, A.nul());
    signature = crypto.sign(hash, attrs, { key, padding: crypto.constants.RSA_PKCS1_PADDING });
  } else if (type === 'ec') {
    sigAlg = A.alg(ALG[`ecdsa${hash[0].toUpperCase()}${hash.slice(1)}`]);
    signature = crypto.sign(hash, attrs, { key, dsaEncoding: 'der' });
  } else if (type === 'ed25519') {
    sigAlg = A.alg(ALG.ed25519);
    signature = crypto.sign(null, attrs, key);
  } else {
    throw fail(`Keys of type ${type} cannot sign S/MIME messages.`, 'SMIME_KEY');
  }
  const signerInfo = A.seq(
    A.int(1), issuerAndSerial(parts), A.alg(hashOid),
    A.retag(attrs, 0xa0), // signedAttrs [0] IMPLICIT
    sigAlg, A.octets(signature)
  );
  const certs = [parts.der, ...chain.map((pem) => x509(pem)).filter(Boolean).map((c) => Buffer.from(c.raw))];
  const signedData = A.seq(
    A.int(1), A.set(A.alg(hashOid)), A.seq(A.oid(OID.data)),
    A.implicitCons(0, Buffer.concat(certs.sort(Buffer.compare))),
    A.set(signerInfo)
  );
  return A.seq(A.oid(OID.signedData), A.explicit(0, signedData));
}

/* ------------------------------------------------------------------ */
/* Encrypting                                                          */
/* ------------------------------------------------------------------ */

/** ANSI X9.63 key derivation (RFC 5753): hash(Z || counter || sharedInfo)... */
function x963(hash, z, sharedInfo, length) {
  const out = [];
  let size = 0;
  for (let counter = 1; size < length; counter++) {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(counter);
    const block = crypto.createHash(hash).update(z).update(c).update(sharedInfo).digest();
    out.push(block);
    size += block.length;
  }
  return Buffer.concat(out).subarray(0, length);
}

/** ECC-CMS-SharedInfo of RFC 5753 for the key derivation. */
function sharedInfoOf(wrapAlg, keyBits, ukm) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(keyBits);
  // wrapAlg: the key-wrap AlgorithmIdentifier exactly as in the message
  // (3DES wrap carries NULL parameters, AES wrap none).
  return A.seq(wrapAlg, ukm ? A.explicit(0, A.octets(ukm)) : null, A.explicit(2, A.octets(len)));
}

/** AES key wrap algorithms by OID: key length in bytes. */
const WRAP = { [ALG.aes128Wrap]: 16, [ALG.aes192Wrap]: 24, [ALG.aes256Wrap]: 32 };
const WRAP_IV = Buffer.alloc(8, 0xa6);

/** One AES block in ECB mode (encrypt or decrypt), no padding. */
function aesBlock(kek, block, decipher) {
  const name = `aes-${kek.length * 8}-ecb`;
  const c = decipher ? crypto.createDecipheriv(name, kek, null) : crypto.createCipheriv(name, kek, null);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(block), c.final()]);
}

/** XOR the 64-bit counter t into A (big-endian). */
function xorCounter(a, t) {
  const out = Buffer.from(a);
  for (let i = 7, v = t; i >= 0 && v > 0; i--, v = Math.floor(v / 256)) out[i] ^= v & 0xff;
  return out;
}

/**
 * AES key wrap of RFC 3394 (used to protect the content key in ECDH key
 * agreement). Written here because the crypto library inside Electron
 * (BoringSSL) has no "id-aes*-wrap" ciphers.
 */
function aesWrap(kek, key) {
  const n = key.length / 8;
  let a = WRAP_IV;
  const r = [];
  for (let i = 0; i < n; i++) r.push(key.subarray(i * 8, i * 8 + 8));
  for (let j = 0; j < 6; j++) {
    for (let i = 0; i < n; i++) {
      const b = aesBlock(kek, Buffer.concat([a, r[i]]), false);
      a = xorCounter(b.subarray(0, 8), n * j + i + 1);
      r[i] = b.subarray(8);
    }
  }
  return Buffer.concat([a, ...r]);
}

/**
 * Triple-DES key unwrap of RFC 3217 (older programs use it together with
 * 3DES content encryption). Only reading is needed.
 */
function des3Unwrap(kek, wrapped) {
  if (wrapped.length !== 40) throw new Error('Wrapped key has a wrong length');
  const cbc = (iv, data) => {
    const d = crypto.createDecipheriv('des-ede3-cbc', kek, iv);
    d.setAutoPadding(false);
    return Buffer.concat([d.update(data), d.final()]);
  };
  const temp3 = cbc(Buffer.from('4adda22c79e82105', 'hex'), wrapped);
  const temp2 = Buffer.from(temp3).reverse();
  const cekIcv = cbc(temp2.subarray(0, 8), temp2.subarray(8));
  const cek = cekIcv.subarray(0, 24);
  const icv = crypto.createHash('sha1').update(cek).digest().subarray(0, 8);
  if (!crypto.timingSafeEqual(icv, cekIcv.subarray(24))) throw new Error('The key could not be unwrapped (wrong key)');
  return cek;
}

/** Reverse of aesWrap; throws when the integrity check fails (wrong key). */
function aesUnwrap(kek, wrapped) {
  if (wrapped.length % 8 || wrapped.length < 24) throw new Error('Wrapped key has a wrong length');
  const n = wrapped.length / 8 - 1;
  let a = wrapped.subarray(0, 8);
  const r = [];
  for (let i = 0; i < n; i++) r.push(wrapped.subarray(8 + i * 8, 16 + i * 8));
  for (let j = 5; j >= 0; j--) {
    for (let i = n - 1; i >= 0; i--) {
      const b = aesBlock(kek, Buffer.concat([xorCounter(a, n * j + i + 1), r[i]]), true);
      a = b.subarray(0, 8);
      r[i] = b.subarray(8);
    }
  }
  if (!crypto.timingSafeEqual(a, WRAP_IV)) throw new Error('The key could not be unwrapped (wrong key)');
  return Buffer.concat(r);
}
const ECDH_HASH = {
  [ALG.ecdhSha1]: 'sha1', [ALG.ecdhSha224]: 'sha224', [ALG.ecdhSha256]: 'sha256', [ALG.ecdhSha384]: 'sha384', [ALG.ecdhSha512]: 'sha512',
  [ALG.ecdhCofSha1]: 'sha1', [ALG.ecdhCofSha224]: 'sha224', [ALG.ecdhCofSha256]: 'sha256', [ALG.ecdhCofSha384]: 'sha384', [ALG.ecdhCofSha512]: 'sha512'
};

/**
 * RecipientInfo for one certificate: RSA key transport (PKCS#1 v1.5, what
 * all programs read) or ECDH key agreement with an ephemeral key (RFC 5753,
 * for elliptic-curve certificates).
 */
/**
 * Can messages be encrypted to this certificate? (RSA, or elliptic curves
 * P-256/P-384/P-521; Ed25519 keys can only sign.)
 */
function canEncryptTo(certPem) {
  const x = x509(certPem);
  const pub = x?.publicKey;
  if (!pub) return false;
  if (pub.asymmetricKeyType === 'rsa') return true;
  return pub.asymmetricKeyType === 'ec' && ['prime256v1', 'secp384r1', 'secp521r1'].includes(pub.asymmetricKeyDetails?.namedCurve);
}

function recipientInfo(certPem, cek) {
  const parts = certParts(certPem);
  const pub = parts.x509.publicKey;
  if (pub.asymmetricKeyType === 'rsa') {
    const encrypted = crypto.publicEncrypt({ key: pub, padding: crypto.constants.RSA_PKCS1_PADDING }, cek);
    return { version: 0, der: A.seq(A.int(0), issuerAndSerial(parts), A.alg(ALG.rsaEncryption, A.nul()), A.octets(encrypted)) };
  }
  if (pub.asymmetricKeyType === 'ec') {
    const curve = pub.asymmetricKeyDetails?.namedCurve;
    const hash = curve === 'secp384r1' ? 'sha384' : curve === 'secp521r1' ? 'sha512' : 'sha256';
    const kdfOid = ALG[`ecdh${hash[0].toUpperCase()}${hash.slice(1)}`];
    const eph = crypto.generateKeyPairSync('ec', { namedCurve: curve });
    const z = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: pub });
    const kek = x963(hash, z, sharedInfoOf(A.alg(ALG.aes256Wrap), 256, null), 32);
    const wrapped = aesWrap(kek, cek);
    // OriginatorPublicKey: id-ecPublicKey without parameters (the curve is
    // the recipient's) and the ephemeral point.
    const ephSpki = A.decode(eph.publicKey.export({ type: 'spki', format: 'der' }));
    const originator = A.explicit(0, A.implicitCons(1, Buffer.concat([A.alg(ALG.ecPublicKey), Buffer.from(A.raw(A.kids(ephSpki)[1]))])));
    const kari = A.implicitCons(1, Buffer.concat([
      A.int(3), originator,
      A.alg(kdfOid, A.alg(ALG.aes256Wrap)),
      A.seq(A.seq(issuerAndSerial(parts), A.octets(wrapped)))
    ]));
    return { version: 3, der: kari };
  }
  throw fail('A recipient certificate uses a key type that cannot be used for encryption.', 'SMIME_RECIPIENT');
}

/**
 * Encrypt a MIME entity for certificates: AES-256-CBC (EnvelopedData),
 * which Outlook, Apple Mail and Thunderbird all read.
 * @param {Buffer} content
 * @param {string[]} certPems recipients (the sender's own certificate included)
 * @returns {Buffer} DER of the CMS ContentInfo
 */
function encrypt(content, certPems) {
  const cek = crypto.randomBytes(32);
  const iv = crypto.randomBytes(16);
  const infos = certPems.map((pem) => recipientInfo(pem, cek));
  const cipher = crypto.createCipheriv('aes-256-cbc', cek, iv);
  const encrypted = Buffer.concat([cipher.update(content), cipher.final()]);
  const eci = A.seq(A.oid(OID.data), A.alg(ALG.aes256Cbc, A.octets(iv)), A.implicitPrim(0, encrypted));
  const version = infos.some((r) => r.version !== 0) ? 2 : 0;
  const env = A.seq(A.int(version), A.set(...infos.map((r) => r.der)), eci);
  return A.seq(A.oid(OID.envelopedData), A.explicit(0, env));
}

/* ------------------------------------------------------------------ */
/* Decrypting                                                          */
/* ------------------------------------------------------------------ */

/** Does a RecipientIdentifier (issuer+serial or [0] key identifier) name this certificate? */
function namesCert(rid, parts) {
  if (A.is(rid, A.T.SEQUENCE)) {
    const [issuer, serial] = A.kids(rid);
    return A.raw(issuer).equals(parts.issuerRaw) && A.intHex(serial) === parts.serial;
  }
  if (A.isCtx(rid, 0)) {
    // SubjectKeyIdentifier (key transport) or RecipientKeyIdentifier (key agreement).
    const id = rid.constructed ? A.bytes(A.kids(rid)[0]) : Buffer.from(rid.value);
    return !!parts.ski && id.equals(parts.ski);
  }
  return false;
}

/** RSA key transport: the content key with the own private key. */
function rsaUnwrap(keyPem, algNode, encrypted) {
  const algOid = A.algOf(algNode);
  if (algOid === ALG.rsaOaep) {
    // RSAES-OAEP-params: [0] hash (default SHA-1).
    let oaepHash = 'sha1';
    for (const p of A.kids(A.kids(algNode)[1])) {
      if (A.isCtx(p, 0)) oaepHash = HASHES[A.algOf(A.kids(p)[0])] || 'sha1';
    }
    return crypto.privateDecrypt({ key: keyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash }, encrypted);
  }
  // PKCS#1 v1.5 with node-forge: newer Node versions refuse this padding
  // for private decryption (an attack on servers that answer many tries;
  // a mail program decrypts each message once).
  const f = forge();
  const key = f.pki.privateKeyFromPem(keyPem);
  return Buffer.from(key.decrypt(encrypted.toString('binary'), 'RSAES-PKCS1-V1_5'), 'binary');
}

/** ECDH key agreement (RFC 5753): the content key with the own private key. */
function ecdhUnwrap(keyPem, parts, kari, encryptedKey) {
  const fields = A.kids(kari);
  let i = 1;
  const originator = A.kids(fields[i++])[0];
  if (!A.isCtx(originator, 1)) throw fail('S/MIME: static key agreement is not supported.', 'SMIME_UNSUPPORTED');
  let ukm = null;
  if (A.isCtx(fields[i], 1)) ukm = A.bytes(A.kids(fields[i++])[0]);
  const kdfNode = fields[i];
  const hash = ECDH_HASH[A.algOf(kdfNode)];
  const wrapNode = A.kids(kdfNode)[1];
  const wrapOid = A.algOf(wrapNode);
  const wrap = WRAP[wrapOid];
  const des3 = wrapOid === ALG.des3Wrap;
  if (!hash || (!wrap && !des3)) throw fail('This message uses a key agreement MailSpace does not know.', 'SMIME_UNSUPPORTED');
  // The sender's ephemeral key on the curve of the own certificate.
  const point = A.raw(A.kids(originator)[1]);
  const publicKey = crypto.createPublicKey({ key: A.seq(parts.spkiAlgRaw, Buffer.from(point)), format: 'der', type: 'spki' });
  const z = crypto.diffieHellman({ privateKey: crypto.createPrivateKey(keyPem), publicKey });
  const size = des3 ? 24 : wrap;
  const kek = x963(hash, z, sharedInfoOf(Buffer.from(A.raw(wrapNode)), size * 8, ukm), size);
  return des3 ? des3Unwrap(kek, encryptedKey) : aesUnwrap(kek, encryptedKey);
}

/** Content ciphers by OID: [Node name, key length, mode]. */
const CIPHERS = {
  [ALG.aes128Cbc]: ['aes-128-cbc', 16, 'cbc'], [ALG.aes192Cbc]: ['aes-192-cbc', 24, 'cbc'], [ALG.aes256Cbc]: ['aes-256-cbc', 32, 'cbc'],
  [ALG.desEde3Cbc]: ['des-ede3-cbc', 24, 'cbc'],
  [ALG.aes128Gcm]: ['aes-128-gcm', 16, 'gcm'], [ALG.aes192Gcm]: ['aes-192-gcm', 24, 'gcm'], [ALG.aes256Gcm]: ['aes-256-gcm', 32, 'gcm']
};

/**
 * Decrypt CMS EnvelopedData (AES-CBC, 3DES) or AuthEnvelopedData
 * (AES-GCM, RFC 5083/5084) with one of the own keys - RSA key transport
 * (PKCS#1 v1.5 or OAEP) or ECDH key agreement.
 * @param {Buffer} der
 * @param {Array<{keyPem:string, certPem:string}>} own
 * @returns {Buffer} the decrypted MIME entity
 */
function decrypt(der, own) {
  let body;
  let type;
  try {
    const ci = A.decode(Buffer.from(der));
    type = A.oidOf(A.kids(ci)[0]);
    body = A.kids(A.kids(ci)[1])[0];
  } catch {
    throw fail('Damaged S/MIME message.', 'SMIME_DECRYPT');
  }
  const auth = type === OID.authEnvelopedData;
  if (!auth && type !== OID.envelopedData) throw fail('This is no encrypted S/MIME message.', 'SMIME_DECRYPT');
  const fields = A.kids(body);
  let i = 1;
  if (A.isCtx(fields[i], 0)) i++; // originatorInfo
  const recipients = A.kids(fields[i++]);
  const eci = A.kids(fields[i++]);
  let authAttrs = null;
  if (auth && A.isCtx(fields[i], 1)) authAttrs = fields[i++];
  const mac = auth ? A.bytes(fields[i]) : null;
  if (!own.length) throw fail('No own S/MIME certificate.', 'SMIME_NO_KEY');

  // Find a recipient entry for one of the own certificates.
  const mine = own.map((k) => { try { return { ...k, parts: certParts(k.certPem) }; } catch { return null; } }).filter(Boolean);
  let cek = null;
  let lastError = null;
  for (const ri of recipients) {
    for (const k of mine) {
      try {
        if (A.is(ri, A.T.SEQUENCE)) {
          // KeyTransRecipientInfo
          const [, rid, algNode, enc] = A.kids(ri);
          if (!namesCert(rid, k.parts)) continue;
          cek = rsaUnwrap(k.keyPem, algNode, A.bytes(enc));
        } else if (A.isCtx(ri, 1)) {
          // KeyAgreeRecipientInfo
          const keys = A.kids(A.kids(ri).at(-1));
          const entry = keys.find((e) => namesCert(A.kids(e)[0], k.parts));
          if (!entry) continue;
          cek = ecdhUnwrap(k.keyPem, k.parts, ri, A.bytes(A.kids(entry)[1]));
        }
      } catch (err) {
        lastError = err;
        cek = null;
      }
      if (cek) break;
    }
    if (cek) break;
  }
  if (!cek) {
    if (lastError) throw fail(`S/MIME: ${lastError.message || lastError}`, lastError.code || 'SMIME_DECRYPT');
    throw fail('The message is not encrypted for any own certificate.', 'SMIME_NO_KEY');
  }

  // The content itself.
  const algNode = eci[1];
  const cipher = CIPHERS[A.algOf(algNode)];
  if (!cipher) throw fail('This message uses an encryption method MailSpace does not know.', 'SMIME_UNSUPPORTED');
  const encrypted = eci[2] ? A.bytes(eci[2]) : Buffer.alloc(0);
  const params = A.kids(algNode)[1];
  try {
    if (cipher[2] === 'gcm') {
      // GCMParameters: nonce, tag length (default 12).
      const [nonce, icvLen] = A.kids(params);
      const tagLength = icvLen ? A.intOf(icvLen) : 12;
      const d = crypto.createDecipheriv(cipher[0], cek, A.bytes(nonce), { authTagLength: tagLength });
      // Authenticated attributes are covered as a SET (RFC 5083).
      if (authAttrs) d.setAAD(A.retag(A.raw(authAttrs), 0x31));
      d.setAuthTag(mac);
      return Buffer.concat([d.update(encrypted), d.final()]);
    }
    const d = crypto.createDecipheriv(cipher[0], cek, A.bytes(params));
    return Buffer.concat([d.update(encrypted), d.final()]);
  } catch (err) {
    throw fail(`S/MIME: ${err.message || err}`, 'SMIME_DECRYPT');
  }
}

/* ------------------------------------------------------------------ */
/* Own certificate files (.p12 / .pfx)                                 */
/* ------------------------------------------------------------------ */

/**
 * A .p12 file with the own key and certificates (backup), AES-256
 * protected. node-forge writes the file; keys and certificates it cannot
 * read itself (elliptic curves) are handed over as ready ASN.1.
 * @param {string} keyPem PKCS#8
 * @param {string[]} certPems own certificate first, then its chain
 * @param {string} password
 * @param {string} name friendly name
 * @returns {Buffer}
 */
function toP12(keyPem, certPems, password, name) {
  const f = forge();
  const pkcs8 = crypto.createPrivateKey(keyPem).export({ type: 'pkcs8', format: 'der' });
  const keyAsn1 = f.asn1.fromDer(pkcs8.toString('binary'));
  const certs = certPems.map((pem) => ({ __asn1: f.asn1.fromDer(Buffer.from(x509(pem).raw).toString('binary')) }));
  const { pki } = f;
  const orig = { privateKeyToAsn1: pki.privateKeyToAsn1, wrapRsaPrivateKey: pki.wrapRsaPrivateKey, certificateToAsn1: pki.certificateToAsn1 };
  try {
    pki.privateKeyToAsn1 = (k) => (k && k.__asn1 ? k.__asn1 : orig.privateKeyToAsn1(k));
    pki.wrapRsaPrivateKey = (a) => (a === keyAsn1 ? a : orig.wrapRsaPrivateKey(a));
    pki.certificateToAsn1 = (c) => (c && c.__asn1 ? c.__asn1 : orig.certificateToAsn1(c));
    const p12 = f.pkcs12.toPkcs12Asn1({ __asn1: keyAsn1 }, certs, password, { algorithm: 'aes256', friendlyName: name });
    return Buffer.from(f.asn1.toDer(p12).getBytes(), 'binary');
  } finally {
    Object.assign(pki, orig);
  }
}

/* ------------------------------------------------------------------ */
/* Checking signatures                                                 */
/* ------------------------------------------------------------------ */

/**
 * Trusted root certificates, parsed once: Mozilla's list built into
 * MailSpace plus the certificates the operating system trusts - the
 * Windows certificate store, the macOS keychains, the CA bundle of Linux
 * distributions. Authorities a company installs on its computers (by group
 * policy or device management) are therefore trusted, too.
 */
let anchorCache = null;
function systemAnchors() {
  if (!anchorCache) {
    const pems = new Set(tls.rootCertificates);
    // tls.getCACertificates('system') reads the OS store (Node 22.15 / 23.5 and newer).
    try { for (const pem of tls.getCACertificates?.('system') || []) pems.add(pem); } catch { /* not available */ }
    anchorCache = [...pems].map((pem) => x509(pem)).filter(Boolean);
  }
  return anchorCache;
}

/**
 * All trust anchors: the system's and additional ones (authorities the
 * user trusts in MailSpace, tests), parsed or as PEM text.
 * @param {Array<crypto.X509Certificate|string|Buffer>} [extra]
 * @returns {crypto.X509Certificate[]}
 */
function trustAnchors(extra = []) {
  const own = extra.map((r) => (r instanceof crypto.X509Certificate ? r : x509(r))).filter(Boolean);
  return [...own, ...systemAnchors()];
}

/**
 * The chain of `cert` up to a trusted root, or null.
 * @param {crypto.X509Certificate} cert
 * @param {crypto.X509Certificate[]} pool intermediate certificates (message, downloaded)
 * @param {Array<crypto.X509Certificate|string>} [extraRoots] additional trusted roots
 * @param {number} [at] time to check validity at (ms; default now)
 * @returns {crypto.X509Certificate[]|null} [cert, intermediate..., root]
 */
function buildChain(cert, pool, extraRoots = [], at = Date.now()) {
  const anchors = trustAnchors(extraRoots);
  const chain = [cert];
  let cur = cert;
  for (let depth = 0; depth < 8; depth++) {
    // A trusted root (or a trusted intermediate) issued the current certificate.
    if (anchors.some((r) => r.fingerprint256 === cur.fingerprint256)) return chain;
    const root = anchors.find((r) => cur.checkIssued(r) && safeVerify(cur, r));
    if (root) { chain.push(root); return chain; }
    // A root certificate sent along in the message is not trusted by itself.
    const next = pool.find((c) => c.fingerprint256 !== cur.fingerprint256 && cur.checkIssued(c) && safeVerify(cur, c));
    if (!next || !next.ca) return null;
    if (Date.parse(next.validTo) < at || Date.parse(next.validFrom) > at + 86400000) return null;
    chain.push(next);
    cur = next;
  }
  return null;
}

/** Does the chain of `cert` lead to a trusted root? (see buildChain) */
function chainTrusted(cert, pool, extraRoots = []) {
  return !!buildChain(cert, pool, extraRoots);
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
 *            signer:object|null, certPem:string, trusted:boolean, signedAt:string|null, pool:string[]}}
 *   `content`: the signed data (from the signature for opaque signatures);
 *   `pool`: all certificates of the message (for building the chain later).
 */
function verify(der, content, opts = {}) {
  const out = { status: 'error', reason: '', content: content || null, signer: null, certPem: '', trusted: false, signedAt: null, pool: [] };
  let sd;
  try {
    const ci = A.decode(Buffer.from(der));
    if (A.oidOf(A.kids(ci)[0]) !== OID.signedData) { out.reason = 'notSigned'; return out; }
    sd = A.kids(A.kids(ci)[1])[0];
  } catch {
    out.reason = 'damaged';
    return out;
  }
  const fields = A.kids(sd);
  // version, digestAlgorithms, encapContentInfo, [0] certificates?, [1] crls?, signerInfos
  const encap = A.kids(fields[2]);
  // Opaque signature: the content is inside ("application/pkcs7-mime; smime-type=signed-data").
  if (!content && A.isCtx(encap[1], 0)) out.content = A.bytes(A.kids(encap[1])[0]);
  if (!out.content) { out.reason = 'noContent'; return out; }
  const certs = [];
  let signerInfos = [];
  for (const node of fields.slice(3)) {
    if (A.isCtx(node, 0)) {
      for (const c of A.kids(node)) { const x = A.is(c, A.T.SEQUENCE) ? x509(Buffer.from(A.raw(c))) : null; if (x) certs.push(x); }
    } else if (A.is(node, A.T.SET)) {
      signerInfos = A.kids(node);
    }
  }
  out.pool = certs.map((c) => c.toString());
  const si = A.kids(signerInfos[0]);
  if (!si.length) { out.reason = 'noSigner'; return out; }
  // version, sid, digestAlgorithm, [0] signedAttrs?, signatureAlgorithm, signature, [1]?
  let i = 1;
  const sid = si[i++];
  const hash = HASHES[A.algOf(si[i++])];
  let attrs = null;
  if (A.isCtx(si[i], 0)) attrs = si[i++];
  const [sigHash, padding] = SIGNATURES[A.algOf(si[i++])] || [];
  const signature = A.bytes(si[i]);
  if (!hash || !padding) { out.reason = 'algorithm'; return out; }

  // What is signed: the attributes (with the content's hash inside) or the content.
  let signed = out.content;
  if (attrs) {
    let digest = null;
    for (const a of A.kids(attrs)) {
      const [type, values] = A.kids(a);
      const id = A.oidOf(type);
      const value = A.kids(values)[0];
      if (id === OID.messageDigest) digest = A.bytes(value);
      if (id === OID.signingTime) out.signedAt = A.timeOf(value)?.toISOString() || null;
    }
    const actual = crypto.createHash(hash).update(out.content).digest();
    if (!digest || !digest.equals(actual)) { out.status = 'bad'; out.reason = 'changed'; return finishSigner(out, certs); }
    // The attributes are signed as a SET (tag 0x31), exactly as received.
    signed = A.retag(A.raw(attrs), 0x31);
  }
  // The signer's certificate: named by issuer and serial number, or by its
  // key identifier; every certificate is tried when none matches.
  const named = certs.filter((c) => {
    try { return namesCert(sid, certParts(c)); } catch { return false; }
  });
  const candidates = named.length ? named : certs;
  for (const cert of candidates) {
    if (!verifyWith(cert, sigHash || hash, padding, signed, signature)) continue;
    out.status = 'good';
    out.signer = certInfo(cert.raw);
    out.certPem = cert.toString();
    const at = out.signedAt ? Date.parse(out.signedAt) : Date.now();
    const inTime = at >= Date.parse(cert.validFrom) - 86400000 && at <= Date.parse(cert.validTo) + 86400000;
    out.trusted = inTime && chainTrusted(cert, certs, opts.extraRoots || []);
    if (!inTime) out.reason = 'expired';
    else if (!out.trusted) out.reason = 'untrusted';
    return out;
  }
  out.status = candidates.length ? 'bad' : 'error';
  out.reason = candidates.length ? 'changed' : 'noCert';
  return finishSigner(out, certs);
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
  certInfo, readCerts, importP12, toP12, sign, micalgFor, encrypt, decrypt, verify, chainTrusted, emailsOfCert, x509, toPem,
  certParts, trustAnchors, buildChain, canEncryptTo, aesWrap, aesUnwrap, OID, ALG
};
