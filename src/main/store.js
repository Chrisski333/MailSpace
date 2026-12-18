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
const toolbarLayout = require('../shared/toolbar');
const sendChecks = require('../shared/sendchecks');
const portable = require('./portable');

/** Absolute path of the JSON file holding all non-message data. */
function dataFile() {
  return path.join(app.getPath('userData'), 'mailspace.json');
}

/** Default structure of the data file. */
/**
 * The five standard tags, with Thunderbird's keywords and colours, so that
 * tags set in Thunderbird show up in MailSpace and the other way round.
 */
const DEFAULT_TAGS = [
  { id: 'important', name: '', color: '#ff0000', keyword: '$label1' },
  { id: 'work', name: '', color: '#ff9900', keyword: '$label2' },
  { id: 'personal', name: '', color: '#009900', keyword: '$label3' },
  { id: 'todo', name: '', color: '#3333ff', keyword: '$label4' },
  { id: 'later', name: '', color: '#993399', keyword: '$label5' }
];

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
    // Warn about first contacts from domains that look like known ones (lookalike.js).
    phishingHint: true,
    // Encryption (keystore.js / mailcrypt.js):
    autocrypt: true,          // send the own OpenPGP key in the Autocrypt header, learn others'
    wkdLookup: true,          // look for keys at the recipient's own domain (Web Key Directory)
    certOnlineCheck: true,    // S/MIME: fetch missing intermediates, ask OCSP / revocation lists
    keyserverLookup: false,   // ask keys.openpgp.org (it learns the address: off by default)
    protectSubject: false,    // encrypted messages: "..." as the visible subject
    // Local cache for a fast start, offline reading and full-text search
    // (see cache.js); "offlineDownload" also fetches new messages in the
    // background so they can be read without a connection.
    offlineCache: true,
    // Copies of the cached messages for Spotlight / Windows Search / the
    // desktop search (sysindex.js). Off: the text would lie unencrypted in
    // a folder the system search reads.
    systemSearch: false,
    offlineDownload: true,
    // Collapsed entries of the sidebar: 'a:<accountId>' for an account,
    // 'f:<accountId>:<folderPath>' for a folder with subfolders.
    collapsed: [],
    // Order of the sidebar (see renderer/app.js orderedBlocks): the blocks
    // 'mailboxes', 'tags' and 'a:<accountId>', and the entries of the
    // section "Mailboxes" ('unified', 'scheduled', 'smart:<kind>',
    // 'saved:<id>'). Unknown entries are placed by default rules.
    sidebarOrder: [],
    mailboxOrder: [],
    // Order of the folders inside each account: { accountId: [path, ...] }.
    folderOrder: {},
    // Display (3.1.1): text size, compact message list, reading pane place.
    fontSize: 'normal',
    compactList: false,
    // Contact photos (or initials) in the message list.
    listPhotos: true,
    // Widths of the sidebar and message list, height of the list with the
    // reading pane below it (pixels; dragged by the user, see app.js).
    paneSizes: {},
    readingPane: 'right',
    // Warnings (3.1.2): ask before moving messages to the trash and before
    // deleting them permanently (also "Empty trash"). Each can be switched
    // off on its own, in the settings or with "Don't ask again" in the
    // warning itself.
    confirmTrash: true,
    // "Undo send" (3.1.3): seconds a sent message is held back so it can be
    // taken back; 0 = off (the default: messages go out at once).
    undoSend: 0,
    confirmDelete: true,
    // Newsletter note above messages with List-Unsubscribe (3.1.2): shown at
    // all, and the newsletters/lists it is hidden for for good (keys from
    // unsubscribe.listKey: 'list:<List-Id>' or 'from:<address>').
    newsletterNote: true,
    hiddenLists: [],
    // Senders whose external content is always loaded (lower-case
    // addresses, "Always load external content from this sender").
    remoteSenders: [],
    // Order of the message list: field 'date'|'from'|'subject'|'size',
    // direction 'desc'|'asc', and headings between groups (Today, ...).
    listSort: { field: 'date', dir: 'desc', groups: false },
    // Large attachments: from this size (MB, all attachments together) the
    // composer offers to upload them and send links instead (filelink.js).
    filelinkThreshold: 10,
    checkInterval: 5,         // minutes between automatic mail checks
    // Smart mailboxes (computed from the cache, see cache.js smartList):
    // the fixed ones can be hidden; saved searches are [{ id, name, query }].
    smartMailboxes: true,
    savedSearches: [],
    // Templates (whole messages) and text snippets, see renderer/templates.js:
    // [{ id, kind: 'template'|'snippet', name, subject, html, shortcut }]
    templates: [],
    // Rules (filters) for incoming mail, see rules.js:
    // [{ id, name, enabled, accountId ('' = all accounts), match: 'all'|'any',
    //    conditions: [{ field, op, value }], actions: [{ type, folder? }], stop }]
    rules: [],
    // Blocked senders: addresses ("a@b.example") or domains ("@b.example").
    // Their messages are moved to the trash when they arrive.
    blockedSenders: [],
    // Tags (coloured labels on messages): [{ id, name, color, keyword }].
    // IMAP servers keep the keyword (Thunderbird's $label1…$label5 for its
    // five standard tags), Gmail the name as a label and Outlook/Microsoft
    // 365 the name as a category. The standard tags start without a name;
    // the window gives them one in the user's language (see renderer/tags.js).
    tags: DEFAULT_TAGS.map((x) => ({ ...x })),
    // Format of new messages: 'html' (formatted text, images, tables) or
    // 'text' (plain text only). Each message can still be switched.
    composeFormat: 'html',
    // Languages of the spelling check (Windows and Linux; macOS uses the
    // system's own check and its language setting). Empty: the language of
    // the operating system.
    spellLanguages: [],
    // Read receipts (RFC 8098) requested by senders: 'ask' | 'never' | 'always'
    mdnPolicy: 'ask',
    // Add the addresses one writes to to the address book ("collected").
    collectRecipients: true,
    // Synchronisation of the address book through a mail account
    // (see contacts-sync.js): the account whose mailbox holds the copy.
    contactsSync: { accountId: '' },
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
const MDN_POLICIES = ['ask', 'never', 'always'];
const RULE_FIELDS = ['from', 'to', 'subject', 'any', 'hasAttachments', 'priority'];
const RULE_OPS = ['contains', 'notContains', 'is', 'startsWith', 'endsWith'];
const RULE_ACTIONS = ['move', 'read', 'flag', 'tag', 'delete', 'junk'];
const str = (v, max = 500) => (typeof v === 'string' ? v.slice(0, max) : '');

/** Keep only well-formed rules (see the `rules` setting). */
function cleanRules(rules) {
  if (!Array.isArray(rules)) return [];
  return rules.filter((r) => r && typeof r === 'object').map((r) => ({
    id: validId(r.id) ? r.id : crypto.randomUUID(),
    name: str(r.name, 200),
    enabled: r.enabled !== false,
    accountId: str(r.accountId, 64),
    match: r.match === 'any' ? 'any' : 'all',
    conditions: (Array.isArray(r.conditions) ? r.conditions : [])
      .filter((c) => c && RULE_FIELDS.includes(c.field))
      .map((c) => ({ field: c.field, op: RULE_OPS.includes(c.op) ? c.op : 'contains', value: str(c.value) })),
    actions: (Array.isArray(r.actions) ? r.actions : [])
      .filter((a) => a && RULE_ACTIONS.includes(a.type))
      .map((a) => (a.type === 'move' ? { type: 'move', folder: str(a.folder, 1000) }
        : a.type === 'tag' ? { type: 'tag', tagId: str(a.tagId, 64) } : { type: a.type })),
    stop: !!r.stop
  })).filter((r) => r.conditions.length && r.actions.length);
}

/**
 * Tags: valid id, a name (may be empty for the standard tags until the
 * window names them), a #rrggbb colour and a usable IMAP keyword. Without
 * a stored list (older settings) the standard tags are used.
 */
function cleanTags(tags) {
  if (!Array.isArray(tags)) return DEFAULT_TAGS.map((x) => ({ ...x }));
  const ids = new Set();
  const keywords = new Set();
  const out = [];
  for (const x of tags) {
    if (!x || typeof x !== 'object' || !validId(x.id) || ids.has(x.id)) continue;
    // Keyword: printable ASCII without IMAP specials (see mail.cleanKeyword).
    const keyword = str(x.keyword, 64).replace(/[^\x21-\x7e]|[(){}%*"\\\]]/g, '_');
    if (!keyword || keywords.has(keyword.toLowerCase())) continue;
    ids.add(x.id);
    keywords.add(keyword.toLowerCase());
    out.push({ id: x.id, name: str(x.name, 100).trim(), color: /^#[0-9a-f]{6}$/i.test(x.color) ? x.color.toLowerCase() : '#808080', keyword });
  }
  return out.slice(0, 100);
}

/** Lower-case addresses or "@domain" entries, without duplicates. */
function cleanBlocked(list) {
  if (!Array.isArray(list)) return [];
  const out = list.filter((x) => typeof x === 'string').map((x) => x.trim().toLowerCase())
    .filter((x) => /^[^\s@]*@[^\s@]+\.[^\s@]+$/.test(x));
  return [...new Set(out)];
}

/**
 * Repair settings that would break MailSpace (from an edited file or a
 * restored backup): e.g. an unknown theme makes Electron throw at start.
 */
/**
 * A list of short lower-case strings without repeats (hidden newsletters,
 * trusted senders): at most 5000 entries of at most `max` characters.
 */
function cleanKeys(list, max) {
  const out = new Set();
  for (const x of Array.isArray(list) ? list : []) {
    if (typeof x !== 'string') continue;
    const v = x.trim().toLowerCase();
    if (v && v.length <= max) out.add(v);
  }
  return [...out].slice(-5000);
}

function cleanSettings(settings) {
  if (!THEMES.includes(settings.theme)) settings.theme = 'system';
  if (!Array.isArray(settings.groups)) settings.groups = [];
  settings.groups = settings.groups.filter((g) => g && typeof g.id === 'string' && typeof g.name === 'string');
  if (!Array.isArray(settings.collapsed)) settings.collapsed = [];
  const sort = settings.listSort && typeof settings.listSort === 'object' ? settings.listSort : {};
  settings.listSort = {
    field: ['date', 'from', 'subject', 'size'].includes(sort.field) ? sort.field : 'date',
    dir: sort.dir === 'asc' ? 'asc' : 'desc',
    groups: sort.groups === true
  };
  for (const k of ['sidebarOrder', 'mailboxOrder']) {
    settings[k] = (Array.isArray(settings[k]) ? settings[k] : []).filter((x) => typeof x === 'string' && x.length <= 200).slice(0, 500);
  }
  const folderOrder = settings.folderOrder && typeof settings.folderOrder === 'object' && !Array.isArray(settings.folderOrder) ? settings.folderOrder : {};
  settings.folderOrder = Object.fromEntries(Object.entries(folderOrder)
    .filter(([id, list]) => validId(id) && Array.isArray(list))
    .slice(0, 100)
    .map(([id, list]) => [id, list.filter((x) => typeof x === 'string' && x.length <= 1000).slice(0, 2000)]));
  if (!FONT_SIZES.includes(settings.fontSize)) settings.fontSize = 'normal';
  settings.compactList = settings.compactList === true;
  // Quick filter bar above the message list (shown unless switched off).
  settings.quickFilterBar = settings.quickFilterBar !== false;
  settings.listPhotos = settings.listPhotos !== false;
  settings.phishingHint = settings.phishingHint !== false;
  settings.autocrypt = settings.autocrypt !== false;
  settings.wkdLookup = settings.wkdLookup !== false;
  settings.certOnlineCheck = settings.certOnlineCheck !== false;
  settings.keyserverLookup = settings.keyserverLookup === true;
  settings.protectSubject = settings.protectSubject === true;
  {
    // Pane sizes: whole pixels within sensible limits, unknown keys dropped.
    const p = settings.paneSizes && typeof settings.paneSizes === 'object' ? settings.paneSizes : {};
    const px = (v, min, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= min && n <= max ? n : undefined; };
    settings.paneSizes = Object.fromEntries(Object.entries({ side: px(p.side, 150, 600), list: px(p.list, 220, 1400), listHeight: px(p.listHeight, 100, 1600) })
      .filter(([, v]) => v !== undefined));
  }
  if (!READING_PANES.includes(settings.readingPane)) settings.readingPane = 'right';
  // Warnings and notes are on unless switched off explicitly.
  for (const k of ['confirmTrash', 'confirmDelete', 'newsletterNote']) settings[k] = settings[k] !== false;
  settings.undoSend = UNDO_SEND_SECONDS.includes(Number(settings.undoSend)) ? Number(settings.undoSend) : 0;
  settings.hiddenLists = cleanKeys(settings.hiddenLists, 300);
  settings.remoteSenders = cleanKeys(settings.remoteSenders, 320).filter((a) => /^[^@\s]+@[^@\s]+$/.test(a));
  const interval = Number(settings.checkInterval);
  settings.checkInterval = Number.isFinite(interval) && interval >= 1 ? interval : DEFAULTS.settings.checkInterval;
  if (typeof settings.language !== 'string') settings.language = 'auto';
  if (!settings.oauth || typeof settings.oauth !== 'object') settings.oauth = { ...DEFAULTS.settings.oauth };
  settings.smartMailboxes = settings.smartMailboxes !== false;
  settings.savedSearches = (Array.isArray(settings.savedSearches) ? settings.savedSearches : [])
    .filter((x) => x && typeof x.query === 'string' && x.query.trim())
    .map((x) => ({ id: validId(x.id) ? x.id : crypto.randomUUID(), name: str(x.name, 200) || x.query.slice(0, 200), query: str(x.query) }));
  settings.templates = cleanTemplates(settings.templates);
  settings.rules = cleanRules(settings.rules);
  settings.blockedSenders = cleanBlocked(settings.blockedSenders);
  settings.tags = cleanTags(settings.tags);
  if (!MDN_POLICIES.includes(settings.mdnPolicy)) settings.mdnPolicy = 'ask';
  if (settings.composeFormat !== 'text') settings.composeFormat = 'html';
  const threshold = Number(settings.filelinkThreshold);
  // Megabytes, 1 to 1000 (values outside are moved to the nearest end).
  settings.filelinkThreshold = Number.isFinite(threshold) ? Math.min(1000, Math.max(1, Math.round(threshold))) : 10;
  // Language codes such as "de-DE" or "en-US"; at most a few at once.
  settings.spellLanguages = (Array.isArray(settings.spellLanguages) ? settings.spellLanguages : [])
    .filter((l) => typeof l === 'string' && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(l)).slice(0, 5);
  settings.collectRecipients = settings.collectRecipients !== false;
  // Toolbar of the reading pane: buttons, "More actions", separators (shared/toolbar.js).
  settings.readerToolbar = toolbarLayout.clean(settings.readerToolbar);
  // Warnings before sending (shared/sendchecks.js).
  settings.sendWarnings = sendChecks.settingsOf(settings.sendWarnings);
  if (!settings.contactsSync || typeof settings.contactsSync !== 'object') settings.contactsSync = { accountId: '' };
  return settings;
}

/**
 * Templates and text snippets (renderer/templates.js): at most 500, each
 * with a name, a kind, text up to 2 MB (pictures are data: URLs) and, for
 * snippets, a shortcut without spaces. The HTML is cleaned again whenever
 * the window inserts it.
 */
function cleanTemplates(list) {
  return (Array.isArray(list) ? list : [])
    .filter((x) => x && typeof x === 'object' && typeof x.name === 'string' && x.name.trim())
    .slice(0, 500)
    .map((x) => {
      const kind = x.kind === 'snippet' ? 'snippet' : 'template';
      return {
        id: validId(x.id) ? x.id : crypto.randomUUID(),
        kind,
        name: str(x.name, 200).trim(),
        subject: kind === 'template' ? str(x.subject, 1000) : '',
        html: str(x.html, 2 * 1024 * 1024),
        shortcut: kind === 'snippet' ? str(x.shortcut, 30).replace(/\s+/g, '') : ''
      };
    });
}

/**
 * Normalise the fields of an account that the program relies on: colour
 * (only "#rrggbb") and messages per load (one of the offered choices).
 */
function cleanAccount(record) {
  if ('color' in record && !/^#[0-9a-f]{6}$/i.test(record.color || '')) record.color = '';
  if ('signature' in record) record.signature = str(record.signature, 20000);
  if ('sieve' in record) {
    // Own ManageSieve server for the out-of-office reply (see vacation.js).
    const host = str(record.sieve?.host, 255).trim();
    const port = Number(record.sieve?.port);
    record.sieve = host ? { host, port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 4190 } : null;
  }
  if ('identities' in record) {
    // Additional sender addresses (aliases) with their own name and signature.
    record.identities = (Array.isArray(record.identities) ? record.identities : [])
      .filter((i) => i && typeof i.email === 'string' && /^[^\s@<>]+@[^\s@<>]+$/.test(i.email.trim()))
      .map((i) => ({ id: validId(i.id) ? i.id : crypto.randomUUID(), name: str(i.name, 200), email: i.email.trim(), signature: str(i.signature, 20000) }));
  }
  if ('cleanup' in record) {
    // Days after which trash and junk are emptied automatically (0 = never).
    const days = (v) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n > 0 ? Math.min(n, 3650) : 0; };
    record.cleanup = { trash: days(record.cleanup?.trash), junk: days(record.cleanup?.junk) };
  }
  if ('offlineFolders' in record) {
    // Folders kept completely available offline (point 28): folder paths.
    const list = Array.isArray(record.offlineFolders) ? record.offlineFolders : [];
    record.offlineFolders = [...new Set(list.filter((p) => typeof p === 'string' && p && p.length <= 1000))].slice(0, 200);
  }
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
      ruleSeen: raw.ruleSeen || {},
      mdnDone: raw.mdnDone || {},
      filelinks: Array.isArray(raw.filelinks) ? raw.filelinks : [],
      settings: {
        ...structuredClone(DEFAULTS.settings),
        ...raw.settings,
        oauth: { ...DEFAULTS.settings.oauth, ...(raw.settings?.oauth || {}) }
      }
    };
  } catch {
    cache = { ...structuredClone(DEFAULTS), spamOrigins: {}, ruleSeen: {}, mdnDone: {}, filelinks: [] };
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
 *
 * Portable mode (portable.js): the OS key store belongs to one computer, so
 * secrets are encrypted with the master password instead ("pw1:").
 */
function encryptSecret(plain) {
  if (!plain) return '';
  if (portable.active()) return portable.encrypt(plain);
  if (safeStorage.isEncryptionAvailable()) {
    return 'enc:' + safeStorage.encryptString(plain).toString('base64');
  }
  return 'b64:' + Buffer.from(plain, 'utf8').toString('base64');
}

/**
 * Reverse of {@link encryptSecret}. A secret of the OS key store that
 * cannot be read (portable data used on another computer) gives '' - the
 * account then asks for its password again.
 */
function decryptSecret(stored) {
  if (!stored) return '';
  const [kind, data] = [stored.slice(0, 4), stored.slice(4)];
  if (kind === portable.PREFIX) return portable.decrypt(stored);
  if (kind === 'enc:') {
    try { return safeStorage.decryptString(Buffer.from(data, 'base64')); } catch (err) {
      if (portable.active()) return '';
      throw err;
    }
  }
  if (kind === 'b64:') return Buffer.from(data, 'base64').toString('utf8');
  return '';
}

/** Forget the loaded data (after portable.js rewrote the file). */
function reload() { cache = null; }

/** Is a secret stored with the OS key store that cannot be used here? */
const isEncryptionAvailable = () => portable.active() ? portable.hasPassword() : safeStorage.isEncryptionAvailable();

/* ------------------------------------------------------------------ */
/* Services for large attachments (see filelink.js)                    */
/* ------------------------------------------------------------------ */

/** Kinds of services for large attachments. */
const FILELINK_TYPES = ['nextcloud', 'webdav', 'onedrive', 'gdrive'];

/**
 * The services without their secrets (password or refresh token) - safe
 * to hand to the renderer: [{ id, type, name, url, user, folder, publicUrl, email, hasSecret }].
 */
function listFilelinks() {
  return load().filelinks.map(({ secret, ...rest }) => ({ ...rest, hasSecret: !!secret }));
}

/** One service with its secret (decrypted), for the main process only. */
function getFilelink(id) {
  const f = load().filelinks.find((x) => x.id === id);
  if (!f) throw Object.assign(new Error('Unknown service for large attachments.'), { code: 'FILELINK_UNKNOWN' });
  return { ...f, secret: decryptSecret(f.secret) };
}

/**
 * Create or change a service. `secret` (password / refresh token) is
 * encrypted; left out, the stored one stays.
 */
function saveFilelink(f) {
  const data = load();
  if (f.id != null && !validId(f.id)) throw new Error('Invalid id');
  if (!FILELINK_TYPES.includes(f.type)) throw new Error('Unknown kind of service');
  const id = f.id || crypto.randomUUID();
  const existing = data.filelinks.find((x) => x.id === id);
  // Only encrypted connections (plain http only to this computer itself).
  const httpsUrl = (u) => {
    const v = str(u, 1000).trim().replace(/\/+$/, '');
    return /^https:\/\//i.test(v) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(v) ? v : '';
  };
  const record = {
    id, type: f.type,
    name: str(f.name, 100).trim() || f.type,
    url: httpsUrl(f.url),
    publicUrl: httpsUrl(f.publicUrl),
    user: str(f.user, 200).trim(),
    folder: str(f.folder, 200).trim().replace(/^\/+|\/+$/g, '') || 'MailSpace',
    email: str(f.email, 200).trim(),
    secret: f.secret !== undefined ? encryptSecret(f.secret) : existing?.secret || ''
  };
  if (existing) Object.assign(existing, record); else data.filelinks.push(record);
  save();
  return id;
}

function deleteFilelink(id) {
  const data = load();
  data.filelinks = data.filelinks.filter((x) => x.id !== id);
  save();
}

/** Return the accounts without secrets - safe to hand to the renderer. */
function listAccounts() {
  return load().accounts.map(({ secret, contactsToken, ...rest }) => ({ ...rest, hasSecret: !!secret }));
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
 * Two-way synchronisation of the address book with the account's own
 * address book (contacts-remote.js, point 31). The link record holds the
 * kind ('google' | 'microsoft' | 'carddav'), the CardDAV address book and
 * the result of the last run; a Google / Microsoft refresh token for
 * writing contacts is kept encrypted beside it (contactsToken) and never
 * reaches the window.
 * @returns {null | { kind, book, lastSync, lastError, stats, token }}
 */
function getContactsLink(id) {
  const acc = load().accounts.find((a) => a.id === id);
  if (!acc?.contactsLink) return null;
  return { ...acc.contactsLink, token: decryptSecret(acc.contactsToken) };
}

/** Create, change (fields given are replaced) or remove (null) the link. */
function setContactsLink(id, link) {
  const acc = load().accounts.find((a) => a.id === id);
  if (!acc) throw new Error('Unknown account');
  if (!link) {
    delete acc.contactsLink;
    delete acc.contactsToken;
  } else {
    const { token, ...rest } = link;
    const next = { ...(acc.contactsLink || {}), ...rest };
    acc.contactsLink = {
      kind: ['google', 'microsoft', 'carddav'].includes(next.kind) ? next.kind : 'carddav',
      book: /^https:\/\//i.test(next.book || '') ? str(next.book, 2000) : '',
      lastSync: str(next.lastSync, 40),
      lastError: str(next.lastError, 500),
      stats: next.stats && typeof next.stats === 'object'
        ? Object.fromEntries(['pulled', 'pushed', 'deleted', 'conflicts'].map((k) => [k, Math.max(0, Number(next.stats[k]) || 0)]))
        : null
    };
    if (token !== undefined) acc.contactsToken = encryptSecret(token);
  }
  save();
  return true;
}

/**
 * Keep a folder completely available offline, or not (point 28).
 * @returns {string[]} the account's offline folders afterwards
 */
function setOfflineFolder(accountId, folder, on) {
  const acc = load().accounts.find((a) => a.id === accountId);
  if (!acc) throw Object.assign(new Error('Unknown account'), { code: 'NOT_FOUND' });
  const list = new Set(acc.offlineFolders || []);
  if (on) list.add(String(folder)); else list.delete(String(folder));
  acc.offlineFolders = [...list];
  cleanAccount(acc);
  save();
  return acc.offlineFolders;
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

/** Text sizes and places of the reading pane (see the display settings). */
const FONT_SIZES = ['small', 'normal', 'large', 'larger'];
const READING_PANES = ['right', 'bottom', 'off'];
/** Choices for "Undo send" in seconds (0 = off). */
const UNDO_SEND_SECONDS = [0, 5, 10, 20, 30];

/** Remove an account and its cached data. */
function deleteAccount(id) {
  const data = load();
  data.accounts = data.accounts.filter((a) => a.id !== id);
  delete data.spamOrigins[id];
  delete data.ruleSeen[id];
  delete data.mdnDone[id];
  data.settings.collapsed = (data.settings.collapsed || []).filter((k) => !k.startsWith(`a:${id}`) && !k.startsWith(`f:${id}:`));
  data.settings.sidebarOrder = (data.settings.sidebarOrder || []).filter((k) => k !== `a:${id}`);
  if (data.settings.folderOrder) delete data.settings.folderOrder[id];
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

/* ------------------------------------------------------------------ */
/* Messages already handled by the rules / read receipts               */
/* ------------------------------------------------------------------ */

/** Remembered keys per account (the newest are kept). */
const SEEN_MAX = 5000;

/**
 * Keys ("folder|uid" or Message-IDs) of messages the rules have looked at
 * already, so that a rule never runs twice on the same message.
 * @returns {Set<string>|null} null when the account was never checked
 */
function getRuleSeen(accountId) {
  const list = load().ruleSeen[accountId];
  return Array.isArray(list) ? new Set(list) : null;
}

function addRuleSeen(accountId, keys) {
  const data = load();
  const list = (data.ruleSeen[accountId] || []).concat(keys);
  data.ruleSeen[accountId] = [...new Set(list)].slice(-SEEN_MAX);
  save();
}

/** Was the read receipt of this message answered (sent or refused)? */
function mdnHandled(accountId, messageId) {
  return !!messageId && (load().mdnDone[accountId] || []).includes(messageId);
}

function setMdnHandled(accountId, messageId) {
  if (!messageId) return;
  const data = load();
  const list = (data.mdnDone[accountId] || []).filter((x) => x !== messageId);
  list.push(messageId);
  data.mdnDone[accountId] = list.slice(-SEEN_MAX);
  save();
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
    // Without secrets and without the contact links (their tokens and state belong to this computer).
    accounts: data.accounts.map(({ secret, hasSecret, contactsToken, contactsLink, ...rest }) => structuredClone(rest))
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
  setOfflineFolder,
  exportBackup, importBackup,
  listAccounts, getAccount, saveAccount, deleteAccount, getContactsLink, setContactsLink, setAccountGroups, reorderAccounts,
  getSettings, saveSettings, rememberSpamOrigin, takeSpamOrigin, validId,
  listFilelinks, getFilelink, saveFilelink, deleteFilelink, FILELINK_TYPES,
  getRuleSeen, addRuleSeen, mdnHandled, setMdnHandled, cleanRules, cleanBlocked, cleanTags, DEFAULT_TAGS,
  // Also used by keystore.js for the secret keys of OpenPGP and S/MIME.
  encryptSecret, decryptSecret, reload,
  // Portable mode without a master password counts as "not encrypted"
  // (the window shows the same warning as for a Linux without key ring).
  isEncryptionAvailable
};
