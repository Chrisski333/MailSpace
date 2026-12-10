'use strict';
/**
 * Unread counter in the Dock / taskbar and the tray (notification area) icon.
 *
 *  - macOS: number on the Dock icon (app.setBadgeCount).
 *  - Linux: launcher badge where the desktop supports it (Unity API, e.g.
 *    KDE Plasma, Ubuntu Dock); always in the tray tooltip.
 *  - Windows: overlay icon on the taskbar button. The renderer draws the
 *    small red circle with the number (it has a canvas), main applies it.
 */
const path = require('node:path');
const { app, Tray, Menu, nativeImage } = require('electron');

let tray = null;
let unread = 0;
let ctx = { window: () => null, t: (k) => k, send: () => {} };

const iconPath = path.join(__dirname, '..', 'renderer', 'icon.png');

/** Show and focus the main window. */
function showWindow() {
  const w = ctx.window();
  if (!w) return;
  if (w.isMinimized()) w.restore();
  w.show();
  w.focus();
}

function buildMenu() {
  const t = ctx.t;
  return Menu.buildFromTemplate([
    { label: t('trayOpen'), click: showWindow },
    { label: t('newMessage'), click: () => { showWindow(); ctx.send('compose'); } },
    { label: t('getMail'), click: () => ctx.send('refresh') },
    { type: 'separator' },
    { label: t('quit'), click: () => { app.isQuitting = true; app.quit(); } }
  ]);
}

function tooltip() {
  return unread ? `MailSpace – ${ctx.t('newMail', { n: unread })}` : 'MailSpace';
}

/** Create or remove the tray icon according to the settings. */
function update(enabled) {
  if (!enabled) {
    tray?.destroy();
    tray = null;
    return;
  }
  if (!tray) {
    const size = process.platform === 'darwin' ? 18 : process.platform === 'win32' ? 16 : 22;
    tray = new Tray(nativeImage.createFromPath(iconPath).resize({ width: size, height: size }));
    tray.on('click', showWindow);
  }
  tray.setToolTip(tooltip());
  tray.setContextMenu(buildMenu());
}

/**
 * Show the number of unread messages.
 * @param {number} count
 * @param {string} [overlayDataUrl] PNG for the Windows taskbar overlay
 */
function setUnread(count, overlayDataUrl) {
  unread = Math.max(0, count | 0);
  if (process.platform !== 'win32') app.setBadgeCount(unread);
  const w = ctx.window();
  if (process.platform === 'win32' && w) {
    const img = unread && overlayDataUrl ? nativeImage.createFromDataURL(overlayDataUrl) : null;
    w.setOverlayIcon(img, unread ? String(unread) : '');
  }
  if (tray) tray.setToolTip(tooltip());
}

/**
 * @param {{window:() => Electron.BrowserWindow|null, t:Function, send:(cmd:string) => void, enabled:boolean}} options
 */
function init(options) {
  ctx = options;
  update(options.enabled);
}

/** Re-translate the menu (language changed) and apply the setting. */
function refresh(enabled, t) {
  ctx.t = t;
  update(enabled);
}

module.exports = { init, refresh, setUnread, showWindow, hasTray: () => !!tray };
