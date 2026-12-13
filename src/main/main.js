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
const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, Menu, Notification, clipboard, session } = require('electron');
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

/** Translation function for native UI, following the UI language. */
function translator() {
  return i18n.translator(i18n.resolveLanguage(store.getSettings().language, app.getLocale()));
}

let mainWindow = null;
/** mailto: link received before the window was ready. */
let pendingMailto = null;

/** Temporary folder for attachment previews and reopened drafts. */
const tempDir = path.join(os.tmpdir(), `mailspace-${process.pid}`);

/** Send an event to the window (if it exists). */
const toWindow = (channel, ...args) => mainWindow?.webContents.send(channel, ...args);

/** Create the main window. */
function createWindow() {
  mainWindow = new BrowserWindow({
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

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // Never navigate the app window away; open web links in the browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openLink(url, mainWindow);
    return { action: 'deny' };
  });
  // The window never navigates itself (not even to another local file):
  // links are passed to openLink (browser, composer or warning).
  mainWindow.webContents.on('will-navigate', (e, url) => { e.preventDefault(); openLink(url, mainWindow); });

  // "Keep running in the tray": closing the window only hides it.
  mainWindow.on('close', (e) => {
    if (!app.isQuitting && store.getSettings().closeToTray && tray.hasTray()) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

/** Open the composer for a mailto: link (now or as soon as the window is ready). */
function openMailto(url) {
  const fields = parseMailto(url);
  if (!fields) return;
  if (mainWindow && !mainWindow.webContents.isLoading()) {
    tray.showWindow();
    toWindow('mailto', fields);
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
    buttons: [t('copyDetails'), 'OK'],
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
      return { ok: true, data: await (withEvent ? fn(event, ...args) : fn(...args)) };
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
    : reason === 'punycode' ? t('linkWarnPunycode', { host }) : t('linkWarnIp', { host });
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

/** Open a message in a window of its own. */
function openMessageWindow(accountId, folder, uid) {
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
    query: { account: String(accountId), folder: String(folder), uid: JSON.stringify(uid) }
  });
  win.webContents.setWindowOpenHandler(({ url }) => { openLink(url, win); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { e.preventDefault(); openLink(url, win); });
  // The message may have been read, deleted or answered: refresh the list.
  win.on('closed', () => { messageWindows.delete(win); toWindow('mail:changed', { accountId }); });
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
    defaultMail: isDefaultMail()
  }));
  handle('app:guessProvider', (email) => guessProvider(email));
  handle('app:setDefaultMail', () => setDefaultMail());
  handle('app:pendingMailto', () => { const m = pendingMailto; pendingMailto = null; return m; });
  handle('app:badge', (count, overlay) => tray.setUnread(count, overlay));

  handle('settings:get', () => store.getSettings());
  handle('settings:save', (s) => {
    const saved = store.saveSettings(s);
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
  handle('mail:move', (id, folder, uid, target) => mail.moveMessage(id, folder, uid, target));
  handle('mail:delete', (id, folder, uid) => mail.deleteMessage(id, folder, uid));
  handle('mail:send', (id, message) => mail.sendMail(id, message));
  handle('mail:saveDraft', (id, message, previous) => mail.saveDraft(id, message, previous));
  handle('mail:deleteDraft', (id, draft) => mail.deleteDraft(id, draft));
  handle('mail:draftAttachments', (id, folder, uid) => mail.extractAttachments(id, folder, uid, freshTempDir()));
  handle('mail:createFolder', (id, parent, name) => mail.createFolder(id, parent, name));
  handle('mail:renameFolder', (id, folder, name) => mail.renameFolder(id, folder, name));
  handle('mail:deleteFolder', (id, folder) => mail.deleteFolder(id, folder));

  // Spam: move to the spam folder (and back with "Not spam").
  handle('mail:spam', (id, folder, uid, info) => mail.markSpam(id, folder, uid, info));
  handle('mail:notSpam', (id, folder, uid, info) => mail.unmarkSpam(id, folder, uid, info));

  // Local cache: instant start, full-text search, settings.
  handle('cache:folders', (id) => mail.cachedFolders(id));
  handle('cache:list', (id, folder) => mail.cachedList(id, folder));
  handle('cache:search', (ids, query) => mail.searchAll(ids, query));
  handle('cache:stats', () => mail.cacheStats());
  handle('cache:clear', () => mail.clearCache());

  // Print / PDF, separate message windows
  handle('mail:print', (event, html, mode, title) => printPage(html, mode === 'pdf' ? 'pdf' : 'print', title, senderWindow(event)), true);
  handle('window:openMessage', (id, folder, uid) => openMessageWindow(id, folder, uid));
  // Reply/forward from a message window: the composer is in the main window.
  handle('window:compose', (kind, id, folder, uid) => {
    tray.showWindow();
    toWindow('composeFor', { kind, accountId: id, folder, uid });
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
  handle('schedule:send', (id, message, at) => scheduler.scheduleSend(id, message, at));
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
    return true;
  });

  // Preview: images come back as data URL, PDFs open in a viewer window.
  handle('mail:previewAttachment', async (id, folder, uid, index) => {
    const att = await mail.getAttachment(id, folder, uid, index);
    const type = String(att.contentType || '').toLowerCase();
    if (/^image\/(png|jpe?g|gif|webp|bmp|avif)$/.test(type)) {
      return { kind: 'image', filename: att.filename, url: `data:${type};base64,${att.content.toString('base64')}` };
    }
    if (type === 'application/pdf' || /\.pdf$/i.test(att.filename)) {
      const file = path.join(freshTempDir(), safeFileName(att.filename, 'document.pdf'));
      fs.writeFileSync(file, att.content, { mode: 0o600 });
      showPdf(file, att.filename);
      return { kind: 'pdf' };
    }
    return { kind: 'none' };
  });

  // Export a folder as mbox / import messages.
  handle('mail:exportFolder', async (id, folder, name) => {
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      defaultPath: path.join(app.getPath('documents'), `${String(name || 'mailbox').replace(/[\\/:*?"<>|]/g, '_')}.mbox`),
      filters: [{ name: 'mbox', extensions: ['mbox'] }]
    });
    if (canceled || !filePath) return null;
    return mail.exportFolder(id, folder, filePath, (done, total) => toWindow('progress', { done, total }));
  });
  handle('mail:importMessages', async (id, folder, asFolder) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      properties: asFolder ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'],
      filters: asFolder ? undefined : [{ name: 'E-Mail (mbox, eml, emlx)', extensions: ['mbox', 'eml', 'emlx', '*'] }]
    });
    if (canceled || !filePaths.length) return null;
    return mail.importFiles(id, folder, filePaths, (done, total) => toWindow('progress', { done, total }));
  });

  // Choose files to attach; only paths are returned to the renderer.
  handle('dialog:pickFiles', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, { properties: ['openFile', 'multiSelections'] });
    return canceled ? [] : filePaths.map((p) => ({ path: p, name: path.basename(p), size: fs.statSync(p).size }));
  });
  // Size and name of dropped files (the renderer only knows their paths).
  handle('files:info', (paths) => paths
    .filter((p) => typeof p === 'string' && fs.existsSync(p) && fs.statSync(p).isFile())
    .map((p) => ({ path: p, name: path.basename(p), size: fs.statSync(p).size })));

  handle('app:notify', (title, body) => {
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
}

/** Native application menu with the usual mail shortcuts (Thunderbird-like). */
function buildMenu() {
  // Commands go to the focused message window if there is one (it handles
  // print, reply, ...), otherwise to the main window.
  const send = (cmd) => (_item, win) => {
    if (win && messageWindows.has(win)) win.webContents.send('menu', cmd);
    else toWindow('menu', cmd);
  };
  const isMac = process.platform === 'darwin';
  const t = translator();
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { label: t('menuFile'), submenu: [
      { label: t('newMessage'), accelerator: 'CmdOrCtrl+N', click: send('compose') },
      { label: t('addAccount') + '…', click: send('addAccount') },
      { label: t('manageGroups') + '…', click: send('groups') },
      { type: 'separator' },
      { label: t('importExport'), submenu: [
        { label: t('importThunderbird') + '…', click: send('importThunderbird') },
        { label: t('importMessages') + '…', click: send('importMessages') },
        { label: t('exportFolder') + '…', click: send('exportFolder') },
        { type: 'separator' },
        { label: t('backup') + '…', click: send('backup') },
        { label: t('restore') + '…', click: send('restore') }
      ] },
      { label: t('scheduled') + '…', click: send('scheduled') },
      { type: 'separator' },
      { label: t('print'), accelerator: 'CmdOrCtrl+P', click: send('print') },
      { label: t('savePdf'), accelerator: 'CmdOrCtrl+Shift+P', click: send('savePdf') },
      { type: 'separator' },
      { label: t('settings') + '…', accelerator: 'CmdOrCtrl+,', click: send('settings') },
      { type: 'separator' },
      isMac ? { role: 'close' } : { label: t('quit'), accelerator: 'CmdOrCtrl+Q', click: () => { app.isQuitting = true; app.quit(); } }
    ] },
    { role: 'editMenu' },
    { label: t('menuMessage'), submenu: [
      { label: t('getMail'), accelerator: 'CmdOrCtrl+Shift+T', click: send('refresh') },
      { label: t('reply'), accelerator: 'CmdOrCtrl+R', click: send('reply') },
      { label: t('replyAll'), accelerator: 'CmdOrCtrl+Shift+R', click: send('replyAll') },
      { label: t('forward'), accelerator: 'CmdOrCtrl+L', click: send('forward') },
      { label: t('openInWindow'), click: send('openWindow') },
      { type: 'separator' },
      { label: t('toggleFlag'), click: send('flag') },
      { label: t('markUnread'), click: send('unread') },
      { label: t('snooze') + '…', click: send('snooze') },
      { type: 'separator' },
      { label: t('markSpam'), click: send('junk') },
      { label: t('notSpam'), click: send('notJunk') }
    ] },
    { label: t('menuView'), submenu: [
      { label: t('conversationView'), click: send('toggleThreads') },
      { type: 'separator' },
      { role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }
    ] },
    { role: 'windowMenu' },
    { role: 'help', submenu: [
      { label: t('shortcuts'), accelerator: 'F1', click: send('shortcuts') },
      { label: t('checkUpdates'), click: () => updater.check(true) }
    ] }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Hardening for every window: no <webview> tags, and no web permissions
// (camera, microphone, location, notifications, ...) - MailSpace's pages
// need none of them; notifications are shown by the main process.
app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (e) => e.preventDefault());
});
app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
});

// macOS delivers mailto: links through "open-url" (also before "ready").
app.on('open-url', (e, url) => { e.preventDefault(); openMailto(url); });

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
  app.on('second-instance', (_e, argv) => {
    const url = fromArgv(argv);
    if (url) openMailto(url);
    else tray.showWindow();
  });
  app.on('before-quit', () => { app.isQuitting = true; });
  app.whenReady().then(() => {
    const settings = store.getSettings();
    nativeTheme.themeSource = settings.theme;
    registerIpc();
    buildMenu();
    createWindow();
    tray.init({ window: () => mainWindow, t: translator(), send: (cmd) => toWindow('menu', cmd), enabled: settings.showTray !== false });

    // Push: IMAP IDLE tells the window about new messages immediately.
    watcher.init((event) => toWindow('mail:changed', event));
    // Offline / online again: the window shows a note and keeps using the cache.
    mail.events.on('offline', (accountId, offline) => toWindow('mail:offline', { accountId, offline }));

    // Send later / snooze.
    scheduler.init((event) => {
      toWindow('scheduled', event);
      if (event.type === 'returned' || event.type === 'sent') toWindow('mail:changed', { accountId: event.accountId });
    });

    // Updates: forward status events to the window; check automatically a
    // little after start-up and then every twelve hours (if enabled).
    updater.init((event) => toWindow('update', event));
    const autoCheck = () => { if (store.getSettings().autoUpdate) updater.check(false); };
    setTimeout(autoCheck, 10 * 1000);
    setInterval(autoCheck, 12 * 60 * 60 * 1000);

    app.on('activate', () => { if (!mainWindow) createWindow(); else tray.showWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('will-quit', () => {
    watcher.stopAll();
    // End the background processes (accounts, cache, search, import/export).
    host.stopAll();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
}
