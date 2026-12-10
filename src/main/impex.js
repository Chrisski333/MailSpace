'use strict';
/**
 * Import and export helpers that do not depend on Electron (unit-tested):
 *
 *  - mbox: the classic Unix mailbox format used by Thunderbird (every folder
 *    file in a profile is an mbox file) and by Apple Mail's "Export Mailbox"
 *    (a folder "Name.mbox" that contains a file called "mbox").
 *  - emlx: Apple Mail's own message files ("12345.emlx" inside
 *    ~/Library/Mail): a line with the byte length, the message, an XML plist.
 *  - Thunderbird account settings from a profile's prefs.js.
 *
 * Passwords can never be imported: Thunderbird keeps them encrypted in
 * logins.json (with its own master key) and Apple Mail in the macOS Keychain.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

/* ------------------------------------------------------------------ */
/* mbox                                                                */
/* ------------------------------------------------------------------ */

/** asctime()-style date used in the mbox "From " separator line. */
function mboxDate(date = new Date()) {
  const d = new Date(date);
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const p = (n) => String(n).padStart(2, '0');
  return `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, ' ')} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
}

/**
 * Convert one message into an mbox entry ("mboxrd" quoting: every line that
 * starts with ">*From " gets one more ">", so the export can be read back
 * without ambiguity).
 */
function toMboxEntry(raw, { from = 'MAILER-DAEMON', date } = {}) {
  const text = Buffer.from(raw).toString('latin1').replace(/\r\n/g, '\n');
  const body = text.replace(/^(>*From )/gm, '>$1');
  return Buffer.from(`From ${from.replace(/\s/g, '') || 'MAILER-DAEMON'} ${mboxDate(date)}\n${body}${body.endsWith('\n') ? '' : '\n'}\n`, 'latin1');
}

/**
 * Split an mbox file into raw messages. Accepts mboxo and mboxrd quoting
 * (one ">" is removed from ">From " lines) and CRLF or LF line endings.
 * @param {Buffer} buf
 * @returns {Buffer[]}
 */
function parseMbox(buf) {
  // latin1 maps every byte to one character, so the bytes survive unchanged.
  const text = buf.toString('latin1');
  const messages = [];
  const re = /^From [^\r\n]*\r?\n/gm;
  const starts = [];
  let m;
  while ((m = re.exec(text))) {
    // A separator starts the file, follows an empty line, or at least looks
    // like "From sender Wed Jan  1 12:00:00 2025" (some writers omit the
    // empty line).
    const afterBlank = /\n\r?\n$/.test(text.slice(Math.max(0, m.index - 4), m.index));
    const looksLikeSeparator = /^From \S+ +\w{3} \w{3} [ \d]?\d \d\d:\d\d/.test(m[0]);
    if (m.index === 0 || afterBlank || looksLikeSeparator) {
      starts.push({ at: m.index, body: m.index + m[0].length });
    }
  }
  for (let i = 0; i < starts.length; i++) {
    let chunk = text.slice(starts[i].body, i + 1 < starts.length ? starts[i + 1].at : text.length);
    chunk = chunk.replace(/(\r?\n)+$/, '\n').replace(/^>(>*From )/gm, '$1');
    if (chunk.trim()) messages.push(Buffer.from(chunk, 'latin1'));
  }
  return messages;
}

/** Extract the message from an Apple Mail .emlx file. */
function parseEmlx(buf) {
  const nl = buf.indexOf(0x0a);
  const length = parseInt(buf.slice(0, nl).toString('ascii').trim(), 10);
  if (!Number.isFinite(length) || nl < 0) return buf; // not an emlx file after all
  return buf.slice(nl + 1, nl + 1 + length);
}

/**
 * Read a file or folder chosen for import and return the raw messages.
 * Supported: .eml, .emlx, mbox files (any name, e.g. Thunderbird's "Inbox"),
 * Apple Mail export folders ("Name.mbox/mbox") and folders of .eml/.emlx files.
 */
function readImport(target) {
  const stat = fs.statSync(target);
  if (stat.isDirectory()) {
    const mbox = path.join(target, 'mbox');
    if (fs.existsSync(mbox)) return parseMbox(fs.readFileSync(mbox));
    const out = [];
    for (const name of fs.readdirSync(target).sort()) {
      const p = path.join(target, name);
      if (/\.(eml|emlx)$/i.test(name) || (name === 'Messages' && fs.statSync(p).isDirectory())) out.push(...readImport(p));
    }
    return out;
  }
  const buf = fs.readFileSync(target);
  if (/\.emlx$/i.test(target)) return [parseEmlx(buf)];
  if (/\.eml$/i.test(target)) return [buf];
  if (buf.slice(0, 5).toString('latin1') === 'From ') return parseMbox(buf);
  return [buf]; // a single message without extension
}

/* ------------------------------------------------------------------ */
/* Thunderbird                                                         */
/* ------------------------------------------------------------------ */

/** Folders that may contain Thunderbird profiles on this system. */
function thunderbirdRoots(platform = process.platform, home = os.homedir(), env = process.env) {
  if (platform === 'win32') return [path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Thunderbird')];
  if (platform === 'darwin') return [path.join(home, 'Library', 'Thunderbird')];
  return [
    path.join(home, '.thunderbird'),
    path.join(home, '.var', 'app', 'org.mozilla.Thunderbird', '.thunderbird'), // Flatpak
    path.join(home, 'snap', 'thunderbird', 'common', '.thunderbird')          // Snap
  ];
}

/** Find Thunderbird profile folders (those that contain a prefs.js). */
function findThunderbirdProfiles() {
  const found = [];
  for (const root of thunderbirdRoots()) {
    let ini;
    try { ini = fs.readFileSync(path.join(root, 'profiles.ini'), 'utf8'); } catch { continue; }
    let section = {};
    const flush = () => {
      if (section.Path) {
        const p = section.IsRelative === '0' ? section.Path : path.join(root, section.Path);
        if (fs.existsSync(path.join(p, 'prefs.js')) && !found.some((f) => f.path === p)) found.push({ name: section.Name || path.basename(p), path: p });
      }
      section = {};
    };
    for (const line of ini.split(/\r?\n/)) {
      if (/^\[/.test(line)) flush();
      const kv = line.match(/^([^=]+)=(.*)$/);
      if (kv) section[kv[1].trim()] = kv[2].trim();
    }
    flush();
  }
  return found;
}

/** Parse the user_pref("key", value) lines of prefs.js into a Map. */
function parsePrefs(text) {
  const prefs = new Map();
  const re = /user_pref\("([^"]+)",\s*("(?:[^"\\]|\\.)*"|true|false|-?\d+)\);/g;
  let m;
  while ((m = re.exec(text))) {
    let v = m[2];
    if (v.startsWith('"')) { try { v = JSON.parse(v); } catch { v = v.slice(1, -1); } }
    else if (v === 'true' || v === 'false') v = v === 'true';
    else v = Number(v);
    prefs.set(m[1], v);
  }
  return prefs;
}

/**
 * Convert Thunderbird's account settings into MailSpace account drafts.
 * Thunderbird's socketType / try_ssl: 3 = SSL/TLS, 2 = STARTTLS, 0 = none;
 * authMethod 10 = OAuth2.
 */
function thunderbirdAccounts(prefsText) {
  const p = parsePrefs(prefsText);
  const get = (k, d = '') => (p.has(k) ? p.get(k) : d);
  const list = String(get('mail.accountmanager.accounts')).split(',').map((s) => s.trim()).filter(Boolean);
  const result = [];
  for (const acc of list) {
    const server = get(`mail.account.${acc}.server`);
    const type = get(`mail.server.${server}.type`);
    if (type !== 'imap' && type !== 'pop3') continue; // skip "Local Folders", news, RSS
    const identity = String(get(`mail.account.${acc}.identities`)).split(',')[0];
    const email = get(`mail.identity.${identity}.useremail`) || get(`mail.server.${server}.userName`);
    const smtpKey = get(`mail.identity.${identity}.smtpServer`) || String(get('mail.smtpservers')).split(',')[0];
    const socket = Number(get(`mail.server.${server}.socketType`, type === 'imap' ? 3 : 0));
    const trySsl = Number(get(`mail.smtpserver.${smtpKey}.try_ssl`, 0));
    const smtpPort = Number(get(`mail.smtpserver.${smtpKey}.port`, 0)) || (trySsl === 3 ? 465 : 587);
    result.push({
      label: get(`mail.server.${server}.name`) || email,      // account name in the sidebar
      name: get(`mail.identity.${identity}.fullName`),         // sender name
      email,
      username: get(`mail.server.${server}.userName`) || email,
      protocol: type,
      oauth: Number(get(`mail.server.${server}.authMethod`)) === 10,
      incoming: {
        host: get(`mail.server.${server}.hostname`),
        port: Number(get(`mail.server.${server}.port`, 0)) || (type === 'imap' ? (socket === 3 ? 993 : 143) : (socket === 3 ? 995 : 110)),
        secure: socket === 3
      },
      smtp: {
        host: get(`mail.smtpserver.${smtpKey}.hostname`),
        port: smtpPort,
        secure: trySsl === 3 || smtpPort === 465
      }
    });
  }
  return result;
}

module.exports = {
  mboxDate, toMboxEntry, parseMbox, parseEmlx, readImport,
  thunderbirdRoots, findThunderbirdProfiles, parsePrefs, thunderbirdAccounts
};
