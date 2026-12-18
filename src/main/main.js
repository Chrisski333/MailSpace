'use strict';
/**
 * MailSpace - Electron main process.
 *
 * Responsibilities:
 *  - create the application window with a hardened configuration
 *    (context isolation, sandbox, no Node.js in the renderer),
 *  - expose a small, explicit IPC API to the renderer (see preload.js),
 *    answered only for MailSpace's own pages (ownPage()),
 *  - delegate all mail work to mail.js and all storage to store.js;
 *    mail.js has the work done in background processes (workers/host.js:
 *    one per account, plus cache, search and import/export),
 *  - run the background services: IMAP IDLE push (watcher.js), "send later"
 *    and snooze (scheduler.js), tray icon and unread badge (tray.js),
 *  - act as the system's mail program for mailto: links (mailto.js).
 */
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, Menu, Notification, clipboard, session, protocol, nativeImage } = require('electron');
const portable = require('./portable');
const portableWindow = require('./portable-window');
// Portable mode (portable.js): a folder "MailSpace-data" next to the program
// holds all data. Decided before anything reads app.getPath('userData')
// (also before the single-instance lock, which lives in that folder).
portableWindow.rememberDefault();
portable.setup(app);
const store = require('./store');
const mail = require('./mail');
const oauth = require('./oauth');
const { PROVIDERS, guessProvider } = require('./providers');
const i18n = require('../shared/i18n');
const updater = require('./updater');
const watcher = require('./watcher');
const scheduler = require('./scheduler');
const tray = require('./tray');
const host = require('./workers/host');
const { parseMailto, fromArgv } = require('./mailto');
const { safeFileName } = require('./filenames');
const { menuTemplate, contextMenuTemplate } = require('./menu');
const contacts = require('./contacts');
const vcard = require('./vcard');
const contactsCsv = require('./contacts-csv');
const sources = require('./contacts-sources');
const contactsSync = require('./contacts-sync');
const contactsRemote = require('./contacts-remote');
const jmap = require('./backends/jmap');
const bodyview = require('./bodyview');
const preview = require('./preview');
const vacation = require('./vacation');
const filelink = require('./filelink');
const sysindex = require('./sysindex');
const autoconfig = require('./autoconfig');

/**
 * Contact photos are stored small (contacts.js MAX_PHOTO): larger pictures
 * (imported vCards, photos of Google/Microsoft, a chosen file) are scaled
 * to at most PHOTO_SIZE pixels and stored as JPEG.
 */
const PHOTO_SIZE = 160;
function shrinkPhoto(dataUrl) {
  const img = nativeImage.createFromDataURL(dataUrl);
  if (img.isEmpty()) return '';
  const { width, height } = img.getSize();
  const scale = Math.min(1, PHOTO_SIZE / Math.max(width, height));
  const small = scale < 1 ? img.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'best' }) : img;
  return `data:image/jpeg;base64,${small.toJPEG(85).toString('base64')}`;
}
contacts.setPhotoShrinker(shrinkPhoto);

// Message bodies are served through mailspace-view:// (see bodyview.js);
// the scheme has to be registered before the app is ready.
bodyview.registerScheme(protocol);

/** Translation function for native UI, following the UI language. */
function translator() {
  return i18n.translator(i18n.resolveLanguage(store.getSettings().language, app.getLocale()));
}

/**
 * Main windows (index.html). MailSpace can show several, each with its own
 * folder, selection and search (File → New Window, or "Open in new window"
 * on a folder). `mainWindow` is the one used last: menu commands,
 * mailto: links and dialogs go there; news (new mail, settings changed
 * elsewhere, updates) goes to all of them.
 */
const mainWindows = new Set();
let mainWindow = null;
/** mailto: link received before the window was ready. */
let pendingMailto = null;

/** Temporary folder for attachment previews and reopened drafts. */
const tempDir = path.join(os.tmpdir(), `mailspace-${process.pid}`);

/** Send an event to every main window. */
const toWindow = (channel, ...args) => {
  for (const w of mainWindows) if (!w.isDestroyed()) w.webContents.send(channel, ...args);
};
/** Send a command to the main window used last (menu, mailto:, …). */
const toMainWindow = (channel, ...args) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, ...args);
};
/** Tell the other main windows that something they show has changed. */
const toOtherWindows = (sender, channel, ...args) => {
  for (const w of mainWindows) if (!w.isDestroyed() && w.webContents !== sender) w.webContents.send(channel, ...args);
};

/**
 * Create a main window.
 * @param {object} [view] what the window shows first, e.g.
 *        { type: 'folder', accountId, folder } (default: the start view)
 */
function createWindow(view = null) {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 560,
    title: 'MailSpace',
    icon: path.join(__dirname, '..', 'renderer', 'icon.png'),
    // Apple-Mail-like unified title bar on macOS.
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true
    }
  });

  mainWindows.add(win);
  mainWindow = win;
  // Further windows open a little offset, so they do not hide the first.
  if (mainWindows.size > 1) {
    const [x, y] = win.getPosition();
    win.setPosition(x + 30 * (mainWindows.size - 1), y + 30 * (mainWindows.size - 1));
  }
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'), view ? { query: { view: JSON.stringify(view) } } : undefined);

  // Never navigate the app window away; open web links in the browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    openLink(url, win);
    return { action: 'deny' };
  });
  // The window never navigates itself (not even to another local file):
  // links are passed to openLink (browser, composer or warning).
  win.webContents.on('will-navigate', (e, url) => { e.preventDefault(); openLink(url, win); });
  forwardLinkHover(win);

  win.on('focus', () => { mainWindow = win; });
  // "Keep running in the tray": closing the last main window only hides
  // it; further windows close.
  win.on('close', (e) => {
    if (!app.isQuitting && mainWindows.size === 1 && store.getSettings().closeToTray && tray.hasTray()) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => {
    mainWindows.delete(win);
    if (mainWindow === win) mainWindow = [...mainWindows].pop() || null;
  });
  return win;
}

/* ------------------------------------------------------------------ */
/* Two-way contact synchronisation (point 31, see contacts-remote.js)  */
/* ------------------------------------------------------------------ */

/** Access tokens for the address books, keyed by account id (memory only). */
const linkTokens = new Map();
/** The synchronisation that is running (they never overlap). */
let linksRunning = null;
/** Timer of the synchronisation shortly after a change in the address book. */
let linksSoon = null;

/** The adapter (see contacts-remote.js) for a linked account. */
async function contactLinkAdapter(accountId, link) {
  if (link.kind === 'carddav') {
    const account = store.getAccount(accountId);
    return contactsRemote.cardDav(link.book, { user: account.username || account.email, pass: account.secret });
  }
  let cached = linkTokens.get(accountId);
  if (!cached || cached.expires < Date.now()) {
    if (!link.token) throw Object.assign(new Error('Please link the address book again.'), { code: 'CONTACTS_AUTH' });
    const scope = link.kind === 'google' ? contactsRemote.GOOGLE_RW_SCOPE : contactsRemote.MICROSOFT_RW_SCOPE;
    let tokens;
    try {
      tokens = await oauth.refreshWith(link.kind, link.token, scope);
    } catch (err) {
      // invalid_grant & co.: the permission was withdrawn or has expired.
      if (/invalid_grant|unauthorized|consent/i.test(String(err.message))) throw Object.assign(err, { code: 'CONTACTS_AUTH' });
      throw err;
    }
    // Microsoft rotates refresh tokens: keep the new one.
    if (tokens.refreshToken && tokens.refreshToken !== link.token) store.setContactsLink(accountId, { token: tokens.refreshToken });
    cached = { accessToken: tokens.accessToken, expires: tokens.expires };
    linkTokens.set(accountId, cached);
  }
  const token = () => cached.accessToken;
  return link.kind === 'google' ? contactsRemote.google(token) : contactsRemote.microsoft(token);
}

/**
 * Synchronise one linked account and remember the outcome (shown in the
 * address book). `rethrow`: errors go to the caller (user action) instead
 * of only being remembered (background).
 */
async function syncContactLink(accountId, rethrow = false) {
  const link = store.getContactsLink(accountId);
  if (!link) return null;
  try {
    const stats = await contactsRemote.syncLink(accountId, await contactLinkAdapter(accountId, link));
    store.setContactsLink(accountId, { lastSync: new Date().toISOString(), lastError: '', stats });
    if (stats.pulled || stats.deleted) toWindow('contacts:changed');
    return stats;
  } catch (err) {
    if (err.code === 'CONTACTS_AUTH') linkTokens.delete(accountId);
    store.setContactsLink(accountId, { lastError: err.code || String(err.message || err).slice(0, 300) });
    if (rethrow) throw err;
    return null;
  } finally {
    toWindow('contacts:links');
  }
}

/** All linked accounts, one after the other; never two runs at a time. */
function syncContactLinks(rethrow = false) {
  if (linksRunning) return linksRunning;
  linksRunning = (async () => {
    const total = { pulled: 0, pushed: 0, deleted: 0, conflicts: 0, accounts: 0, errors: 0 };
    for (const a of store.listAccounts().filter((x) => x.contactsLink)) {
      try {
        const stats = await syncContactLink(a.id, rethrow);
        if (!stats) { total.errors++; continue; }
        total.accounts++;
        for (const k of ['pulled', 'pushed', 'deleted', 'conflicts']) total[k] += stats[k];
      } catch (err) {
        // A user action shows the first error, the others are remembered.
        if (rethrow) throw err;
      }
    }
    return total;
  })().finally(() => { linksRunning = null; });
  return linksRunning;
}

/** After a change in the address book: synchronise a little later. */
function syncContactLinksSoon() {
  clearTimeout(linksSoon);
  linksSoon = setTimeout(() => {
    if (store.listAccounts().some((a) => a.contactsLink)) syncContactLinks().catch(() => {});
  }, 15 * 1000);
}

/** IPC calls whose changes the other main windows have to show. */
const CHANGES_SETTINGS = new Set(['settings:save', 'accounts:save', 'accounts:delete', 'accounts:setGroups', 'accounts:reorder',
  'accounts:importThunderbird', 'backup:import', 'masked:create', 'masked:setState', 'spell:set', 'mail:createFolder', 'mail:renameFolder', 'mail:deleteFolder', 'pst:import', 'mail:setOfflineFolder']);
const CHANGES_CONTACTS = new Set(['contacts:save', 'contacts:delete', 'contacts:add', 'contacts:import', 'contacts:fromAccount', 'contacts:sync', 'contacts:merge',
  'contacts:link', 'contacts:unlink', 'contacts:syncLinks']);
/** Contact channels that synchronise themselves (no extra run afterwards). */
const LINK_CHANNELS = new Set(['contacts:link', 'contacts:unlink', 'contacts:syncLinks']);
const CHANGES_MAIL = new Set(['mail:flags', 'mail:tags', 'mail:move', 'mail:delete', 'mail:spam', 'mail:notSpam', 'mail:restore',
  'mail:importMessages', 'mail:importDropped', 'rules:apply', 'mail:cleanup', 'mail:emptyTrash']);

/** Notes closed until the program restarts (see notices.js). */
const hiddenNotes = new Set();

/** Open the composer for a mailto: link (now or as soon as the window is ready). */
function openMailto(url) {
  const fields = parseMailto(url);
  if (!fields) return;
  if (mainWindow && !mainWindow.webContents.isLoading()) {
    tray.showWindow();
    toMainWindow('mailto', fields);
  } else {
    pendingMailto = fields;
  }
}

/** Is MailSpace the system's handler for mailto: links? */
function isDefaultMail() {
  try { return app.isDefaultProtocolClient('mailto'); } catch { return false; }
}

/** Register MailSpace as handler for mailto: links. */
function setDefaultMail() {
  // In development the app runs as "electron <path>"; pass the path along.
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('mailto', process.execPath, [path.resolve(process.argv[1])]);
  } else {
    app.setAsDefaultProtocolClient('mailto');
  }
  const ok = isDefaultMail();
  // Windows 10/11 let only the user choose default apps: open the settings page.
  if (!ok && process.platform === 'win32') shell.openExternal('ms-settings:defaultapps');
  return ok;
}

/**
 * Dialog with the diagnostics of a failed Microsoft sign-in and a button
 * that copies them to the clipboard.
 */
async function showSignInDiagnostics(err, api) {
  const t = translator();
  const text = [
    `MailSpace ${app.getVersion()} – ${process.platform} ${process.arch} – Electron ${process.versions.electron}`,
    `Microsoft sign-in, connection: ${api === 'graph' ? 'Microsoft Graph API' : 'IMAP/SMTP'}`,
    err.detail
  ].join('\n');
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'error',
    message: t('signInPageError', { detail: err.message }),
    detail: text,
    buttons: [t('copyDetails'), t('ok')],
    defaultId: 0,
    cancelId: 1
  });
  if (response === 0) clipboard.writeText(text);
}

/** Folder of MailSpace's own pages (index.html, message.html). */
const RENDERER_DIR = path.join(__dirname, '..', 'renderer');
const OWN_PAGES = new Set(['index.html', 'message.html']);

/**
 * Was an IPC request sent by one of MailSpace's own pages? Only those have
 * the preload script, but the check makes sure that no other page (the
 * sign-in window, the PDF viewer, a message's iframe) can ever use the
 * API. The URL is compared as a file path, which also works for paths
 * with spaces, umlauts or another drive-letter case on Windows.
 */
function ownPage(event) {
  const frame = event.senderFrame;
  if (!frame || frame.parent) return false;
  try {
    return OWN_PAGES.has(path.relative(RENDERER_DIR, fileURLToPath(frame.url)));
  } catch {
    return false; // not a file: URL
  }
}

/**
 * Register an IPC handler. Errors reach the renderer as plain data
 * ({ ok: false, error, code, vars }, see preload.js).
 */
function handle(channel, fn, withEvent = false) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!ownPage(event)) return { ok: false, error: 'Not allowed', code: null, vars: null };
    try {
      // withEvent: the handler gets the IPC event first (to find the window).
      const data = await (withEvent ? fn(event, ...args) : fn(...args));
      // Several main windows: the others reload what changed.
      if (CHANGES_SETTINGS.has(channel)) toOtherWindows(event.sender, 'state:changed');
      else if (CHANGES_MAIL.has(channel)) toOtherWindows(event.sender, 'mail:changed', { accountId: args[0], fromWindow: true });
      else if (CHANGES_CONTACTS.has(channel)) {
        toOtherWindows(event.sender, 'contacts:changed');
        // Changes made in MailSpace go to the linked address books.
        if (!LINK_CHANNELS.has(channel)) syncContactLinksSoon();
      }
      return { ok: true, data };
    } catch (err) {
      // `code` lets the renderer show a translated, more helpful message.
      // `vars` fill in the translated message (names, server answers).
      return { ok: false, error: err?.message || String(err), code: err?.code || '', vars: err?.vars || null };
    }
  });
}

/* ------------------------------------------------------------------ */
/* Links, printing and message windows                                 */
/* ------------------------------------------------------------------ */

/**
 * Link check: the address of the link under the mouse (or reached with the
 * keyboard) goes to the window, which shows its real target in a status
 * bar (render.js describeLink). Chromium reports it for links inside the
 * sandboxed message frame too, without any script running in the message.
 * An empty string means the pointer left the link.
 */
function forwardLinkHover(win) {
  win.webContents.on('update-target-url', (_e, url) => {
    if (!win.isDestroyed()) win.webContents.send('link:hover', String(url || ''));
  });
}

/**
 * Open a link clicked in a message: web links in the browser, mailto: in
 * the composer. Links that render.js found suspicious arrive as
 * "mailspace-warn:?reason=…&shown=…&url=…" and are only opened after the
 * user confirmed a warning that names the real destination.
 */
async function openLink(url, parent) {
  if (/^mailto:/i.test(url)) return openMailto(url);
  if (/^https?:/i.test(url)) return shell.openExternal(url);
  if (!/^mailspace-warn:/i.test(url)) return undefined;
  const q = new URLSearchParams(url.slice(url.indexOf('?') + 1));
  const target = q.get('url') || '';
  let host = '';
  try { host = new URL(target).hostname; } catch { return undefined; }
  if (!/^https?:/i.test(target)) return undefined;
  const t = translator();
  const reason = q.get('reason');
  const text = reason === 'mismatch' ? t('linkWarnMismatch', { shown: q.get('shown') || '', host })
    : reason === 'punycode' ? t('linkWarnPunycode', { host })
      : reason === 'userinfo' ? t('linkWarnUserinfo', { host }) : t('linkWarnIp', { host });
  const { response } = await dialog.showMessageBox(parent, {
    type: 'warning',
    message: t('linkWarnTitle'),
    detail: `${text}\n\n${target}`,
    buttons: [t('cancel'), t('openLink')],
    defaultId: 0,
    cancelId: 0
  });
  if (response === 1) shell.openExternal(target);
  return undefined;
}

/** Countries that print on US Letter instead of A4. */
const LETTER_COUNTRIES = new Set(['US', 'CA', 'MX', 'PH', 'CO', 'CL', 'VE', 'GT', 'PR']);

/**
 * Print a message page built by the renderer (render.js → printDocument)
 * or save it as PDF. The page is rendered in a hidden window without
 * JavaScript; its own Content-Security-Policy blocks remote content unless
 * the user loaded remote images for this message.
 * @param {'print'|'pdf'} mode
 * @returns {Promise<boolean>} false when the user cancelled
 */
async function printPage(html, mode, title, parent) {
  const dir = freshTempDir();
  const file = path.join(dir, 'message.html');
  fs.writeFileSync(file, String(html), { mode: 0o600 });
  const win = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, javascript: false, contextIsolation: true, nodeIntegration: false }
  });
  try {
    await win.loadFile(file);
    if (mode === 'pdf') {
      const name = String(title || 'message').replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 100).trim() || 'message';
      const { canceled, filePath } = await dialog.showSaveDialog(parent, {
        defaultPath: path.join(app.getPath('documents'), `${name}.pdf`),
        filters: [{ name: 'PDF', extensions: ['pdf'] }]
      });
      if (canceled || !filePath) return false;
      const data = await win.webContents.printToPDF({
        pageSize: LETTER_COUNTRIES.has(app.getLocaleCountryCode()) ? 'Letter' : 'A4',
        printBackground: true
      });
      fs.writeFileSync(filePath, data);
      return true;
    }
    // The system's print dialog; it also offers saving as PDF on macOS.
    return await new Promise((resolve) => {
      win.webContents.print({ printBackground: true }, (ok) => resolve(ok));
    });
  } finally {
    win.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Windows that show a single message (see message.html). */
const messageWindows = new Set();

/**
 * Open a message in a window of its own.
 * @param {string} [fileToken] an opened .eml file to show instead when the
 *        message is no longer in the account (see openEmlFile)
 */
function openMessageWindow(accountId, folder, uid, fileToken) {
  const win = new BrowserWindow({
    width: 900,
    height: 820,
    minWidth: 480,
    minHeight: 360,
    title: 'MailSpace',
    icon: path.join(__dirname, '..', 'renderer', 'icon.png'),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  messageWindows.add(win);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'message.html'), {
    // uid as JSON: IMAP/POP3 use numbers, Graph/Gmail strings.
    query: { account: String(accountId), folder: String(folder), uid: JSON.stringify(uid), ...(fileToken ? { file: fileToken } : {}) }
  });
  win.webContents.setWindowOpenHandler(({ url }) => { openLink(url, win); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { e.preventDefault(); openLink(url, win); });
  forwardLinkHover(win);
  // The message may have been read, deleted or answered: refresh the list.
  win.on('closed', () => { messageWindows.delete(win); toWindow('mail:changed', { accountId }); });
}

/* ------------------------------------------------------------------ */
/* .eml files: opening, dragging out, importing; the system search     */
/* ------------------------------------------------------------------ */

/** .eml files given to MailSpace before its window was ready. */
const pendingEml = [];

/** An existing .eml file among command-line arguments (Windows, Linux). */
function emlFromArgv(argv) {
  return (argv || []).slice(1).find((a) => /\.eml$/i.test(String(a)) && !String(a).startsWith('-') && fs.existsSync(a)) || null;
}

/**
 * Show an .eml file (opened from the file manager or a hit of the system
 * search). Files written for the system search name their message
 * (X-MailSpace-Ref, see sysindex.js): it is shown from its account, so it
 * can be answered, moved and deleted; the file itself is the fallback
 * when the message is gone. Any other .eml file is shown read-only.
 */
function openEmlFile(file) {
  if (!mainWindow || mainWindow.webContents.isLoading()) { pendingEml.push(file); return; }
  let head;
  try {
    const fd = fs.openSync(file, 'r');
    try { head = Buffer.alloc(64 * 1024); head = head.subarray(0, fs.readSync(fd, head, 0, head.length, 0)); } finally { fs.closeSync(fd); }
  } catch {
    return;
  }
  const token = mail.registerFile(file);
  const ref = sysindex.refOf(head);
  if (ref && store.listAccounts().some((a) => a.id === ref.accountId)) openMessageWindow(ref.accountId, ref.folder, ref.uid, token);
  else openMessageWindow(mail.FILE_ACCOUNT, '', token);
}

/** Icon shown under the pointer while messages are dragged out. */
let dragIconImage = null;
function dragIcon() {
  if (!dragIconImage) dragIconImage = nativeImage.createFromPath(path.join(__dirname, '..', 'renderer', 'icon.png')).resize({ width: 32, height: 32 });
  return dragIconImage;
}

/** Most messages one drag takes out (each becomes a file). */
const MAX_DRAG_OUT = 100;

/**
 * Drag messages out of the list onto the desktop or into a folder of the
 * file manager (or another program): each becomes an .eml file. The
 * sources come from the cache when possible; the files are written into
 * the temporary folder and handed to the system's drag and drop
 * (webContents.startDrag), which copies them where they are dropped.
 */
async function dragOut(event, refs) {
  const list = (Array.isArray(refs) ? refs : []).slice(0, MAX_DRAG_OUT)
    .filter((r) => r && typeof r.accountId === 'string' && typeof r.folder === 'string' && r.uid != null);
  if (!list.length) return;
  const dir = freshTempDir();
  const files = [];
  const used = new Set();
  for (const r of list) {
    try {
      const raw = await mail.rawMessage(r.accountId, r.folder, r.uid);
      const base = safeFileName(String(r.subject || '').replace(/\s+/g, ' ').trim(), 'Message').slice(0, 100).trim() || 'Message';
      let name = `${base}.eml`;
      for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base} (${i}).eml`;
      used.add(name.toLowerCase());
      const file = path.join(dir, name);
      fs.writeFileSync(file, raw, { mode: 0o600 });
      files.push(file);
    } catch { /* a message that cannot be read is left out */ }
  }
  if (!files.length || event.sender.isDestroyed()) return;
  event.sender.startDrag({ file: files[0], files, icon: dragIcon() });
}

/** Files dropped from the file manager that may hold messages. */
function importablePaths(paths) {
  return (Array.isArray(paths) ? paths : []).filter((p) => {
    if (typeof p !== 'string' || !path.isAbsolute(p)) return false;
    try {
      const st = fs.statSync(p);
      // Folders (Apple Mail exports, folders of .eml files), .eml/.emlx,
      // mbox files (often without an extension, like Thunderbird's "Inbox").
      return st.isDirectory() || /\.(eml|emlx|mbox)$/i.test(p) || !path.extname(p);
    } catch {
      return false;
    }
  });
}

/**
 * Folder of the files for the system search (see sysindex.js):
 *  - macOS: in MailSpace's own folder under ~/Library/Application Support
 *    (Spotlight reads it; it is not synchronised with iCloud like
 *    "Documents" may be);
 *  - Windows: "MailSpace Search" in the user's folder (Windows Search
 *    indexes the user folders, but not AppData; not in "Documents", which
 *    OneDrive may upload);
 *  - Linux: "MailSpace Search" in the documents folder, which GNOME's and
 *    KDE's desktop search index.
 */
function systemSearchDir() {
  if (process.platform === 'darwin') return path.join(app.getPath('userData'), 'Spotlight');
  if (process.platform === 'win32') return path.join(app.getPath('home'), 'MailSpace Search');
  return path.join(app.getPath('documents'), 'MailSpace Search');
}

/** The running update of the system search files (one at a time). */
let systemIndexRun = null;

/**
 * Bring the system search files up to date with the cache, or remove them
 * when the option (or the cache) is off.
 * @returns {Promise<{total:number}|null>}
 */
function updateSystemIndex() {
  if (systemIndexRun) return systemIndexRun;
  systemIndexRun = (async () => {
    const settings = store.getSettings();
    const dir = systemSearchDir();
    if (!settings.systemSearch || settings.offlineCache === false) {
      if (fs.existsSync(dir)) await host.cache().call('systemIndexClear', dir);
      return null;
    }
    // Trash and junk are never offered to the system search.
    const accounts = [];
    for (const a of store.listAccounts()) {
      const folders = await mail.cachedFolders(a.id).catch(() => null) || [];
      accounts.push({ id: a.id, exclude: folders.filter((f) => f.role === 'trash' || f.role === 'junk').map((f) => f.path) });
    }
    return host.cache().call('systemIndex', dir, accounts);
  })().finally(() => { systemIndexRun = null; });
  return systemIndexRun;
}

/** Window that sent an IPC request (for dialogs), else the main window. */
const senderWindow = (event) => BrowserWindow.fromWebContents(event.sender) || mainWindow;

/** Show a PDF in its own window with Chromium's built-in PDF viewer. */
function showPdf(file, title) {
  const win = new BrowserWindow({
    width: 900, height: 1000, title, parent: undefined,
    icon: path.join(__dirname, '..', 'renderer', 'icon.png'),
    webPreferences: { plugins: true, sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
  win.setMenuBarVisibility(false);
  // Links in the PDF open in the browser; the window itself stays on the PDF.
  const external = (url) => { if (/^https?:/i.test(url)) shell.openExternal(url); };
  win.webContents.setWindowOpenHandler(({ url }) => { external(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { e.preventDefault(); external(url); });
  win.loadFile(file);
}

/** Create a fresh folder inside the temporary directory. */
function freshTempDir() {
  const dir = path.join(tempDir, crypto.randomUUID());
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Create MailSpace accounts from a Thunderbird profile. Passwords are not imported. */
async function importThunderbirdAccounts(profilePath) {
  const drafts = await mail.thunderbirdAccounts(profilePath);
  const known = new Set(store.listAccounts().map((a) => `${a.email}|${a.incoming?.host}`.toLowerCase()));
  let added = 0;
  for (const d of drafts) {
    if (!d.email || !d.incoming.host || known.has(`${d.email}|${d.incoming.host}`.toLowerCase())) continue;
    const guess = guessProvider(d.email);
    // Known providers (Gmail, Outlook.com, ...) keep their preset; everything
    // else becomes a generic IMAP or POP3 account with Thunderbird's servers.
    const provider = d.protocol === 'pop3' ? 'pop3' : (PROVIDERS[guess] && guess !== 'pop3' ? guess : 'imap');
    const oauthProvider = PROVIDERS[provider]?.oauthProvider || '';
    store.saveAccount({
      label: d.label, name: d.name || '', email: d.email, username: d.username,
      provider, protocol: d.protocol, incoming: d.incoming, smtp: d.smtp,
      authType: d.oauth && oauthProvider ? 'oauth2' : 'password', oauthProvider,
      imported: true
    });
    added++;
  }
  return added;
}

/** Register all IPC endpoints used by the renderer. */
function registerIpc() {
  handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    encryption: store.isEncryptionAvailable(),
    locale: app.getLocale(),
    providers: PROVIDERS,
    builtIn: oauth.builtInClients(),
    defaultMail: isDefaultMail(),
    // Portable mode: data folder next to the program, master password set?
    portable: portable.active() ? { dir: portable.dataDir(), password: portable.hasPassword() } : null
  }));
  handle('portable:changePassword', (password) => portableWindow.changePassword(password));
  handle('app:guessProvider', (email) => guessProvider(email));
  // Automatic account setup for unknown domains (autoconfig.js).
  handle('app:discoverAccount', (email) => autoconfig.discover(String(email || '')));
  handle('app:setDefaultMail', () => setDefaultMail());
  handle('app:pendingMailto', () => { const m = pendingMailto; pendingMailto = null; return m; });
  handle('app:badge', (count, overlay) => tray.setUnread(count, overlay));

  handle('settings:get', () => store.getSettings());
  handle('settings:save', (s) => {
    const before = store.getSettings();
    const saved = store.saveSettings(s);
    // The system search files follow the option and the cache at once.
    if (before.systemSearch !== saved.systemSearch || before.offlineCache !== saved.offlineCache) updateSystemIndex().catch(() => {});
    nativeTheme.themeSource = saved.theme;
    buildMenu(); // the menu follows the selected language
    tray.refresh(saved.showTray !== false, translator());
    watcher.sync();
    return saved;
  });

  handle('accounts:list', () => store.listAccounts());
  handle('accounts:save', async (account) => {
    const before = account.id ? store.listAccounts().find((a) => a.id === account.id) : null;
    const id = store.saveAccount(account);
    // Cached messages of the old mailbox must not appear under a new one.
    await mail.accountChanged(before, store.listAccounts().find((a) => a.id === id));
    await mail.disconnect(id);
    watcher.restart(id);
    return id;
  });
  handle('accounts:delete', async (id) => {
    contactsRemote.forget(id);
    await mail.disconnect(id);
    await mail.purgeLocal(id);
    store.deleteAccount(id);
    watcher.sync();
  });
  handle('accounts:test', (id) => mail.testAccount(id));
  handle('accounts:setGroups', (mapping) => store.setAccountGroups(mapping));
  handle('accounts:reorder', (ids) => store.reorderAccounts(ids));
  // Browser sign-in. Returns the secret to store and the address of the
  // account that was actually chosen in the browser.
  handle('accounts:oauth', async (provider, email, api) => {
    let tokens;
    try {
      tokens = await oauth.signIn(provider, email, api, {
        parent: mainWindow,
        title: 'Microsoft – MailSpace'
      });
    } catch (err) {
      // A Microsoft page failed: show the recorded steps (no personal data,
      // see oauth.js) so the user can copy them into a bug report.
      if (err.code === 'SIGNIN_PAGE_ERROR' && err.detail) await showSignInDiagnostics(err, api);
      throw err;
    }
    return { secret: JSON.stringify({ refreshToken: tokens.refreshToken }), email: tokens.email };
  });
  handle('accounts:thunderbirdProfiles', () => mail.thunderbirdProfiles());
  handle('accounts:importThunderbird', async (profilePath) => {
    let p = profilePath;
    if (!p) {
      const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
      if (canceled || !filePaths[0]) return null;
      p = filePaths[0];
    }
    if (!fs.existsSync(path.join(p, 'prefs.js'))) throw Object.assign(new Error('No Thunderbird profile'), { code: 'NO_PROFILE' });
    const added = await importThunderbirdAccounts(p);
    watcher.sync();
    return added;
  });

  handle('mail:folders', (id) => mail.listFolders(id));
  handle('mail:list', (id, folder, page, query) => mail.listMessages(id, folder, page, query));
  handle('mail:get', (id, folder, uid, opts) => mail.getMessage(id, folder, uid, opts));
  handle('mail:flags', (id, folder, uid, flags) => mail.setFlags(id, folder, uid, flags));
  handle('mail:tags', (id, folder, uid, add, remove) => mail.setTags(id, folder, uid, add, remove));
  handle('mail:move', (id, folder, uid, target) => mail.moveMessage(id, folder, uid, target));
  handle('mail:delete', (id, folder, uid) => mail.deleteMessage(id, folder, uid));
  handle('mail:send', (id, message) => mail.sendMail(id, message));
  handle('mail:saveDraft', (id, message, previous) => mail.saveDraft(id, message, previous));
  handle('mail:deleteDraft', (id, draft) => mail.deleteDraft(id, draft));
  handle('mail:draftAttachments', (id, folder, uid) => mail.extractAttachments(id, folder, uid, freshTempDir()));
  handle('mail:createFolder', (id, parent, name) => mail.createFolder(id, parent, name));
  handle('mail:renameFolder', (id, folder, name) => mail.renameFolder(id, folder, name));
  handle('mail:deleteFolder', (id, folder) => mail.deleteFolder(id, folder));

  // Undo of move / delete / spam: move the message back.
  handle('mail:restore', (id, folder, uid, target, messageId) => mail.restoreMessage(id, folder, uid, target, messageId));
  // Read receipts: send (true) or refuse (false); texts in the user's language.
  handle('mail:receipt', (id, folder, uid, send, texts) => mail.answerReceipt(id, folder, uid, !!send, texts));
  // Smart mailboxes, rules, cleaning up, storage space.
  handle('mail:smart', (ids, kind, since, tag) => mail.smartList(ids, kind, since, tag));
  // History of a contact: messages from and to their addresses (cache).
  handle('mail:contactHistory', (ids, addresses) => mail.contactHistory(Array.isArray(ids) ? ids : [], Array.isArray(addresses) ? addresses : []));
  handle('rules:apply', (id) => mail.applyRules(id));
  handle('mail:cleanup', (id) => mail.cleanup(id));
  // Notes above a message closed with their X ("newsletter:<key>",
  // "remote:<key>"): kept in memory only, so they come back after a
  // restart, but shared by all windows of this run.
  handle('notes:hidden', () => [...hiddenNotes]);
  handle('notes:hide', (key) => {
    if (typeof key !== 'string' || !key || key.length > 1100) return false;
    if (hiddenNotes.size >= 20000) hiddenNotes.delete(hiddenNotes.values().next().value);
    hiddenNotes.add(key);
    return true;
  });
  // "Show all newsletter notes again" in the settings: forget the closed
  // notes of one kind ("newsletter:").
  handle('notes:clear', (prefix) => {
    if (typeof prefix !== 'string' || !prefix) return false;
    for (const key of [...hiddenNotes]) if (key.startsWith(prefix)) hiddenNotes.delete(key);
    return true;
  });
  // "Empty trash" from the folder's context menu (after the user confirmed).
  handle('mail:emptyTrash', (id, folder) => mail.emptyTrash(id, folder));
  handle('mail:quota', (id) => mail.quota(id));

  // Address book (contacts.js) with import/export and synchronisation.
  handle('contacts:list', () => contacts.list());
  handle('contacts:save', (c) => contacts.saveContact(c));
  handle('contacts:delete', (uids) => contacts.deleteContacts(Array.isArray(uids) ? uids : []));
  handle('contacts:suggest', (text) => contacts.suggest(text));
  handle('contacts:byEmail', (address) => contacts.byEmail(address));
  // Duplicate contacts: find, merge, or mark as different people.
  handle('contacts:duplicates', () => contacts.findDuplicates());
  handle('contacts:merge', (uids, choice) => contacts.mergeContacts(Array.isArray(uids) ? uids : [], choice && typeof choice === 'object' ? choice : {}));
  handle('contacts:distinct', (uids) => contacts.markDistinct(Array.isArray(uids) ? uids : []));
  // Photos by address for the message list and the reading pane.
  handle('contacts:photos', () => contacts.photos());
  // Choose a picture file as contact photo: returned small, as a data URL.
  handle('contacts:pickPhoto', async (event) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(senderWindow(event), {
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'] }]
    });
    if (canceled || !filePaths[0] || fs.statSync(filePaths[0]).size > 30 * 1024 * 1024) return null;
    const img = nativeImage.createFromPath(filePaths[0]);
    if (img.isEmpty()) throw Object.assign(new Error('Not a picture'), { code: 'NOT_IMAGE' });
    return contacts.cleanPhoto(shrinkPhoto(img.toDataURL()));
  }, true);
  handle('contacts:add', (people) => contacts.importContacts((Array.isArray(people) ? people : []).map((p) => ({
    name: p?.name || '', emails: [{ type: 'other', value: p?.address || '' }]
  }))));
  handle('contacts:import', async (event) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(senderWindow(event), {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'vCard / CSV', extensions: ['vcf', 'vcard', 'csv'] }]
    });
    if (canceled || !filePaths.length) return null;
    const found = [];
    for (const f of filePaths) {
      if (fs.statSync(f).size > 50 * 1024 * 1024) continue;
      const text = fs.readFileSync(f, 'utf8');
      found.push(...(/\.csv$/i.test(f) ? contactsCsv.parseContactsCsv(text) : vcard.parseVCards(text)));
    }
    return contacts.importContacts(found);
  }, true);
  handle('contacts:export', async (event, format, uids) => {
    const csv = format === 'csv';
    const day = new Date().toISOString().slice(0, 10);
    const { canceled, filePath } = await dialog.showSaveDialog(senderWindow(event), {
      defaultPath: path.join(app.getPath('documents'), `MailSpace-${day}.${csv ? 'csv' : 'vcf'}`),
      filters: [csv ? { name: 'CSV', extensions: ['csv'] } : { name: 'vCard', extensions: ['vcf'] }]
    });
    if (canceled || !filePath) return false;
    const pick = Array.isArray(uids) && uids.length ? new Set(uids) : null;
    const list = contacts.list().filter((c) => !pick || pick.has(c.uid));
    fs.writeFileSync(filePath, csv ? contactsCsv.exportContactsCsv(list) : vcard.exportVCards(list), { mode: 0o600 });
    return list.length;
  }, true);
  // Take over the contacts of an account (see contacts-sources.js).
  //   opts.source: 'auto' (the account's own address book) | 'sent' (people written to)
  //   opts.url: CardDAV address for accounts without a known one
  handle('contacts:fromAccount', async (id, opts = {}) => {
    const account = store.getAccount(id);
    let found;
    if (opts.source === 'sent') {
      found = (await mail.sentRecipients(id)).map((p) => ({ name: p.name, emails: [{ type: 'other', value: p.address }] }));
    } else if (account.oauthProvider === 'google' || account.oauthProvider === 'microsoft') {
      const google = account.oauthProvider === 'google';
      const tokens = await oauth.signIn(account.oauthProvider, account.email, '', {
        scope: google ? sources.GOOGLE_SCOPE : sources.MICROSOFT_SCOPE,
        parent: mainWindow, title: 'Microsoft – MailSpace'
      });
      found = google ? await sources.googleContacts(tokens.accessToken) : await sources.microsoftContacts(tokens.accessToken);
    } else {
      const url = sources.CARDDAV_HOSTS[account.provider] || String(opts.url || '').trim();
      if (!url) throw Object.assign(new Error('Please enter the address of the CardDAV server.'), { code: 'CARDDAV_URL' });
      if (account.authType === 'oauth2') throw Object.assign(new Error('CardDAV needs a password.'), { code: 'CARDDAV_AUTH' });
      found = await sources.cardDavContacts(url, { user: account.username || account.email, pass: account.secret });
    }
    return contacts.importContacts(found);
  });
  // Two-way synchronisation with the account's own address book (point 31,
  // see contacts-remote.js). contacts:link creates the link and runs the
  // first synchronisation; for CardDAV servers with several address books
  // it first answers { books } and is called again with opts.book.
  handle('contacts:link', async (id, opts = {}) => {
    const account = store.getAccount(id);
    if (!account) throw new Error('Unknown account');
    if (account.oauthProvider === 'google' || account.oauthProvider === 'microsoft') {
      const google = account.oauthProvider === 'google';
      // A lasting sign-in of its own (keep: true): the mail token has no
      // permission for the address book, and this one is only used here.
      const tokens = await oauth.signIn(account.oauthProvider, account.email, '', {
        scope: google ? contactsRemote.GOOGLE_RW_SCOPE : contactsRemote.MICROSOFT_RW_SCOPE,
        keep: true, parent: mainWindow, title: 'Microsoft – MailSpace'
      });
      store.setContactsLink(id, { kind: account.oauthProvider, book: '', token: tokens.refreshToken, lastError: '' });
      linkTokens.set(id, { accessToken: tokens.accessToken, expires: tokens.expires });
    } else {
      if (account.authType === 'oauth2') throw Object.assign(new Error('CardDAV needs a password.'), { code: 'CARDDAV_AUTH' });
      const auth = { user: account.username || account.email, pass: account.secret };
      let book = String(opts.book || '').trim();
      if (!book) {
        const url = sources.CARDDAV_HOSTS[account.provider] || String(opts.url || '').trim();
        if (!url) throw Object.assign(new Error('Please enter the address of the CardDAV server.'), { code: 'CARDDAV_URL' });
        if (!/^https:\/\//i.test(url)) throw Object.assign(new Error('Only encrypted connections (https) are allowed.'), { code: 'CARDDAV_HTTPS' });
        const books = await contactsRemote.cardDavBooks(url, auth);
        if (books.length > 1) return { books };
        book = books[0].url;
      }
      if (!/^https:\/\//i.test(book)) throw Object.assign(new Error('Only encrypted connections (https) are allowed.'), { code: 'CARDDAV_HTTPS' });
      // A new address book: the old link state does not belong to it.
      if (store.getContactsLink(id)?.book !== book) contactsRemote.forget(id);
      store.setContactsLink(id, { kind: 'carddav', book, lastError: '' });
    }
    const result = await syncContactLink(id, true);
    return { linked: true, stats: result };
  });
  handle('contacts:unlink', (id) => {
    store.setContactsLink(id, null);
    contactsRemote.forget(id);
    linkTokens.delete(id);
    return true;
  });
  // The linked accounts with the state of their last synchronisation.
  handle('contacts:links', () => store.listAccounts()
    .filter((a) => a.contactsLink)
    .map((a) => ({ accountId: a.id, name: a.name || a.email, email: a.email, ...a.contactsLink })));
  handle('contacts:syncLinks', () => syncContactLinks(true));
  handle('contacts:sync', async () => {
    const id = store.getSettings().contactsSync?.accountId;
    if (!id) throw Object.assign(new Error('No account is chosen for the synchronisation.'), { code: 'SYNC_NO_ACCOUNT' });
    const account = store.getAccount(id);
    return contactsSync.sync(id, {
      ensureFolder: mail.ensureFolder, listMessages: mail.listMessages,
      getRaw: mail.rawMessage, append: mail.appendRaw, expunge: mail.expungeRaw
    }, account.email);
  });

  // Spam: move to the spam folder (and back with "Not spam").
  handle('mail:spam', (id, folder, uid, info) => mail.markSpam(id, folder, uid, info));
  handle('mail:notSpam', (id, folder, uid, info) => mail.unmarkSpam(id, folder, uid, info));

  // Local cache: instant start, full-text search, settings.
  handle('cache:folders', (id) => mail.cachedFolders(id));
  handle('cache:list', (id, folder) => mail.cachedList(id, folder));
  handle('cache:search', (ids, query) => mail.searchAll(ids, query));
  handle('cache:stats', () => mail.cacheStats());
  handle('cache:clear', async () => {
    await mail.clearCache();
    // The system search must not offer messages of a deleted cache.
    updateSystemIndex().catch(() => {});
  });

  // Print / PDF, separate message windows
  handle('mail:print', (event, html, mode, title) => printPage(html, mode === 'pdf' ? 'pdf' : 'print', title, senderWindow(event)), true);
  handle('window:openMessage', (id, folder, uid) => openMessageWindow(id, folder, uid));
  // Reply/forward from a message window: the composer is in the main window.
  handle('window:compose', (kind, id, folder, uid, selection) => {
    tray.showWindow();
    // selection: the text marked in the message window (reply quotes only that).
    const sel = selection && typeof selection.text === 'string' ? { html: String(selection.html || ''), text: selection.text } : null;
    toMainWindow('composeFor', { kind, accountId: id, folder, uid, selection: sel });
  });

  // Backup and restore of settings and accounts (never passwords).
  handle('backup:export', async (event) => {
    const day = new Date().toISOString().slice(0, 10);
    const { canceled, filePath } = await dialog.showSaveDialog(senderWindow(event), {
      defaultPath: path.join(app.getPath('documents'), `MailSpace-${day}.mailspace.json`),
      filters: [{ name: 'MailSpace', extensions: ['json'] }]
    });
    if (canceled || !filePath) return false;
    fs.writeFileSync(filePath, JSON.stringify(store.exportBackup(app.getVersion()), null, 2), { mode: 0o600 });
    return true;
  }, true);
  handle('backup:import', async (event) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(senderWindow(event), {
      properties: ['openFile'],
      filters: [{ name: 'MailSpace', extensions: ['json'] }]
    });
    if (canceled || !filePaths[0]) return null;
    let backup;
    try { backup = JSON.parse(fs.readFileSync(filePaths[0], 'utf8')); } catch { backup = null; }
    const result = store.importBackup(backup);
    const settings = store.getSettings();
    nativeTheme.themeSource = settings.theme;
    buildMenu();
    tray.refresh(settings.showTray !== false, translator());
    watcher.sync();
    return result;
  }, true);

  // Send later / snooze
  // `opts.undo`: held back for "Undo send" (takeBack() returns it).
  handle('schedule:send', (id, message, at, opts) => scheduler.scheduleSend(id, message, at, { undo: !!opts?.undo }));
  handle('schedule:takeBack', (jobId) => scheduler.takeBack(jobId));
  handle('schedule:snooze', (id, folder, uid, at, info) => scheduler.snooze(id, folder, uid, at, info));
  handle('schedule:list', () => scheduler.list());
  handle('schedule:cancel', (jobId) => scheduler.cancel(jobId));

  // Save an attachment via the native "Save as" dialog.
  handle('mail:saveAttachment', async (id, folder, uid, index) => {
    const att = await mail.getAttachment(id, folder, uid, index);
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      defaultPath: path.join(app.getPath('downloads'), safeFileName(att.filename))
    });
    if (canceled || !filePath) return false;
    fs.writeFileSync(filePath, att.content);
    // "Downloaded from the internet" for Windows / macOS (attachrisk.js).
    require('./attachrisk').markDownloaded(filePath);
    return true;
  });

  // Out-of-office reply stored on the server (see vacation.js). Gmail and
  // Microsoft ask for their permission in a one-time sign-in.
  const vacationDeps = (event, account) => ({
    signIn: (provider, email, scope) => oauth.signIn(provider, email, '', {
      scope, parent: BrowserWindow.fromWebContents(event.sender) || mainWindow, title: 'Microsoft – MailSpace'
    }),
    addresses: mail.identitiesOf(account).map((i) => i.email)
  });
  // Masked e-mail addresses of Fastmail (point 16, see jmap.js). A new
  // address can become a sender identity of the account at once, so that
  // a message can be written from it (and replies to it are sent from it).
  const maskedAccountOf = (id) => {
    const account = store.getAccount(id);
    if (!account || account.protocol !== 'jmap') {
      throw Object.assign(new Error('Only Fastmail accounts (JMAP) offer masked addresses.'), { code: 'MASKED_UNSUPPORTED' });
    }
    return account;
  };
  handle('masked:list', (id) => jmap.maskedList(maskedAccountOf(id)));
  // Copy a short text (e.g. a new masked address) to the clipboard.
  handle('clipboard:write', (text) => { clipboard.writeText(String(text || '').slice(0, 10000)); return true; });
  handle('masked:create', async (id, info = {}, opts = {}) => {
    const account = maskedAccountOf(id);
    const masked = await jmap.maskedCreate(account, info && typeof info === 'object' ? info : {});
    let identity = '';
    if (opts?.asIdentity) {
      identity = crypto.randomUUID();
      const identities = [...(account.identities || []), { id: identity, name: account.name || '', email: masked.email, signature: account.signature || '' }];
      store.saveAccount({ id, identities });
    }
    return { ...masked, identity };
  });
  handle('masked:setState', (id, maskedId, value, email) => {
    const account = maskedAccountOf(id);
    return jmap.maskedSetState(account, String(maskedId), String(value)).then(() => {
      // A deleted address can no longer send: it leaves the sender list.
      if (value === 'deleted' && email) {
        const identities = (account.identities || []).filter((i) => i.email.toLowerCase() !== String(email).toLowerCase());
        if (identities.length !== (account.identities || []).length) store.saveAccount({ id, identities });
      }
      return true;
    });
  });
  handle('vacation:get', (event, id, server) => {
    const account = store.getAccount(id);
    return vacation.get(account, vacationDeps(event, account), server);
  }, true);
  handle('vacation:set', async (event, id, form, server) => {
    const account = store.getAccount(id);
    await vacation.set(account, form, vacationDeps(event, account), server);
    // Another Sieve server than the incoming one: remember it for the account.
    if (server?.host && vacation.methodOf(account) === 'sieve') {
      store.saveAccount({ id, sieve: { host: String(server.host).trim(), port: Number(server.port) || 4190 } });
    }
    return true;
  }, true);

  // Services for large attachments (see filelink.js). Passwords and refresh
  // tokens stay in the main process.
  handle('filelink:list', () => store.listFilelinks());
  handle('filelink:save', async (event, service, secret) => {
    const kept = service.id ? store.getFilelink(service.id) : null;
    const record = { ...service };
    if (service.type === 'onedrive' || service.type === 'gdrive') {
      // A new service or "sign in again": a lasting sign-in for the drive.
      if (!kept?.secret || service.signIn) {
        const provider = service.type === 'onedrive' ? 'microsoft' : 'google';
        const tokens = await oauth.signIn(provider, service.email || '', '', {
          scope: service.type === 'onedrive' ? filelink.ONEDRIVE_SCOPE : filelink.GDRIVE_SCOPE,
          keep: true, parent: BrowserWindow.fromWebContents(event.sender) || mainWindow, title: 'Microsoft – MailSpace'
        });
        record.secret = tokens.refreshToken;
        record.email = tokens.email || service.email || '';
      }
    } else {
      // WebDAV / Nextcloud: check address and password before storing them.
      const pass = typeof secret === 'string' && secret ? secret : kept?.secret || '';
      await filelink.testDav({ ...service, url: String(service.url || '').replace(/\/+$/, ''), publicUrl: String(service.publicUrl || '').replace(/\/+$/, ''), secret: pass });
      if (typeof secret === 'string' && secret) record.secret = secret;
    }
    delete record.signIn;
    return store.saveFilelink(record);
  }, true);
  handle('filelink:delete', (id) => store.deleteFilelink(id));
  handle('filelink:upload', async (event, id, file) => {
    if (typeof file !== 'string' || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      throw Object.assign(new Error('The file was not found.'), { code: 'ATTACHMENT_GONE' });
    }
    const service = store.getFilelink(id);
    let last = 0;
    return filelink.upload(service, file, {
      refresh: oauth.refreshWith,
      saveSecret: (secret) => store.saveFilelink({ ...service, secret }),
      // Progress for the composer, at most a few times a second.
      onProgress: (done, total) => {
        if (Date.now() - last < 250 && done < total) return;
        last = Date.now();
        if (!event.sender.isDestroyed()) event.sender.send('filelink:progress', { file, done, total });
      }
    });
  }, true);

  // Leave a newsletter or mailing list (see unsubscribe.js).
  handle('mail:unsubscribe', (id, folder, uid) => mail.unsubscribeFrom(id, folder, uid));

  // Preview: images come back as data URL, text as text, audio and video as
  // bytes (the window plays them from a blob: URL), PDFs open in a viewer
  // window (see preview.js for the kinds).
  handle('mail:previewAttachment', async (id, folder, uid, index) => {
    const att = await mail.getAttachment(id, folder, uid, index);
    const p = preview.previewOf(att);
    if (p.kind === 'pdf') {
      const file = path.join(freshTempDir(), safeFileName(att.filename, 'document.pdf'));
      fs.writeFileSync(file, att.content, { mode: 0o600 });
      showPdf(file, att.filename);
    }
    return p;
  });

  // Dangerous attachments (attachrisk.js): ask before saving one; the
  // explanation was put together by the window in the user's language.
  handle('attachments:confirmRisk', async (event, level, detail) => {
    const t = translator();
    const { response } = await dialog.showMessageBox(BrowserWindow.fromWebContents(event.sender) || mainWindow, {
      type: 'warning',
      message: t(level === 'danger' ? 'riskSaveTitleDanger' : 'riskSaveTitle'),
      detail: `${String(detail || '').slice(0, 4000)}\n\n${t('riskSaveAdvice')}`,
      buttons: [t('cancel'), t('riskSaveAnyway')],
      defaultId: 0,
      cancelId: 0
    });
    return response === 1;
  }, true);

  // Save all attachments of a message into a folder chosen by the user.
  handle('mail:saveAllAttachments', async (event, id, folder, uid) => {
    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      defaultPath: app.getPath('downloads'), properties: ['openDirectory', 'createDirectory']
    });
    if (canceled || !filePaths[0]) return null;
    const saved = await mail.saveAttachmentsTo([{ accountId: id, folder, uid }], filePaths[0]);
    return { count: saved.length, folder: filePaths[0] };
  }, true);

  // Attachments of several messages (the overview of a folder): the list,
  // and saving the chosen ones into a folder.
  handle('mail:attachmentList', (items) => mail.attachmentList(items, (done, total) => toMainWindow('progress', { done, total })));
  handle('mail:saveAttachmentsTo', async (event, items) => {
    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      defaultPath: app.getPath('downloads'), properties: ['openDirectory', 'createDirectory']
    });
    if (canceled || !filePaths[0]) return null;
    const saved = await mail.saveAttachmentsTo(items, filePaths[0]);
    return { count: saved.length, folder: filePaths[0] };
  }, true);

  /*
   * Export a folder or a whole account as mbox or Outlook data file (.pst,
   * see pstwrite.js). The file is chosen here; "mail:exportCancel" stops a
   * running export (the unfinished file is removed).
   */
  const exportName = (s, fallback) => String(s || fallback).replace(/[\\/:*?"<>|]/g, '_');
  const exportRun = async (fn) => {
    try {
      return { count: await fn() };
    } catch (err) {
      if (err.code === 'CANCELLED' || /Export cancelled/.test(err.message)) return { cancelled: true };
      throw err;
    }
  };
  const exportProgress = (done, total) => toMainWindow('progress', { done, total });
  handle('mail:exportFolder', async (id, folder, name, format = 'mbox') => {
    const pst = format === 'pst';
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      defaultPath: path.join(app.getPath('documents'), `${exportName(name, 'mailbox')}.${pst ? 'pst' : 'mbox'}`),
      filters: [pst ? { name: 'Outlook (.pst)', extensions: ['pst'] } : { name: 'mbox', extensions: ['mbox'] }]
    });
    if (canceled || !filePath) return null;
    return exportRun(() => mail.exportFolder(id, folder, filePath, exportProgress, { format, name }));
  });
  handle('mail:exportAccount', async (id, name, format = 'mbox') => {
    let target;
    if (format === 'pst') {
      const r = await dialog.showSaveDialog(mainWindow, {
        defaultPath: path.join(app.getPath('documents'), `${exportName(name, 'MailSpace')}.pst`),
        filters: [{ name: 'Outlook (.pst)', extensions: ['pst'] }]
      });
      target = !r.canceled && r.filePath;
    } else {
      // mbox: a directory; the account's folders become files in a subdirectory.
      const r = await dialog.showOpenDialog(mainWindow, {
        defaultPath: app.getPath('documents'), properties: ['openDirectory', 'createDirectory']
      });
      target = !r.canceled && r.filePaths[0];
    }
    if (!target) return null;
    return exportRun(async () => (await mail.exportAccount(id, target, exportProgress, { format, name })).count);
  });
  handle('mail:exportCancel', () => mail.cancelExport());
  /*
   * Outlook data files (.pst/.ost, see pst.js): "pst:pick" lets the user
   * choose the file and returns its folders (the path stays in the main
   * process), "pst:import" copies the chosen folders into an account,
   * "pst:cancel" stops a running import after the current message.
   */
  let pstHandle = null;
  let pstCancelled = false;
  /* --- Encryption and signatures (mailcrypt.js, point 19) --- */
  const mailcrypt = require('./mailcrypt');
  // Files chosen in a dialog of the main process; the window only gets a token.
  const keyFiles = new Map();
  const winOf = (event) => BrowserWindow.fromWebContents(event.sender) || mainWindow;
  handle('crypto:overview', (accountId) => mailcrypt.overview(accountId));
  handle('crypto:generate', (accountId) => mailcrypt.generatePgp(accountId));
  handle('crypto:setPrefs', (accountId, prefs) => require('./keystore').setAccountPrefs(accountId, prefs));
  handle('crypto:removeOwn', (id) => require('./keystore').removeOwn(id));
  // Own key from a file: OpenPGP secret key (.asc/.gpg/.key) or S/MIME (.p12/.pfx).
  handle('crypto:pickOwn', async (event) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(winOf(event), {
      properties: ['openFile'],
      filters: [{ name: 'OpenPGP / S/MIME', extensions: ['asc', 'gpg', 'pgp', 'key', 'p12', 'pfx'] }, { name: '*', extensions: ['*'] }]
    });
    if (canceled || !filePaths[0]) return null;
    const token = crypto.randomUUID();
    keyFiles.set(token, filePaths[0]);
    return { token, name: path.basename(filePaths[0]), kind: /\.(p12|pfx)$/i.test(filePaths[0]) ? 'smime' : 'pgp' };
  }, true);
  handle('crypto:importOwn', async (accountId, token, password) => {
    const file = keyFiles.get(token);
    if (!file) throw Object.assign(new Error('No file chosen'), { code: 'NO_KEYS_FOUND' });
    const key = /\.(p12|pfx)$/i.test(file) ? mailcrypt.importOwnSmime(accountId, file, password) : await mailcrypt.importOwnPgp(accountId, file, password);
    keyFiles.delete(token);
    return key;
  });
  handle('crypto:exportPublic', async (event, id) => {
    const out = mailcrypt.exportPublic(id);
    const { canceled, filePath } = await dialog.showSaveDialog(winOf(event), { defaultPath: path.join(app.getPath('documents'), out.name) });
    if (canceled || !filePath) return false;
    fs.writeFileSync(filePath, out.data);
    return true;
  }, true);
  handle('crypto:exportSecret', async (event, id, passphrase) => {
    const out = await mailcrypt.exportSecret(id, passphrase);
    const { canceled, filePath } = await dialog.showSaveDialog(winOf(event), { defaultPath: path.join(app.getPath('documents'), out.name) });
    if (canceled || !filePath) return false;
    fs.writeFileSync(filePath, out.data, { mode: 0o600 });
    return true;
  }, true);
  handle('crypto:peers', (emails) => mailcrypt.peers(emails || null));
  handle('crypto:importPeers', async (event) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(winOf(event), {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'OpenPGP / S/MIME', extensions: ['asc', 'gpg', 'pgp', 'key', 'pem', 'crt', 'cer', 'der'] }, { name: '*', extensions: ['*'] }]
    });
    if (canceled || !filePaths.length) return null;
    const out = [];
    for (const f of filePaths) out.push(...await mailcrypt.importPeers(f));
    return out;
  }, true);
  handle('crypto:removePeer', (email, type) => require('./keystore').removePeer(email, type));
  handle('crypto:verifyPeer', (email, type, verified) => require('./keystore').setVerified(email, type, verified));
  // Certificate authorities the user trusts in addition to the operating
  // system's (e.g. a company's own). The window sees only descriptions;
  // the certificates stay here until the user confirmed.
  const pendingAuthorities = new Map();
  handle('crypto:authorities', () => mailcrypt.authorities());
  handle('crypto:pickAuthority', async (event) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(winOf(event), {
      properties: ['openFile'],
      filters: [{ name: 'X.509', extensions: ['pem', 'crt', 'cer', 'der'] }, { name: '*', extensions: ['*'] }]
    });
    if (canceled || !filePaths[0]) return null;
    const list = mailcrypt.readAuthorities(fs.readFileSync(filePaths[0]));
    const token = crypto.randomUUID();
    pendingAuthorities.set(token, list);
    return { token, authorities: list.map((a) => ({ ...a, pem: undefined })) };
  }, true);
  handle('crypto:trustAuthority', (token) => {
    const list = pendingAuthorities.get(token);
    pendingAuthorities.delete(token);
    if (!list) throw Object.assign(new Error('No file chosen'), { code: 'NO_CA_FOUND' });
    return mailcrypt.trustAuthorities(list);
  });
  handle('crypto:removeAuthority', (fingerprint) => mailcrypt.removeAuthority(fingerprint));
  handle('crypto:plan', (accountId, recipients, lookup) => mailcrypt.plan(accountId, recipients, { lookup: !!lookup }));
  // A public key attached to a message: take it over.
  handle('crypto:importAttachmentKey', async (accountId, folder, uid, index) => {
    const att = await mail.getAttachment(accountId, folder, uid, index);
    return mailcrypt.importPeerData(Buffer.from(att.content));
  });

  handle('pst:pick', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: 'Outlook (.pst, .ost)', extensions: ['pst', 'ost'] }, { name: '*', extensions: ['*'] }]
    });
    if (canceled || !filePaths[0]) return null;
    if (pstHandle) await mail.pstClose(pstHandle);
    pstHandle = null;
    let info;
    try {
      info = await mail.pstOpen(filePaths[0]);
    } catch (err) {
      throw Object.assign(new Error(err?.message || 'Not an Outlook data file'), { code: 'NOT_PST' });
    }
    pstHandle = info.handle;
    return { file: path.basename(filePaths[0]), name: info.name, folders: info.folders, contacts: info.contacts };
  });
  handle('pst:import', async (event, accountId, plan) => {
    if (!pstHandle) throw Object.assign(new Error('No Outlook data file is open'), { code: 'NOT_PST' });
    pstCancelled = false;
    const win = BrowserWindow.fromWebContents(event.sender);
    const send = (done, total, folder) => { if (win && !win.isDestroyed()) win.webContents.send('pst:progress', { done, total, folder }); };
    try {
      const result = await mail.importPst(pstHandle, accountId, plan, send, () => pstCancelled);
      if (result.contacts) toOtherWindows(event.sender, 'contacts:changed');
      return result;
    } finally {
      await mail.pstClose(pstHandle);
      pstHandle = null;
    }
  }, true);
  // Folders kept completely available offline (point 28).
  handle('mail:setOfflineFolder', (id, folder, on) => mail.setOfflineFolder(id, folder, !!on));
  handle('mail:offlineStatus', (id) => mail.offlineStatus(id));
  handle('pst:cancel', () => { pstCancelled = true; return true; });
  handle('pst:close', async () => {
    if (pstHandle) await mail.pstClose(pstHandle);
    pstHandle = null;
    return true;
  });
  // Files dropped from the file manager onto a folder or the message list.
  handle('mail:importDropped', async (id, folder, paths) => {
    const files = importablePaths(paths);
    if (!files.length) return 0;
    return mail.importFiles(id, folder, files, (done, total) => toMainWindow('progress', { done, total }));
  });
  // Messages dragged out of the list (see dragOut). A plain message: the
  // drag has to start while the mouse button is still held down.
  ipcMain.on('drag:messages', (event, refs) => { if (ownPage(event)) dragOut(event, refs).catch(() => {}); });
  // System search (Spotlight, Windows Search, desktop search).
  handle('syssearch:info', () => ({ dir: systemSearchDir(), exists: fs.existsSync(systemSearchDir()) }));
  handle('syssearch:update', () => updateSystemIndex());
  handle('syssearch:open', async () => {
    const dir = systemSearchDir();
    if (!fs.existsSync(dir)) return false;
    await shell.openPath(dir);
    return true;
  });
  handle('mail:importMessages', async (id, folder, asFolder) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      properties: asFolder ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'],
      filters: asFolder ? undefined : [{ name: 'E-Mail (mbox, eml, emlx)', extensions: ['mbox', 'eml', 'emlx', '*'] }]
    });
    if (canceled || !filePaths.length) return null;
    return mail.importFiles(id, folder, filePaths, (done, total) => toMainWindow('progress', { done, total }));
  });

  // Choose files to attach; only paths are returned to the renderer.
  handle('dialog:pickFiles', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, { properties: ['openFile', 'multiSelections'] });
    return canceled ? [] : filePaths.map((p) => ({ path: p, name: path.basename(p), size: fs.statSync(p).size }));
  });
  // Choose pictures to place into the text of a message. They are returned
  // as data: URLs (the composer shows them directly; sending turns them into
  // inline parts, see mail.js inlineDataImages). Too large files are skipped.
  handle('dialog:pickImages', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] }]
    });
    if (canceled) return [];
    return filePaths.map((p) => imageDataUrl(p)).filter(Boolean);
  }, true);

  // Spelling check: the languages Chromium can check and the chosen ones.
  handle('spell:languages', () => spellLanguages());
  handle('spell:set', (codes) => {
    const s = store.getSettings();
    const saved = store.saveSettings({ ...s, spellLanguages: Array.isArray(codes) ? codes : [] });
    applySpellLanguages(saved.spellLanguages);
    return spellLanguages();
  });

  // Size and name of dropped files (the renderer only knows their paths).
  handle('files:info', (paths) => paths
    .filter((p) => typeof p === 'string' && fs.existsSync(p) && fs.statSync(p).isFile())
    .map((p) => ({ path: p, name: path.basename(p), size: fs.statSync(p).size })));

  // Every main window looks for new mail and may ask for the same
  // notification: the same text within 15 seconds is shown only once.
  const recentNotes = new Map();
  handle('app:notify', (title, body) => {
    const key = `${title}\n${body}`;
    const now = Date.now();
    for (const [k, at] of recentNotes) if (now - at > 15000) recentNotes.delete(k);
    if (recentNotes.has(key)) return;
    recentNotes.set(key, now);
    if (Notification.isSupported()) {
      const n = new Notification({ title, body, silent: false });
      n.on('click', () => tray.showWindow());
      n.show();
    }
  });
  handle('app:openExternal', (url) => { if (/^https?:/i.test(url)) shell.openExternal(url); });

  // Update function (see updater.js)
  handle('update:check', () => updater.check(true));
  handle('update:download', () => updater.download());
  handle('update:install', () => updater.install());
  // A message body for the reading pane: returns a one-off address the
  // sandboxed iframe loads (see bodyview.js for why srcdoc is not enough).
  // "Open in new window" on a folder: another main window showing it.
  handle('window:openMain', (view) => {
    const ok = view && typeof view === 'object' && ['folder', 'unified', 'smart'].includes(view.type);
    createWindow(ok ? JSON.parse(JSON.stringify(view)) : null);
    return true;
  });
  handle('view:body', (event, html, remote) => bodyview.add(event.sender, html, remote), true);
  // The text selected in a message body (reply quotes only that). The body
  // runs in a sandboxed iframe without scripts and from another origin, so
  // the window cannot read the selection itself (see bodyselection.js).
  handle('view:selection', (event, url) => {
    if (typeof url !== 'string' || !url.startsWith('mailspace-view://')) return null;
    return require('./bodyselection').readSelection(event.sender, url);
  }, true);
}

/**
 * Native application menu with the usual mail shortcuts (Thunderbird-like).
 *
 * Every entry gets a label from i18n.js. Electron's standard entries
 * ("role" items such as Undo, Zoom or the Window menu) would otherwise be
 * labelled in English on Windows and Linux, whatever language is chosen;
 * the role is kept, so they still behave exactly like the system's own.
 */
/** Menu commands a message window handles itself (all others go to the main window). */
const MESSAGE_WINDOW_COMMANDS = new Set(['reply', 'replyAll', 'forward', 'delete', 'junk', 'notJunk', 'print', 'savePdf', 'block', 'addSender']);

function buildMenu() {
  // Commands go to the focused message window if there is one (it handles
  // print, reply, ...), otherwise to the main window.
  const send = (cmd) => (_item, win) => {
    if (win && messageWindows.has(win) && MESSAGE_WINDOW_COMMANDS.has(cmd)) win.webContents.send('menu', cmd);
    else { if (win && messageWindows.has(win)) tray.showWindow(); toMainWindow('menu', cmd); }
  };
  // Undo / redo: in a text field the field's own undo, otherwise the last
  // action on messages (delete, move, ...) - the main window decides.
  const edit = (cmd) => (_item, win) => {
    const target = win || mainWindow;
    if (target && messageWindows.has(target)) target.webContents[cmd]();
    else target?.webContents.send('menu', cmd);
  };
  const template = menuTemplate(translator(), process.platform === 'darwin', {
    send, edit,
    quit: () => { app.isQuitting = true; app.quit(); },
    checkUpdates: () => updater.check(true),
    newWindow: () => createWindow(),
    settings: store.getSettings()
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Hardening for every window: no <webview> tags, and no web permissions
// (camera, microphone, location, notifications, ...) - MailSpace's pages
// need none of them; notifications are shown by the main process.
app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (e) => e.preventDefault());
  // Right-click into a text field or on selected text: spelling
  // suggestions and edit commands in the program's language (Electron has
  // no context menu of its own). Lists and folders have their own menus.
  contents.on('context-menu', (_ev, params) => {
    const items = contextMenuTemplate(translator(), params, contents);
    if (items) Menu.buildFromTemplate(items).popup({ window: BrowserWindow.fromWebContents(contents) || undefined });
  });
});
app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  bodyview.install(protocol);
  applySpellLanguages(store.getSettings().spellLanguages);
});

/** Image types the composer accepts, by file extension. */
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
/** Largest picture placed into a message (bigger ones belong in attachments). */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * Read a picture file as { name, size, url } with a data: URL, or null when
 * it is no known image type or too large.
 */
function imageDataUrl(file) {
  const type = IMAGE_TYPES[path.extname(file).slice(1).toLowerCase()];
  if (!type) return null;
  const size = fs.statSync(file).size;
  if (size > MAX_IMAGE_BYTES) return { name: path.basename(file), size, tooLarge: true };
  return { name: path.basename(file), size, url: `data:${type};base64,${fs.readFileSync(file).toString('base64')}` };
}

/**
 * Languages of the spelling check. macOS checks with the system's own
 * service (the language follows the system), so there is nothing to choose.
 * @returns {{supported: boolean, available: string[], current: string[]}}
 */
function spellLanguages() {
  if (process.platform === 'darwin') return { supported: false, available: [], current: [] };
  const ses = session.defaultSession;
  return { supported: true, available: ses.availableSpellCheckerLanguages || [], current: ses.getSpellCheckerLanguages() };
}

/**
 * Switch the spelling check to the chosen languages (only those Chromium
 * offers). An empty choice goes back to the operating system's language.
 * Chromium downloads the dictionaries itself the first time.
 */
function applySpellLanguages(codes) {
  if (process.platform === 'darwin') return;
  const ses = session.defaultSession;
  const available = ses.availableSpellCheckerLanguages || [];
  let chosen = (codes || []).filter((c) => available.includes(c));
  if (!chosen.length) {
    // The system language, as Chromium names it ("de-DE", else "de").
    const locale = app.getLocale();
    const base = locale.split('-')[0];
    chosen = [available.find((c) => c === locale) || available.find((c) => c === base) || available.find((c) => c.startsWith(`${base}-`))].filter(Boolean);
  }
  try { if (chosen.length) ses.setSpellCheckerLanguages(chosen); } catch { /* an unknown language must not break the start */ }
}

// macOS delivers mailto: links through "open-url" (also before "ready").
app.on('open-url', (e, url) => { e.preventDefault(); openMailto(url); });
// ... and files opened with MailSpace (.eml) through "open-file".
app.on('open-file', (e, file) => { e.preventDefault(); if (/\.eml$/i.test(file)) openEmlFile(file); });

/*
 * Message bodies are shown in a sandboxed iframe (no scripts, own strict
 * policy). Recent Chromium versions move such iframes into a process of
 * their own. On macOS and Windows (drawing with the graphics card) the
 * content of that process was no longer painted after the reading pane had
 * been hidden once (deleting or moving a message): every following message
 * showed subject and sender but no text, until a restart. The iframe is
 * therefore drawn in the window's own process again, as Chromium did by
 * default until 2023; the sandbox and the content policy of the iframe are
 * unchanged. (The renderer also creates a fresh iframe for every message,
 * see MailRender.showInFrame.)
 */
app.commandLine.appendSwitch('disable-features', 'IsolateSandboxedIframes');

// Only one instance should access the local store at a time.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  pendingMailto = parseMailto(fromArgv(process.argv));
  const startEml = emlFromArgv(process.argv);
  if (startEml) pendingEml.push(startEml);
  app.on('second-instance', (_e, argv) => {
    const url = fromArgv(argv);
    const eml = emlFromArgv(argv);
    if (url) openMailto(url);
    else if (eml) openEmlFile(eml);
    else tray.showWindow();
  });
  // Messages held back for "Undo send" are sent before MailSpace ends (at
  // most 20 seconds; whatever is left is sent at the next start).
  let heldFlushed = false;
  app.on('before-quit', (e) => {
    app.isQuitting = true;
    if (heldFlushed || !scheduler.hasHeld()) return;
    e.preventDefault();
    heldFlushed = true;
    Promise.race([scheduler.sendHeldNow().catch(() => {}), new Promise((r) => setTimeout(r, 20000))])
      .finally(() => app.quit());
  });
  app.whenReady().then(async () => {
    // Portable mode: the master password first (portable-window.js).
    await portableWindow.ensureUnlocked();
    const settings = store.getSettings();
    nativeTheme.themeSource = settings.theme;
    registerIpc();
    buildMenu();
    createWindow();
    tray.init({ window: () => mainWindow, t: translator(), send: (cmd) => toMainWindow('menu', cmd), enabled: settings.showTray !== false });

    // Push: IMAP IDLE tells the window about new messages immediately.
    watcher.init((event) => toWindow('mail:changed', event));
    // Offline / online again: the window shows a note and keeps using the cache.
    mail.events.on('offline', (accountId, offline) => toWindow('mail:offline', { accountId, offline }));
    mail.events.on('offlineProgress', (p) => toWindow('offline:progress', p));

    // Send later / snooze.
    scheduler.init((event) => {
      toWindow('scheduled', event);
      if (event.type === 'returned' || event.type === 'sent') toWindow('mail:changed', { accountId: event.accountId });
    });

    // Updates: forward status events to the window; check automatically a
    // little after start-up and then every twelve hours (if enabled).
    updater.init((event) => toWindow('update', event));
    // Cleaning up old trash/junk (per account, see mail.cleanup) and the
    // synchronisation of the address book: a little after start-up, then
    // every six hours. Errors (offline etc.) are tried again next time.
    const housekeeping = async () => {
      for (const a of store.listAccounts()) {
        if (a.cleanup?.trash > 0 || a.cleanup?.junk > 0) await mail.cleanup(a.id).catch(() => {});
      }
      const syncId = store.getSettings().contactsSync?.accountId;
      if (syncId && store.listAccounts().some((a) => a.id === syncId)) {
        const account = store.getAccount(syncId);
        await contactsSync.sync(syncId, {
          ensureFolder: mail.ensureFolder, listMessages: mail.listMessages,
          getRaw: mail.rawMessage, append: mail.appendRaw, expunge: mail.expungeRaw
        }, account.email).then(() => toWindow('contacts:changed')).catch(() => {});
      }
    };
    setTimeout(housekeeping, 2 * 60 * 1000);
    setInterval(housekeeping, 6 * 60 * 60 * 1000);
    // Linked address books (two-way, point 31): more often, so that changes
    // made on the phone soon appear here: two minutes after start-up, then
    // every 30 minutes (and 15 seconds after every change made here).
    setTimeout(() => syncContactLinks().catch(() => {}), 2 * 60 * 1000);
    setInterval(() => syncContactLinks().catch(() => {}), 30 * 60 * 1000);
    // System search files: a minute after start-up, then every ten minutes
    // (only new and changed messages are written).
    setTimeout(() => updateSystemIndex().catch(() => {}), 60 * 1000);
    setInterval(() => updateSystemIndex().catch(() => {}), 10 * 60 * 1000);
    // .eml files given at start-up (Windows, Linux) or before the window
    // was ready (macOS): as soon as the window has loaded.
    mainWindow?.webContents.once('did-finish-load', () => { for (const f of pendingEml.splice(0)) openEmlFile(f); });
    const autoCheck = () => { if (store.getSettings().autoUpdate) updater.check(false); };
    setTimeout(autoCheck, 10 * 1000);
    setInterval(autoCheck, 12 * 60 * 60 * 1000);

    app.on('activate', () => { if (!mainWindows.size) createWindow(); else tray.showWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('will-quit', () => {
    scheduler.stop();
    watcher.stopAll();
    // End the background processes (accounts, cache, search, import/export).
    host.stopAll();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
}
