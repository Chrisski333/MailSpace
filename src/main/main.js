'use strict';
/**
 * MailSpace - Electron main process.
 *
 * Responsibilities:
 *  - create the application window with a hardened configuration
 *    (context isolation, sandbox, no Node.js in the renderer),
 *  - expose a small, explicit IPC API to the renderer (see preload.js),
 *  - delegate all mail work to mail.js and all storage to store.js.
 */
const path = require('node:path');
const fs = require('node:fs');
const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, Menu, Notification } = require('electron');
const store = require('./store');
const mail = require('./mail');
const oauth = require('./oauth');
const { PROVIDERS, guessProvider } = require('./providers');
const i18n = require('../shared/i18n');
const updater = require('./updater');

/** Translation function for the native menu, following the UI language. */
function menuTranslator() {
  return i18n.translator(i18n.resolveLanguage(store.getSettings().language, app.getLocale()));
}

let mainWindow = null;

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
    if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); }
  });
}

/** Wrap an IPC handler so that errors reach the renderer as plain messages. */
function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      // `code` lets the renderer show a translated, more helpful message.
      return { ok: false, error: err?.message || String(err), code: err?.code || '' };
    }
  });
}

/** Register all IPC endpoints used by the renderer. */
function registerIpc() {
  handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    encryption: store.isEncryptionAvailable(),
    locale: app.getLocale(),
    providers: PROVIDERS
  }));
  handle('app:guessProvider', (email) => guessProvider(email));

  handle('settings:get', () => store.getSettings());
  handle('settings:save', (s) => {
    const saved = store.saveSettings(s);
    nativeTheme.themeSource = saved.theme;
    buildMenu(); // the menu follows the selected language
    return saved;
  });

  handle('accounts:list', () => store.listAccounts());
  handle('accounts:save', async (account) => {
    const id = store.saveAccount(account);
    await mail.disconnect(id);
    return id;
  });
  handle('accounts:delete', async (id) => {
    await mail.disconnect(id);
    mail.purgeLocal(id);
    store.deleteAccount(id);
  });
  handle('accounts:test', (id) => mail.testAccount(id));
  handle('accounts:setGroups', (mapping) => store.setAccountGroups(mapping));
  handle('accounts:reorder', (ids) => store.reorderAccounts(ids));
  // Browser sign-in. Returns the secret to store and the address of the
  // account that was actually chosen in the browser.
  handle('accounts:oauth', async (provider, email) => {
    const tokens = await oauth.signIn(provider, email);
    return { secret: JSON.stringify({ refreshToken: tokens.refreshToken }), email: tokens.email };
  });

  handle('mail:folders', (id) => mail.listFolders(id));
  handle('mail:list', (id, folder, page, query) => mail.listMessages(id, folder, page, query));
  handle('mail:get', (id, folder, uid) => mail.getMessage(id, folder, uid));
  handle('mail:flags', (id, folder, uid, flags) => mail.setFlags(id, folder, uid, flags));
  handle('mail:move', (id, folder, uid, target) => mail.moveMessage(id, folder, uid, target));
  handle('mail:delete', (id, folder, uid) => mail.deleteMessage(id, folder, uid));
  handle('mail:send', (id, message) => mail.sendMail(id, message));

  // Save an attachment via the native "Save as" dialog.
  handle('mail:saveAttachment', async (id, folder, uid, index) => {
    const att = await mail.getAttachment(id, folder, uid, index);
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      defaultPath: path.join(app.getPath('downloads'), path.basename(att.filename))
    });
    if (canceled || !filePath) return false;
    fs.writeFileSync(filePath, att.content);
    return true;
  });

  // Choose files to attach; only paths are returned to the renderer.
  handle('dialog:pickFiles', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, { properties: ['openFile', 'multiSelections'] });
    return canceled ? [] : filePaths.map((p) => ({ path: p, name: path.basename(p), size: fs.statSync(p).size }));
  });

  handle('app:notify', (title, body) => {
    if (Notification.isSupported()) new Notification({ title, body, silent: false }).show();
  });
  handle('app:openExternal', (url) => { if (/^https?:/i.test(url)) shell.openExternal(url); });

  // Update function (see updater.js)
  handle('update:check', () => updater.check(true));
  handle('update:download', () => updater.download());
  handle('update:install', () => updater.install());
}

/** Native application menu with the usual mail shortcuts. */
function buildMenu() {
  const send = (cmd) => () => mainWindow?.webContents.send('menu', cmd);
  const isMac = process.platform === 'darwin';
  const t = menuTranslator();
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { label: t('menuFile'), submenu: [
      { label: t('newMessage'), accelerator: 'CmdOrCtrl+N', click: send('compose') },
      { label: t('addAccount') + '…', click: send('addAccount') },
      { label: t('manageGroups') + '…', click: send('groups') },
      { type: 'separator' },
      { label: t('settings') + '…', accelerator: 'CmdOrCtrl+,', click: send('settings') },
      { type: 'separator' },
      isMac ? { role: 'close' } : { role: 'quit' }
    ] },
    { role: 'editMenu' },
    { label: t('menuMessage'), submenu: [
      { label: t('getMail'), accelerator: 'CmdOrCtrl+Shift+N', click: send('refresh') },
      { label: t('reply'), accelerator: 'CmdOrCtrl+R', click: send('reply') },
      { label: t('replyAll'), accelerator: 'CmdOrCtrl+Shift+R', click: send('replyAll') },
      { label: t('forward'), accelerator: 'CmdOrCtrl+Shift+F', click: send('forward') },
      { type: 'separator' },
      { label: t('toggleFlag'), accelerator: 'CmdOrCtrl+Shift+L', click: send('flag') },
      { label: t('markUnread'), accelerator: 'CmdOrCtrl+Shift+U', click: send('unread') }
    ] },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    { role: 'help', submenu: [
      { label: t('checkUpdates'), click: () => updater.check(true) }
    ] }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Only one instance should access the local store at a time.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (mainWindow) { mainWindow.restore(); mainWindow.focus(); } });
  app.whenReady().then(() => {
    nativeTheme.themeSource = store.getSettings().theme;
    registerIpc();
    buildMenu();
    createWindow();

    // Updates: forward status events to the window; check automatically a
    // little after start-up and then every twelve hours (if enabled).
    updater.init((event) => mainWindow?.webContents.send('update', event));
    const autoCheck = () => { if (store.getSettings().autoUpdate) updater.check(false); };
    setTimeout(autoCheck, 10 * 1000);
    setInterval(autoCheck, 12 * 60 * 60 * 1000);

    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
