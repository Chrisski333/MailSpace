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
    checkInterval: 5,         // minutes between automatic mail checks
    // OAuth2 client registrations. Left empty on purpose: every user or
    // distributor registers their own application (see README).
    oauth: {
      googleClientId: '',
      googleClientSecret: '',
      microsoftClientId: ''
    }
  }
};

let cache = null;

/** Load (and memoise) the data file, merging in defaults. */
function load() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile(), 'utf8'));
    cache = {
      accounts: raw.accounts || [],
      settings: {
        ...structuredClone(DEFAULTS.settings),
        ...raw.settings,
        oauth: { ...DEFAULTS.settings.oauth, ...(raw.settings?.oauth || {}) }
      }
    };
  } catch {
    cache = structuredClone(DEFAULTS);
  }
  migrate(cache);
  // Environment variables may override OAuth client ids (useful for builds).
  const o = cache.settings.oauth;
  o.googleClientId ||= process.env.MAILSPACE_GOOGLE_CLIENT_ID || '';
  o.googleClientSecret ||= process.env.MAILSPACE_GOOGLE_CLIENT_SECRET || '';
  o.microsoftClientId ||= process.env.MAILSPACE_MS_CLIENT_ID || '';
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
  const id = account.id || crypto.randomUUID();
  const existing = data.accounts.find((a) => a.id === id);
  const record = { ...existing, ...account, id };
  if (account.secret !== undefined) record.secret = encryptSecret(account.secret);
  else if (existing) record.secret = existing.secret;
  delete record.hasSecret;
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
  save();
}

function getSettings() { return load().settings; }

function saveSettings(settings) {
  const data = load();
  data.settings = { ...data.settings, ...settings };
  save();
  return data.settings;
}

module.exports = {
  listAccounts, getAccount, saveAccount, deleteAccount, setAccountGroups, reorderAccounts,
  getSettings, saveSettings, encryptSecret, decryptSecret,
  isEncryptionAvailable: () => safeStorage.isEncryptionAvailable()
};
