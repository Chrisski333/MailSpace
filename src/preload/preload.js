'use strict';
/**
 * Preload script: the only bridge between the sandboxed renderer and the
 * main process. It exposes a narrow, explicit API on `window.mailspace`;
 * the renderer never gets direct access to Node.js or ipcRenderer.
 */
const { contextBridge, ipcRenderer } = require('electron');

/** Invoke an IPC channel and unwrap the {ok, data, error} envelope. */
async function call(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res.ok) {
    const err = new Error(res.error);
    err.code = res.code;
    throw err;
  }
  return res.data;
}

contextBridge.exposeInMainWorld('mailspace', {
  info: () => call('app:info'),
  guessProvider: (email) => call('app:guessProvider', email),
  notify: (title, body) => call('app:notify', title, body),
  openExternal: (url) => call('app:openExternal', url),

  getSettings: () => call('settings:get'),
  saveSettings: (s) => call('settings:save', s),

  listAccounts: () => call('accounts:list'),
  saveAccount: (a) => call('accounts:save', a),
  deleteAccount: (id) => call('accounts:delete', id),
  testAccount: (id) => call('accounts:test', id),
  setAccountGroups: (mapping) => call('accounts:setGroups', mapping),
  reorderAccounts: (ids) => call('accounts:reorder', ids),
  oauthSignIn: (provider, email) => call('accounts:oauth', provider, email),

  folders: (id) => call('mail:folders', id),
  list: (id, folder, page, query) => call('mail:list', id, folder, page, query),
  get: (id, folder, uid) => call('mail:get', id, folder, uid),
  setFlags: (id, folder, uid, flags) => call('mail:flags', id, folder, uid, flags),
  move: (id, folder, uid, target) => call('mail:move', id, folder, uid, target),
  remove: (id, folder, uid) => call('mail:delete', id, folder, uid),
  send: (id, message) => call('mail:send', id, message),
  saveAttachment: (id, folder, uid, index) => call('mail:saveAttachment', id, folder, uid, index),
  pickFiles: () => call('dialog:pickFiles'),

  checkUpdates: () => call('update:check'),
  downloadUpdate: () => call('update:download'),
  installUpdate: () => call('update:install'),
  /** Subscribe to update status events ({state, version, percent, error}). */
  onUpdate: (cb) => ipcRenderer.on('update', (_e, ev) => cb(ev)),

  /** Subscribe to commands from the native menu. */
  onMenu: (cb) => ipcRenderer.on('menu', (_e, cmd) => cb(cmd))
});
