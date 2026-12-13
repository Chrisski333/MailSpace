'use strict';
/**
 * Update function.
 *
 * MailSpace looks for new versions in the GitHub releases of its repository.
 *
 *  - Windows (NSIS installer), Linux AppImage, .deb, .rpm and .pacman:
 *    the update is downloaded and installed with electron-updater. On Linux
 *    package installs the system asks for the administrator password
 *    (pkexec/sudo), exactly like a normal package update.
 *  - macOS (unsigned builds cannot use Squirrel.Mac), the Windows portable
 *    executable and development runs: MailSpace only reports the new version
 *    and opens the download page in the browser.
 *
 * Nothing is downloaded without the user's consent (autoDownload = false).
 * No personal data is sent - only the usual anonymous HTTPS requests to
 * GitHub for the release metadata.
 */
const { app, shell } = require('electron');

/** Public repository the releases are published to. */
const REPO = { owner: 'Chrisski333', repo: 'MailSpace' };
const RELEASES_URL = `https://github.com/${REPO.owner}/${REPO.repo}/releases/latest`;

let autoUpdater = null;     // electron-updater instance, if usable here
let send = () => {};        // pushes status events to the renderer
let checking = false;
let quiet = false;          // an automatic check is running: errors stay silent

/** Can this installation update itself in place? */
function canSelfUpdate() {
  if (!app.isPackaged) return false;
  if (process.platform === 'darwin') return false;                 // unsigned build
  if (process.env.PORTABLE_EXECUTABLE_DIR) return false;           // Windows portable
  if (process.platform === 'linux' && !process.env.APPIMAGE) {
    // deb/rpm/pacman builds contain a "package-type" marker file.
    try { require('node:fs').accessSync(require('node:path').join(process.resourcesPath, 'package-type')); }
    catch { return false; }
  }
  return true;
}

/** Compare two "x.y.z" versions; returns >0 when a is newer than b. */
function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

/** Ask the GitHub API for the newest release (used where self-update is impossible). */
async function latestRelease() {
  const res = await fetch(`https://api.github.com/repos/${REPO.owner}/${REPO.repo}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'MailSpace-Updater' }
  });
  if (res.status === 404) return null; // no release published yet
  if (!res.ok) throw Object.assign(new Error(`GitHub returned ${res.status}`), { code: 'UPDATE_CHECK', vars: { detail: `GitHub ${res.status}` } });
  const json = await res.json();
  return json.tag_name ? { version: String(json.tag_name).replace(/^v/, '') } : null;
}

/**
 * Initialise the updater.
 * @param {(event:object) => void} notify callback that forwards status
 *        events ({state, version, percent, error, canInstall}) to the UI
 */
function init(notify) {
  send = notify;
  if (!canSelfUpdate()) return;
  ({ autoUpdater } = require('electron-updater'));
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = null; // keep logs out of the user's disk
  autoUpdater.on('download-progress', (p) => send({ state: 'downloading', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (info) => send({ state: 'ready', version: info.version }));
  // electron-updater also reports failed checks here: not for automatic ones.
  autoUpdater.on('error', (err) => { if (!quiet) send({ state: 'error', error: err?.message || String(err) }); });
}

/**
 * Look for a newer version.
 * @param {boolean} manual true when started by the user (then "up to date"
 *        and errors are reported; automatic checks stay silent)
 */
async function check(manual = false) {
  if (checking) return;
  checking = true;
  quiet = !manual;
  try {
    let info;
    if (autoUpdater) {
      const result = await autoUpdater.checkForUpdates();
      info = result?.updateInfo ? { version: result.updateInfo.version } : null;
    } else {
      info = await latestRelease();
    }
    if (info && compareVersions(info.version, app.getVersion()) > 0) {
      send({ state: 'available', version: info.version, canInstall: !!autoUpdater });
    } else if (manual) {
      send({ state: 'current', version: app.getVersion() });
    }
  } catch (err) {
    if (manual) send({ state: 'error', error: err.message });
  } finally {
    checking = false;
    quiet = false;
  }
}

/** Download the update (self-update) or open the download page. */
async function download() {
  if (!autoUpdater) {
    shell.openExternal(RELEASES_URL);
    return;
  }
  send({ state: 'downloading', percent: 0 });
  try {
    await autoUpdater.downloadUpdate();
  } catch (err) {
    send({ state: 'error', error: err.message });
  }
}

/** Quit and install a downloaded update. */
function install() {
  if (autoUpdater) autoUpdater.quitAndInstall(false, true);
}

module.exports = { init, check, download, install, compareVersions };
