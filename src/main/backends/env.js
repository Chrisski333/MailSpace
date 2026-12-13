'use strict';
/**
 * What the mail backends need from their surroundings: OAuth access tokens
 * and the user data directory.
 *
 * The backends run in a separate process per account (see
 * workers/host.js). Sign-in tokens, the encrypted account secrets
 * (Electron safeStorage) and the sign-in windows stay in the main process,
 * so inside an account process these functions ask the main process
 * (workers/account-service.js calls configure()). When the backends run in
 * the main process itself (no utility processes, e.g. in the unit tests)
 * they use oauth.js and Electron directly.
 */

// A utility process has process.parentPort; there oauth.js (which needs
// Electron's main-process modules) is never loaded.
const inUtility = !!process.parentPort;
const oauth = inUtility ? null : require('../oauth');
const electron = inUtility ? null : require('electron');

let impl = {
  /** A valid access token for an OAuth account (refreshed when necessary). */
  getAccessToken: (account) => oauth.getAccessToken(account),
  /** Forget the cached access token (the server refused it). */
  invalidate: async (accountId) => oauth.invalidate(accountId),
  /** Electron's user data directory. */
  userData: () => electron.app.getPath('userData')
};

/** Replace the functions (inside an account process). */
function configure(functions) {
  impl = { ...impl, ...functions };
}

module.exports = {
  configure,
  getAccessToken: (account) => impl.getAccessToken(account),
  invalidate: (accountId) => Promise.resolve(impl.invalidate(accountId)).catch(() => {}),
  userData: () => impl.userData()
};
