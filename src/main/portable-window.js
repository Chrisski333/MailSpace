'use strict';
/**
 * The start window of the portable mode (see portable.js): asked before
 * the main window opens, so no account is touched before the secrets can
 * be read.
 *
 *  - First start: choose a master password (or consciously none) and, if
 *    MailSpace is also installed on this computer, take over its accounts,
 *    settings, address book and keys.
 *  - Every further start: enter the master password. "Forgot password"
 *    removes the stored passwords and tokens (see portable.forget).
 *
 * The window has its own small preload (preload/portable.js) with only the
 * two channels below; they answer nothing but this window.
 */
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, safeStorage, nativeTheme } = require('electron');
const portable = require('./portable');
const store = require('./store');
const keystore = require('./keystore');
const i18n = require('../shared/i18n');

/** userData of an installed MailSpace (the default, before setup()). */
let defaultUserData = '';
/** Remember the installed data folder before portable.setup() changes it. */
function rememberDefault() {
  try { defaultUserData = path.join(app.getPath('appData'), app.getName()); } catch { defaultUserData = ''; }
}

/** Language of the window: as in the settings, else the system's. */
function language() {
  let setting = 'auto';
  try { setting = store.getSettings().language; } catch { /* no data yet */ }
  // First start with an installed MailSpace on this computer: its language.
  const installed = setting === 'auto' && portable.installedData(defaultUserData);
  if (installed) {
    try { setting = JSON.parse(fs.readFileSync(path.join(installed, 'mailspace.json'), 'utf8')).settings?.language || 'auto'; } catch { /* keep auto */ }
  }
  return i18n.resolveLanguage(setting, app.getLocale());
}

/** After portable.js rewrote files: everybody reads them again. */
function reloadStores() {
  store.reload();
  keystore.reset();
}

/**
 * Take over the data of an installed MailSpace: copy the files, then
 * convert its secrets (protected by this computer's key store) to the
 * portable protection.
 */
function takeOver(from) {
  portable.copyInstalled(from);
  const dec = (s) => {
    if (s.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(s.slice(4), 'base64'));
    if (s.startsWith('b64:')) return Buffer.from(s.slice(4), 'base64').toString('utf8');
    return '';
  };
  portable.reencryptFiles(dec, (plain) => portable.encrypt(plain));
  reloadStores();
}

/**
 * Show the start window if the portable mode needs a password. Resolves
 * when MailSpace may go on; quits when the window is closed.
 */
function ensureUnlocked() {
  if (portable.needs() === 'none') {
    // No master password chosen: nothing to ask.
    if (portable.active() && !portable.unlocked()) portable.unlock('');
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      width: 460,
      height: 520,
      resizable: false,
      minimizable: false,
      maximizable: false,
      title: 'MailSpace',
      icon: path.join(__dirname, '..', 'renderer', 'icon.png'),
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#ffffff',
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'portable.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    win.setMenu(null);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    let done = false;
    const mine = (event) => event.sender === win.webContents;

    ipcMain.handle('portable:state', (event) => {
      if (!mine(event)) return null;
      return {
        needs: portable.needs(),
        language: language(),
        dir: portable.dataDir(),
        installed: !!portable.installedData(defaultUserData),
        keyStore: safeStorage.isEncryptionAvailable()
      };
    });
    ipcMain.handle('portable:submit', (event, req = {}) => {
      if (!mine(event)) return { ok: false };
      const password = String(req.password || '');
      try {
        if (req.mode === 'unlock') {
          if (!portable.unlock(password)) return { ok: false, error: 'wrong' };
        } else if (req.mode === 'create') {
          portable.create(password);
          const from = req.takeOver ? portable.installedData(defaultUserData) : null;
          if (from) takeOver(from);
        } else if (req.mode === 'forget') {
          portable.forget(password);
          reloadStores();
        } else {
          return { ok: false };
        }
      } catch (err) {
        return { ok: false, error: 'failed', detail: err.message };
      }
      done = true;
      finish();
      return { ok: true };
    });

    const finish = () => {
      ipcMain.removeHandler('portable:state');
      ipcMain.removeHandler('portable:submit');
      resolve();
      // Closed only after the main window exists (resolve() continues the
      // start-up first): otherwise "window-all-closed" would end MailSpace.
      setTimeout(() => { if (!win.isDestroyed()) win.destroy(); }, 0);
    };
    win.on('closed', () => {
      if (done) return;
      ipcMain.removeHandler('portable:state');
      ipcMain.removeHandler('portable:submit');
      app.quit();
    });
    win.loadFile(path.join(__dirname, '..', 'renderer', 'portable.html'));
  });
}

/**
 * Change the master password from the settings ('' = no password).
 * @returns {{converted: number}}
 */
function changePassword(password) {
  const converted = portable.changePassword(String(password || ''), store.decryptSecret);
  reloadStores();
  return { converted };
}

module.exports = { rememberDefault, ensureUnlocked, changePassword };
