'use strict';
/**
 * Preload script: the only bridge between the sandboxed renderer and the
 * main process. It exposes a narrow, explicit API on `window.mailspace`;
 * the renderer never gets direct access to Node.js or ipcRenderer.
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

/**
 * Invoke an IPC channel and unwrap the {ok, data, error} envelope.
 *
 * A failure is passed on as a plain object { message, code, vars }, not as
 * an Error: the contextBridge copies only the message of an Error into the
 * window and drops every other property - the window would then never see
 * the code it needs for a translated message (I18N.errorText) or for its
 * own handling (e.g. NOT_FOUND, NO_DRAFTS).
 */
async function call(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res.ok) {
    // eslint-disable-next-line no-throw-literal
    throw { name: 'MailSpaceError', message: res.error, code: res.code || '', vars: res.vars || null };
  }
  return res.data;
}

contextBridge.exposeInMainWorld('mailspace', {
  info: () => call('app:info'),
  guessProvider: (email) => call('app:guessProvider', email),
  discoverAccount: (email) => call('app:discoverAccount', email),
  notify: (title, body) => call('app:notify', title, body),
  openExternal: (url) => call('app:openExternal', url),
  setDefaultMail: () => call('app:setDefaultMail'),
  pendingMailto: () => call('app:pendingMailto'),
  setBadge: (count, overlay) => call('app:badge', count, overlay),
  // Portable mode: change or remove the master password (portable.js).
  portableChangePassword: (password) => call('portable:changePassword', password),

  getSettings: () => call('settings:get'),
  saveSettings: (s) => call('settings:save', s),

  listAccounts: () => call('accounts:list'),
  // Masked e-mail addresses of Fastmail (JMAP).
  maskedList: (id) => call('masked:list', id),
  copyText: (text) => call('clipboard:write', text),
  maskedCreate: (id, info, opts) => call('masked:create', id, info, opts),
  maskedSetState: (id, maskedId, value, email) => call('masked:setState', id, maskedId, value, email),
  saveAccount: (a) => call('accounts:save', a),
  deleteAccount: (id) => call('accounts:delete', id),
  testAccount: (id) => call('accounts:test', id),
  setAccountGroups: (mapping) => call('accounts:setGroups', mapping),
  reorderAccounts: (ids) => call('accounts:reorder', ids),
  oauthSignIn: (provider, email, api) => call('accounts:oauth', provider, email, api),
  thunderbirdProfiles: () => call('accounts:thunderbirdProfiles'),
  importThunderbird: (profilePath) => call('accounts:importThunderbird', profilePath),

  folders: (id) => call('mail:folders', id),
  list: (id, folder, page, query) => call('mail:list', id, folder, page, query),
  get: (id, folder, uid, opts) => call('mail:get', id, folder, uid, opts),
  contactHistory: (accountIds, addresses) => call('mail:contactHistory', accountIds, addresses),
  setFlags: (id, folder, uid, flags) => call('mail:flags', id, folder, uid, flags),
  setTags: (id, folder, uid, add, remove) => call('mail:tags', id, folder, uid, add, remove),
  move: (id, folder, uid, target) => call('mail:move', id, folder, uid, target),
  remove: (id, folder, uid) => call('mail:delete', id, folder, uid),
  emptyTrash: (id, folder) => call('mail:emptyTrash', id, folder),
  hiddenNotes: () => call('notes:hidden'),
  hideNote: (key) => call('notes:hide', key),
  clearNotes: (prefix) => call('notes:clear', prefix),
  send: (id, message) => call('mail:send', id, message),
  saveDraft: (id, message, previous) => call('mail:saveDraft', id, message, previous),
  deleteDraft: (id, draft) => call('mail:deleteDraft', id, draft),
  draftAttachments: (id, folder, uid) => call('mail:draftAttachments', id, folder, uid),
  createFolder: (id, parent, name) => call('mail:createFolder', id, parent, name),
  renameFolder: (id, folder, name) => call('mail:renameFolder', id, folder, name),
  deleteFolder: (id, folder) => call('mail:deleteFolder', id, folder),
  exportFolder: (id, folder, name, format) => call('mail:exportFolder', id, folder, name, format),
  exportAccount: (id, name, format) => call('mail:exportAccount', id, name, format),
  exportCancel: () => call('mail:exportCancel'),
  importMessages: (id, folder, asFolder) => call('mail:importMessages', id, folder, asFolder),
  // Outlook data files (.pst/.ost): choose, import, cancel, close.
  setOfflineFolder: (id, folder, on) => call('mail:setOfflineFolder', id, folder, on),
  offlineStatus: (id) => call('mail:offlineStatus', id),
  onOfflineProgress: (cb) => ipcRenderer.on('offline:progress', (_e, p) => cb(p)),
  pickPst: () => call('pst:pick'),
  importPst: (accountId, plan) => call('pst:import', accountId, plan),
  cancelPst: () => call('pst:cancel'),
  closePst: () => call('pst:close'),
  saveAttachment: (id, folder, uid, index) => call('mail:saveAttachment', id, folder, uid, index),
  previewAttachment: (id, folder, uid, index) => call('mail:previewAttachment', id, folder, uid, index),
  /** Save all attachments of a message into a chosen folder: { count, folder } or null. */
  saveAllAttachments: (id, folder, uid) => call('mail:saveAllAttachments', id, folder, uid),
  /** Ask before risky attachments are saved ('danger' | 'warn', explanation); true = save. */
  confirmRisk: (level, detail) => call('attachments:confirmRisk', level, detail),
  /** Attachments of several messages [{accountId, folder, uid}] (overview of a folder). */
  attachmentList: (items) => call('mail:attachmentList', items),
  /** Save chosen attachments [{accountId, folder, uid, index}] into a chosen folder. */
  saveAttachmentsTo: (items) => call('mail:saveAttachmentsTo', items),
  pickFiles: () => call('dialog:pickFiles'),
  /** Services for large attachments (without passwords). */
  filelinks: () => call('filelink:list'),
  saveFilelink: (service, secret) => call('filelink:save', service, secret),
  deleteFilelink: (id) => call('filelink:delete', id),
  /** Upload a file and get its link: { url, name, size }. */
  uploadFilelink: (id, path) => call('filelink:upload', id, path),
  onFilelinkProgress: (cb) => ipcRenderer.on('filelink:progress', (_e, p) => cb(p)),
  /** Out-of-office reply of an account on its server: { method, server?, enabled, start, end, subject, message }. */
  getVacation: (id, server) => call('vacation:get', id, server),
  setVacation: (id, form, server) => call('vacation:set', id, form, server),
  /** Unsubscribe from the list a message came from: { done, method, host, url? }. */
  unsubscribe: (id, folder, uid) => call('mail:unsubscribe', id, folder, uid),
  pickImages: () => call('dialog:pickImages'),
  spellLanguages: () => call('spell:languages'),
  setSpellLanguages: (codes) => call('spell:set', codes),
  /** Move to the spam folder / back to where it came from ({folder, uid} afterwards). */
  markSpam: (id, folder, uid, info) => call('mail:spam', id, folder, uid, info),
  notSpam: (id, folder, uid, info) => call('mail:notSpam', id, folder, uid, info),
  /** Undo: move a message from (folder, uid) back to target ({folder, uid} afterwards). */
  undoMove: (id, folder, uid, target, messageId) => call('mail:restore', id, folder, uid, target, messageId),
  /** Read receipt: send = true sends it, false refuses it. */
  answerReceipt: (id, folder, uid, send, texts) => call('mail:receipt', id, folder, uid, send, texts),
  /** Smart mailbox ('unread' | 'flagged' | 'today' | 'attachments') over accounts. */
  smartList: (ids, kind, since, tag) => call('mail:smart', ids, kind, since, tag),
  viewBody: (html, remote) => call('view:body', html, remote),
  openMainWindow: (view) => call('window:openMain', view),
  /** Run the rules on the inbox now; returns the number of changed messages. */
  applyRules: (id) => call('rules:apply', id),
  /** Empty old trash/junk messages now; returns the number deleted. */
  cleanup: (id) => call('mail:cleanup', id),
  /** Storage space on the server ({used, limit} or null). */
  quota: (id) => call('mail:quota', id),

  /** Address book. */
  contacts: () => call('contacts:list'),
  saveContact: (c) => call('contacts:save', c),
  deleteContacts: (uids) => call('contacts:delete', uids),
  suggestContacts: (text) => call('contacts:suggest', text),
  contactByEmail: (address) => call('contacts:byEmail', address),
  contactPhotos: () => call('contacts:photos'),
  contactDuplicates: () => call('contacts:duplicates'),
  mergeContacts: (uids, choice) => call('contacts:merge', uids, choice),
  markContactsDistinct: (uids) => call('contacts:distinct', uids),
  pickContactPhoto: () => call('contacts:pickPhoto'),
  addContacts: (people) => call('contacts:add', people),
  importContacts: () => call('contacts:import'),
  exportContacts: (format, uids) => call('contacts:export', format, uids),
  contactsFromAccount: (id, opts) => call('contacts:fromAccount', id, opts),
  syncContacts: () => call('contacts:sync'),
  // Two-way synchronisation with the accounts' address books (point 31).
  linkContacts: (id, opts) => call('contacts:link', id, opts),
  unlinkContacts: (id) => call('contacts:unlink', id),
  contactLinks: () => call('contacts:links'),
  syncContactLinks: () => call('contacts:syncLinks'),
  onContactLinks: (cb) => ipcRenderer.on('contacts:links', () => cb()),
  /** The address book was changed by a synchronisation. */
  onContactsChanged: (cb) => ipcRenderer.on('contacts:changed', () => cb()),

  /** Local cache: folders and first page as last seen (null when not cached). */
  cachedFolders: (id) => call('cache:folders', id),
  cachedList: (id, folder) => call('cache:list', id, folder),
  /** Full-text search over all cached folders of these accounts. */
  searchAll: (ids, query) => call('cache:search', ids, query),
  cacheStats: () => call('cache:stats'),
  clearCache: () => call('cache:clear'),
  // System search: folder of the index files, update now, show the folder.
  systemSearchInfo: () => call('syssearch:info'),
  updateSystemSearch: () => call('syssearch:update'),
  openSystemSearchFolder: () => call('syssearch:open'),
  /**
   * Drag messages out of the window (they become .eml files). Sent as a
   * plain message: the system's drag has to start at once, while the
   * mouse button is still down; the main process answers with the drag.
   */
  dragMessages: (refs) => ipcRenderer.send('drag:messages', refs),
  /** Import files dropped from the file manager (paths looked up here). */
  importDropped: (id, folder, files) => call('mail:importDropped', id, folder,
    Array.from(files).map((f) => webUtils.getPathForFile(f)).filter(Boolean)),
  /** Print (mode 'print') or save as PDF (mode 'pdf') a page built by render.js. */
  printMessage: (html, mode, title) => call('mail:print', html, mode, title),
  /** Show a message in a window of its own. */
  openMessageWindow: (id, folder, uid) => call('window:openMessage', id, folder, uid),
  /** From a message window: reply/replyAll/forward in the main window's composer. */
  composeFor: (kind, id, folder, uid, selection) => call('window:compose', kind, id, folder, uid, selection),
  bodySelection: (url) => call('view:selection', url),
  /** Settings and accounts to / from a file (no passwords). */
  backup: () => call('backup:export'),
  restore: () => call('backup:import'),
  /**
   * Files dropped onto the composer: the sandboxed page cannot see file
   * paths, so they are looked up here (webUtils) and checked by main.
   */
  droppedFiles: (files) => call('files:info', Array.from(files).map((f) => webUtils.getPathForFile(f)).filter(Boolean)),

  scheduleSend: (id, message, at, opts) => call('schedule:send', id, message, at, opts),
  takeBackSend: (jobId) => call('schedule:takeBack', jobId),
  snooze: (id, folder, uid, at, info) => call('schedule:snooze', id, folder, uid, at, info),
  scheduledList: () => call('schedule:list'),
  cancelScheduled: (jobId) => call('schedule:cancel', jobId),

  checkUpdates: () => call('update:check'),
  downloadUpdate: () => call('update:download'),
  installUpdate: () => call('update:install'),
  /** Subscribe to update status events ({state, version, percent, error}). */
  onUpdate: (cb) => ipcRenderer.on('update', (_e, ev) => cb(ev)),

  /** New mail reported by IMAP IDLE ({accountId, folder}). */
  onMailChanged: (cb) => ipcRenderer.on('mail:changed', (_e, ev) => cb(ev)),
  /** Another main window changed settings, accounts or folders. */
  onStateChanged: (cb) => ipcRenderer.on('state:changed', () => cb()),
  /** An account lost or regained its connection ({accountId, offline}). */
  onOffline: (cb) => ipcRenderer.on('mail:offline', (_e, ev) => cb(ev)),
  /** Send-later / snooze events ({type, subject, error}). */
  onScheduled: (cb) => ipcRenderer.on('scheduled', (_e, ev) => cb(ev)),
  /** mailto: link opened while MailSpace runs. */
  onMailto: (cb) => ipcRenderer.on('mailto', (_e, fields) => cb(fields)),
  /** A message window asks the composer to reply/forward ({kind, accountId, folder, uid}). */
  onComposeFor: (cb) => ipcRenderer.on('composeFor', (_e, req) => cb(req)),
  /** Progress of import/export ({done, total}). */
  onProgress: (cb) => ipcRenderer.on('progress', (_e, p) => cb(p)),
  onPstProgress: (cb) => ipcRenderer.on('pst:progress', (_e, p) => cb(p)),
  /* Encryption and signatures (OpenPGP / S/MIME) */
  cryptoOverview: (accountId) => call('crypto:overview', accountId),
  cryptoGenerate: (accountId) => call('crypto:generate', accountId),
  cryptoSetPrefs: (accountId, prefs) => call('crypto:setPrefs', accountId, prefs),
  cryptoRemoveOwn: (id) => call('crypto:removeOwn', id),
  cryptoPickOwn: () => call('crypto:pickOwn'),
  cryptoImportOwn: (accountId, token, password) => call('crypto:importOwn', accountId, token, password),
  cryptoExportPublic: (id) => call('crypto:exportPublic', id),
  cryptoExportSecret: (id, passphrase) => call('crypto:exportSecret', id, passphrase),
  cryptoPeers: (emails) => call('crypto:peers', emails),
  cryptoImportPeers: () => call('crypto:importPeers'),
  cryptoAuthorities: () => call('crypto:authorities'),
  cryptoPickAuthority: () => call('crypto:pickAuthority'),
  cryptoTrustAuthority: (token) => call('crypto:trustAuthority', token),
  cryptoRemoveAuthority: (fingerprint) => call('crypto:removeAuthority', fingerprint),
  cryptoRemovePeer: (email, type) => call('crypto:removePeer', email, type),
  cryptoVerifyPeer: (email, type, verified) => call('crypto:verifyPeer', email, type, verified),
  /** What the message window can do for its recipients (looks up missing keys when `lookup`). */
  cryptoPlan: (accountId, recipients, lookup) => call('crypto:plan', accountId, recipients, lookup),
  cryptoImportAttachmentKey: (id, folder, uid, index) => call('crypto:importAttachmentKey', id, folder, uid, index),
  /** Address of the link under the mouse ('' = none), for the link status bar. */
  onLinkHover: (cb) => ipcRenderer.on('link:hover', (_e, url) => cb(url)),

  /** Subscribe to commands from the native menu. */
  onMenu: (cb) => ipcRenderer.on('menu', (_e, cmd) => cb(cmd))
});
