'use strict';
/**
 * Portable mode (point 23 of the suggestions): MailSpace runs from a USB
 * stick or any folder and keeps all its data next to the program, so the
 * stick can be used on several computers without leaving anything behind.
 *
 * How it is switched on
 * ---------------------
 * A folder named `MailSpace-data` next to the program. Where "next to the
 * program" is depends on the kind of build:
 *
 *  - Windows portable executable (electron-builder "portable" target): the
 *    executable unpacks itself into a temporary folder; the folder of the
 *    real .exe is passed in PORTABLE_EXECUTABLE_DIR.
 *  - Linux AppImage: the image is mounted somewhere under /tmp; the path of
 *    the .AppImage file is passed in APPIMAGE.
 *  - Anything else (an unpacked folder, the Windows "win-unpacked"
 *    directory, a tar.gz): the folder of the executable itself.
 *
 * The folder is created by the user (README: "create an empty folder
 * MailSpace-data next to the program"); without it MailSpace behaves
 * exactly like an installed program. The setting is made before Electron
 * is ready (app.setPath('userData')), so Chromium's own data (cookies of the
 * sign-in windows, spelling dictionaries, caches) lands there as well.
 *
 * Secrets
 * -------
 * Installed, MailSpace protects passwords and tokens with the operating
 * system's key store (Electron safeStorage). That store belongs to the user
 * account of one computer: on another computer the secrets could no longer
 * be read. In portable mode secrets are therefore encrypted with a master
 * password instead:
 *
 *  - the key is derived with scrypt from the password and a random salt,
 *  - each secret is encrypted with AES-256-GCM and a fresh random IV, and
 *    stored as "pw1:" + base64(iv | tag | ciphertext),
 *  - `portable.json` in the data folder holds the salt and a check value
 *    (a known text encrypted with the key) to recognise a wrong password.
 *
 * The password is asked once at every start (portable-window.js). Without
 * a password ("no master password"), secrets are only base64-encoded - the
 * start window says plainly that anyone holding the stick can read them.
 * A forgotten password cannot be recovered: "Forgot password" removes the
 * secrets (the accounts stay, the passwords are asked again).
 *
 * This module has no Electron dependency except in `setup()`, so the unit
 * tests can check the path and crypto logic directly.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/** Name of the data folder that switches the portable mode on. */
const DATA_DIR = 'MailSpace-data';
/** Settings of the master password inside the data folder. */
const CONFIG = 'portable.json';
/** Text encrypted as check value (wrong password → GCM fails). */
const CHECK = 'MailSpace portable';
/** Prefix of secrets encrypted with the master password. */
const PREFIX = 'pw1:';
/** scrypt cost: ~100 ms on a current computer, 32 MiB memory. */
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/** State of this run. */
let dataDir = null;   // the portable data folder, null = installed mode
let key = null;       // derived master key (Buffer), null = locked / none
let open = false;     // unlocked: with a key or without a master password

/**
 * Folder in which the program lives, as the user sees it (see above).
 * @param {{platform?: string, env?: object, execPath?: string}} o
 */
function programDir({ platform = process.platform, env = process.env, execPath = process.execPath } = {}) {
  if (platform === 'win32' && env.PORTABLE_EXECUTABLE_DIR) return env.PORTABLE_EXECUTABLE_DIR;
  if (platform === 'linux' && env.APPIMAGE) return path.dirname(env.APPIMAGE);
  // macOS: …/MailSpace.app/Contents/MacOS/MailSpace → the folder of the .app
  if (platform === 'darwin') {
    const m = /^(.*)\/[^/]+\.app\/Contents\/MacOS\/[^/]+$/.exec(execPath);
    if (m) return m[1];
  }
  return path.dirname(execPath);
}

/**
 * The portable data folder, or null when there is none (installed mode).
 * `exists` is replaceable for the tests.
 */
function findDataDir(o = {}, exists = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } }) {
  const dir = path.join(programDir(o), DATA_DIR);
  return exists(dir) ? dir : null;
}

/**
 * Switch to portable mode if the data folder exists. Must run before the
 * app is ready (and before anything asks for app.getPath('userData')).
 * @returns {string|null} the data folder
 */
function setup(app) {
  // `npm start` uses the normal folder. For trying the portable mode
  // without a build, MAILSPACE_PORTABLE_DEV names the "program folder"
  // (the folder that contains MailSpace-data).
  if (!app.isPackaged) {
    const dev = process.env.MAILSPACE_PORTABLE_DEV;
    if (!dev) return null;
    dataDir = findDataDir({ platform: 'linux', env: {}, execPath: path.join(dev, 'mailspace') });
  } else {
    dataDir = findDataDir();
  }
  if (!dataDir) return null;
  dataDir = path.resolve(dataDir); // Electron accepts absolute paths only
  app.setPath('userData', dataDir);
  app.setPath('sessionData', dataDir);
  // Crash reports and logs stay on the stick as well.
  try { app.setPath('crashDumps', path.join(dataDir, 'Crashpad')); } catch { /* older Electron */ }
  try { app.setAppLogsPath(path.join(dataDir, 'logs')); } catch { /* not needed */ }
  return dataDir;
}

/** Use a data folder directly (tests; MAILSPACE_PORTABLE_DEV). */
function useDataDir(dir) { dataDir = dir; key = null; open = false; }

const active = () => !!dataDir;
const unlocked = () => !active() || open;
const configFile = () => path.join(dataDir, CONFIG);

/** Contents of portable.json, or null before the first start. */
function config() {
  try { return JSON.parse(fs.readFileSync(configFile(), 'utf8')); } catch { return null; }
}

function writeConfig(c) {
  const tmp = `${configFile()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(c, null, 2));
  fs.renameSync(tmp, configFile());
}

/** What the start window has to ask: 'create' | 'unlock' | 'none'. */
function needs() {
  if (!active() || open) return 'none';
  const c = config();
  if (!c) return 'create';
  return c.password ? 'unlock' : 'none';
}

function derive(password, salt) {
  return crypto.scryptSync(String(password).normalize('NFC'), salt, 32, SCRYPT);
}

function seal(plain, k) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', k, iv);
  const data = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}

function unseal(b64, k) {
  const buf = Buffer.from(b64, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', k, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
}

/**
 * First start: choose a master password ('' = none). The other secrets
 * (still from an imported installation, see migrate) are converted by the
 * caller with reencrypt().
 */
function create(password) {
  if (!active()) return;
  if (password) {
    const salt = crypto.randomBytes(16);
    key = derive(password, salt);
    writeConfig({ version: 1, password: true, salt: salt.toString('base64'), check: seal(CHECK, key) });
  } else {
    key = null;
    writeConfig({ version: 1, password: false });
  }
  open = true;
}

/** Unlock with the master password. @returns {boolean} correct */
function unlock(password) {
  const c = config();
  if (!c?.password) { open = true; return true; }
  const k = derive(password, Buffer.from(c.salt, 'base64'));
  try {
    if (unseal(c.check, k) !== CHECK) return false;
  } catch {
    return false;
  }
  key = k;
  open = true;
  return true;
}

/** Encrypt a secret for storage in portable mode. */
function encrypt(plain) {
  if (!plain) return '';
  if (key) return PREFIX + seal(plain, key);
  return 'b64:' + Buffer.from(String(plain), 'utf8').toString('base64');
}

/** Decrypt a "pw1:" secret ('' when locked or the key does not fit). */
function decrypt(stored) {
  if (!key || !String(stored).startsWith(PREFIX)) return '';
  try { return unseal(stored.slice(PREFIX.length), key); } catch { return ''; }
}

/**
 * Re-encrypt every secret inside a JSON value: each string that looks like
 * a stored secret ("enc:", "b64:", "pw1:") is decrypted with `dec` and
 * encrypted again with `enc`. Used when the master password changes, when
 * it is forgotten (dec → '') and when the data of an installation is
 * taken over. Strings of other kinds are left alone.
 * @returns {{value: any, count: number}}
 */
function reencryptValue(value, dec, enc) {
  let count = 0;
  const walk = (v) => {
    if (typeof v === 'string') {
      if (!/^(enc|b64|pw1):/.test(v)) return v;
      count++;
      let plain = '';
      try { plain = dec(v); } catch { plain = ''; }
      return plain ? enc(plain) : '';
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, x] of Object.entries(v)) out[k] = walk(x);
      return out;
    }
    return v;
  };
  return { value: walk(value), count };
}

/** Files in the data folder that hold secrets. */
const SECRET_FILES = ['mailspace.json', 'keys.json'];

/** Re-encrypt the secret files of the data folder (see reencryptValue). */
function reencryptFiles(dec, enc) {
  let count = 0;
  for (const name of SECRET_FILES) {
    const file = path.join(dataDir, name);
    let json;
    try { json = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    const r = reencryptValue(json, dec, enc);
    count += r.count;
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(r.value, null, 2));
    fs.renameSync(tmp, file);
  }
  return count;
}

/**
 * Change (or set, or remove with '') the master password. All secrets are
 * converted. The caller passes the decryption of the current secrets.
 */
function changePassword(password, decryptCurrent) {
  if (!active() || !open) throw Object.assign(new Error('Portable mode is locked'), { code: 'PORTABLE_LOCKED' });
  // The current key stays in place while reading; decryptCurrent is the
  // store's decryptSecret (it reads "pw1:" through decrypt() of this module).
  const dec = (s) => decryptCurrent(s);
  let newKey = null;
  let cfg = { version: 1, password: false };
  if (password) {
    const salt = crypto.randomBytes(16);
    newKey = derive(password, salt);
    cfg = { version: 1, password: true, salt: salt.toString('base64'), check: seal(CHECK, newKey) };
  }
  const enc = (plain) => (newKey ? PREFIX + seal(plain, newKey) : 'b64:' + Buffer.from(plain, 'utf8').toString('base64'));
  const count = reencryptFiles(dec, enc);
  key = newKey;
  writeConfig(cfg);
  return count;
}

/**
 * Forgotten master password: every secret is removed (accounts, keys and
 * settings stay; passwords have to be entered again), then a new password
 * is chosen like at the first start.
 */
function forget(password) {
  if (!active()) return 0;
  const count = reencryptFiles(() => '', () => '');
  key = null;
  open = false;
  try { fs.unlinkSync(configFile()); } catch { /* none */ }
  create(password);
  return count;
}

/**
 * Data of an installed MailSpace on this computer that can be taken over
 * at the first portable start (its userData folder), or null.
 */
function installedData(defaultUserData) {
  if (!active() || !defaultUserData || path.resolve(defaultUserData) === path.resolve(dataDir)) return null;
  return fs.existsSync(path.join(defaultUserData, 'mailspace.json')) ? defaultUserData : null;
}

/**
 * Chromium's own files and locks are not copied (they belong to the
 * running installation and are created anew).
 */
const SKIP = new Set(['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GrShaderCache', 'ShaderCache',
  'Crashpad', 'logs', 'blob_storage', 'Session Storage', 'Local Storage', 'IndexedDB', 'Service Worker', 'Shared Dictionary',
  'SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile', 'Network Persistent State', 'TransportSecurity', CONFIG]);

/**
 * Copy the data of an installation into the portable folder (first start,
 * before the store is read). Secrets are converted afterwards by the
 * caller (they are still protected by the computer's key store).
 * @returns {number} copied files
 */
function copyInstalled(from) {
  let files = 0;
  const copy = (src, dst) => {
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue;
      const s = path.join(src, e.name);
      const d = path.join(dst, e.name);
      if (e.isDirectory()) { fs.mkdirSync(d, { recursive: true }); copy(s, d); } else if (e.isFile()) { fs.copyFileSync(s, d); files++; }
    }
  };
  copy(from, dataDir);
  return files;
}

module.exports = {
  DATA_DIR, PREFIX,
  programDir, findDataDir, setup, useDataDir,
  active, unlocked, needs, dataDir: () => dataDir, hasPassword: () => !!key,
  create, unlock, encrypt, decrypt, reencryptValue, reencryptFiles, changePassword, forget,
  installedData, copyInstalled
};
