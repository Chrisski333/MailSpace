'use strict';
/**
 * Persistent storage for account configuration and application settings.
 *
 * Everything is kept in the per-user application data directory
 * (app.getPath('userData')) - never inside the program or the repository.
 * Secrets (passwords, OAuth refresh tokens) are encrypted with Electron's
 * `safeStorage`, which uses the OS keychain (macOS Keychain, Windows DPAPI,
 * libsecret/kwallet on Linux).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { app, safeStorage } = require('electron');
const { PAGE_SIZES, DEFAULT_PAGE_SIZE } = require('./backends/paging');

/** Absolute path of the JSON file holding all non-message data. */
function dataFile() {
  return path.join(app.getPath('userData'), 'mailspace.json');
}

/** Default structure of the data file. */
const DEFAULTS = {
  accounts: [],
  settings: {
    language: 'auto',         // 'auto' (follow the OS) or a code from i18n.js
    theme: 'system',          // 'system' | 'light' | 'dark'
    autoUpdate: true,         // look for new versions automatically
    // Account groups such as "Private", "Work" or "University":
    // [{ id, name }]. Each account refers to at most one group through its
    // `groupId`; every group automatically has its own unified inbox.
    groups: [],
    activeGroup: 'all',       // group shown in the sidebar ('all' = all accounts)
    loadRemoteImages: false,  // privacy: block tracking pixels by default
    // Remove tracking pixels and tracking parameters of links even when
    // remote images are loaded (see renderer/render.js).
    trackingProtection: true,
    // Local cache for a fast start, offline reading and full-text search
    // (see cache.js); "offlineDownload" also fetches new messages in the
    // background so they can be read without a connection.
    offlineCache: true,
    offlineDownload: true,
    // Collapsed entries of the sidebar: 'a:<accountId>' for an account,
    // 'f:<accountId>:<folderPath>' for a folder with subfolders.
    collapsed: [],
    checkInterval: 5,         // minutes between automatic mail checks
    // Own OAuth2 client registrations (optional). Release builds contain
    // built-in ids (see oauth.js); ids entered here take precedence.
    oauth: {
      googleClientId: '',
      googleClientSecret: '',
      microsoftClientId: ''
    }
  }
};

let cache = null;

/**
 * Account ids become folder names (POP3 store, see backends/local.js), so
 * only UUID-like ids are accepted: an id such as "../.." in a restored
 * backup must never point outside the user data folder.
 */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const validId = (id) => typeof id === 'string' && ID_PATTERN.test(id);

const THEMES = ['system', 'light', 'dark'];

/**
 * Repair settings that would break MailSpace (from an edited file or a
 * restored backup): e.g. an unknown theme makes Electron throw at start.
 */
function cleanSettings(settings) {
  if (!THEMES.includes(settings.theme)) settings.theme = 'system';
  if (!Array.isArray(settings.groups)) settings.groups = [];
  settings.groups = settings.groups.filter((g) => g && typeof g.id === 'string' && typeof g.name === 'string');
  if (!Array.isArray(settings.collapsed)) settings.collapsed = [];
  const interval = Number(settings.checkInterval);
  settings.checkInterval = Number.isFinite(interval) && interval >= 1 ? interval : DEFAULTS.settings.checkInterval;
  if (typeof settings.language !== 'string') settings.language = 'auto';
  if (!settings.oauth || typeof settings.oauth !== 'object') settings.oauth = { ...DEFAULTS.settings.oauth };
  return settings;
}

/**
 * Normalise the fields of an account that the program relies on: colour
 * (only "#rrggbb") and messages per load (one of the offered choices).
 */
function cleanAccount(record) {
  if ('color' in record && !/^#[0-9a-f]{6}$/i.test(record.color || '')) record.color = '';
  if ('pageSize' in record) {
    const size = record.pageSize === 'all' ? 'all' : Number(record.pageSize);
    record.pageSize = PAGE_SIZES.includes(size) ? size : DEFAULT_PAGE_SIZE;
  }
  return record;
}

/** Load (and memoise) the data file, merging in defaults. */
function load() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile(), 'utf8'));
    cache = {
      accounts: raw.accounts || [],
      spamOrigins: raw.spamOrigins || {},
      settings: {
        ...structuredClone(DEFAULTS.settings),
        ...raw.settings,
        oauth: { ...DEFAULTS.settings.oauth, ...(raw.settings?.oauth || {}) }
      }
    };
  } catch {
    cache = { ...structuredClone(DEFAULTS), spamOrigins: {} };
  }
  migrate(cache);
  cleanSettings(cache.settings);
  return cache;
}

/**
 * Upgrade data written by older versions.
 * 1.1.0 had freely defined "unified inboxes"; 1.1.1 replaces them with
 * account groups. Every unified inbox that did not simply contain all
 * accounts becomes a group; an account joins the first group it was in.
 */
function migrate(data) {
  const old = data.settings.unifiedInboxes;
  if (!Array.isArray(old)) return;
  for (const u of old) {
    if (u.all || !u.accountIds?.length) continue;
    const group = { id: u.id, name: u.name };
    data.settings.groups.push(group);
    for (const acc of data.accounts) {
      if (!acc.groupId && u.accountIds.includes(acc.id)) acc.groupId = group.id;
    }
  }
  delete data.settings.unifiedInboxes;
}

/** Write the data file atomically (write temp file, then rename). */
function save() {
  const file = dataFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Encrypt a secret for storage. Falls back to base64 with a marker when the
 * OS offers no encryption backend (e.g. a bare Linux session without a
 * keyring); the UI warns about this situation.
 */
function encryptSecret(plain) {
  if (!plain) return '';
  if (safeStorage.isEncryptionAvailable()) {
    return 'enc:' + safeStorage.encryptString(plain).toString('base64');
  }
  return 'b64:' + Buffer.from(plain, 'utf8').toString('base64');
}

/** Reverse of {@link encryptSecret}. */
function decryptSecret(stored) {
  if (!stored) return '';
  const [kind, data] = [stored.slice(0, 4), stored.slice(4)];
  if (kind === 'enc:') return safeStorage.decryptString(Buffer.from(data, 'base64'));
  if (kind === 'b64:') return Buffer.from(data, 'base64').toString('utf8');
  return '';
}

/** Return the accounts without secrets - safe to hand to the renderer. */
function listAccounts() {
  return load().accounts.map(({ secret, ...rest }) => ({ ...rest, hasSecret: !!secret }));
}

/** Return a full account including its decrypted secret (main process only). */
function getAccount(id) {
  const acc = load().accounts.find((a) => a.id === id);
  if (!acc) throw new Error('Unknown account');
  return { ...acc, secret: decryptSecret(acc.secret) };
}

/**
 * Create or update an account. `secret` is either a password or, for OAuth2
 * accounts, a JSON string containing the refresh token.
 */
function saveAccount(account) {
  const data = load();
  if (account.id != null && !validId(account.id)) throw new Error('Invalid account id');
  const id = account.id || crypto.randomUUID();
  const existing = data.accounts.find((a) => a.id === id);
  const record = { ...existing, ...account, id };
  if (account.secret !== undefined) record.secret = encryptSecret(account.secret);
  else if (existing) record.secret = existing.secret;
  delete record.hasSecret;
  cleanAccount(record);
  if (existing) Object.assign(existing, record);
  else data.accounts.push(record);
  save();
  return id;
}

/**
 * Assign accounts to groups in one step.
 * @param {Object<string, string|null>} mapping accountId -> groupId (or null)
 */
function setAccountGroups(mapping) {
  for (const acc of load().accounts) {
    if (acc.id in mapping) acc.groupId = mapping[acc.id] || null;
  }
  save();
}

/**
 * Store a new account order (as chosen by drag and drop in the sidebar).
 * Ids that are missing from the list keep their relative position at the end.
 * @param {string[]} ids account ids in the new order
 */
function reorderAccounts(ids) {
  const data = load();
  const rank = new Map(ids.map((id, i) => [id, i]));
  data.accounts.sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
  save();
}

/** Remove an account and its cached data. */
function deleteAccount(id) {
  const data = load();
  data.accounts = data.accounts.filter((a) => a.id !== id);
  delete data.spamOrigins[id];
  data.settings.collapsed = (data.settings.collapsed || []).filter((k) => !k.startsWith(`a:${id}`) && !k.startsWith(`f:${id}:`));
  save();
}

/* ------------------------------------------------------------------ */
/* Where messages marked as spam came from                             */
/* ------------------------------------------------------------------ */

/** Entries older than this are forgotten (the message is long gone). */
const SPAM_ORIGIN_DAYS = 180;
/** At most this many entries per account. */
const SPAM_ORIGIN_MAX = 2000;

/**
 * Remember the folder a message was in before it was marked as spam, so
 * that "Not spam" can move it back there. Keyed by Message-ID, because
 * the uid changes when the message is moved.
 */
function rememberSpamOrigin(accountId, messageId, folder) {
  if (!messageId) return;
  const data = load();
  const map = data.spamOrigins[accountId] ||= {};
  map[messageId] = { folder, at: Date.now() };
  const limit = Date.now() - SPAM_ORIGIN_DAYS * 86400000;
  const entries = Object.entries(map).filter(([, v]) => v.at >= limit).sort((a, b) => b[1].at - a[1].at).slice(0, SPAM_ORIGIN_MAX);
  data.spamOrigins[accountId] = Object.fromEntries(entries);
  save();
}

/** Folder a message came from (and forget it), or null. */
function takeSpamOrigin(accountId, messageId) {
  const data = load();
  const entry = messageId ? data.spamOrigins[accountId]?.[messageId] : null;
  if (!entry) return null;
  delete data.spamOrigins[accountId][messageId];
  save();
  return entry.folder;
}

function getSettings() { return load().settings; }

function saveSettings(settings) {
  const data = load();
  data.settings = cleanSettings({ ...data.settings, ...settings });
  save();
  return data.settings;
}

/* ------------------------------------------------------------------ */
/* Backup and restore                                                  */
/* ------------------------------------------------------------------ */

/** Identifies MailSpace backup files. */
const BACKUP_FORMAT = 'mailspace-backup';

/**
 * Settings and accounts as a portable object, e.g. for a new computer.
 * Contains NO passwords, tokens or other secrets: `secret` is dropped from
 * every account and the Google client "secret" from the settings. After a
 * restore, each account needs its password or a new sign-in once.
 * @param {string} version program version written into the file
 */
function exportBackup(version) {
  const data = load();
  const settings = structuredClone(data.settings);
  if (settings.oauth) settings.oauth.googleClientSecret = '';
  return {
    format: BACKUP_FORMAT,
    version: 1,
    app: version,
    created: new Date().toISOString(),
    settings,
    accounts: data.accounts.map(({ secret, hasSecret, ...rest }) => structuredClone(rest))
  };
}

/**
 * Restore a backup created by {@link exportBackup}.
 *  - Settings are taken over; the own Google client secret stays as it is.
 *  - Accounts are added unless an account with the same id or the same
 *    address and incoming server exists already. They keep their ids, so
 *    group memberships stay intact. Secrets are never part of a backup.
 * @returns {{accounts:number, skipped:number}}
 */
function importBackup(backup) {
  if (!backup || backup.format !== BACKUP_FORMAT || !Array.isArray(backup.accounts) || typeof backup.settings !== 'object') {
    throw Object.assign(new Error('This file is not a MailSpace backup.'), { code: 'NO_BACKUP' });
  }
  const data = load();
  const keep = data.settings.oauth?.googleClientSecret || '';
  data.settings = {
    ...structuredClone(DEFAULTS.settings),
    ...data.settings,
    ...backup.settings,
    oauth: { ...DEFAULTS.settings.oauth, ...data.settings.oauth, ...(backup.settings.oauth || {}) }
  };
  if (!backup.settings.oauth?.googleClientSecret) data.settings.oauth.googleClientSecret = keep;
  cleanSettings(data.settings);
  const key = (a) => `${a.email}|${a.incoming?.host || ''}|${a.api || ''}`.toLowerCase();
  const ids = new Set(data.accounts.map((a) => a.id));
  const known = new Set(data.accounts.map(key));
  let accounts = 0;
  let skipped = 0;
  for (const raw of backup.accounts) {
    if (!raw || typeof raw !== 'object' || !raw.email) { skipped++; continue; }
    const { secret, hasSecret, ...acc } = raw;
    // The id names the account's local folder: only safe ids are taken over.
    if (!validId(acc.id) || ids.has(acc.id) || known.has(key(acc))) { skipped++; continue; }
    data.accounts.push(cleanAccount({ ...acc, secret: '', restored: true }));
    ids.add(acc.id);
    known.add(key(acc));
    accounts++;
  }
  // Groups that no longer exist are removed from the accounts.
  const groups = new Set((data.settings.groups || []).map((g) => g.id));
  for (const a of data.accounts) if (a.groupId && !groups.has(a.groupId)) a.groupId = null;
  save();
  return { accounts, skipped };
}

module.exports = {
  exportBackup, importBackup,
  listAccounts, getAccount, saveAccount, deleteAccount, setAccountGroups, reorderAccounts,
  getSettings, saveSettings, rememberSpamOrigin, takeSpamOrigin, validId,
  isEncryptionAvailable: () => safeStorage.isEncryptionAvailable()
};
