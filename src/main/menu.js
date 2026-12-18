'use strict';
/**
 * The native application menu (built by main.js).
 *
 * Every entry has a label from i18n.js. Electron's standard entries
 * ("role" items such as Cut, Zoom or the Window menu) would otherwise be
 * labelled in English on Windows and Linux, whatever language is chosen;
 * their role is kept, so they behave exactly like the system's own.
 */

/**
 * The menu as a template (also used by the tests, which check that every
 * entry has a translated label).
 * @param {(key:string, vars?:object) => string} t translator
 * @param {boolean} isMac macOS has the application menu and other window commands
 * @param {object} actions click handlers: send(cmd) and edit(cmd) return
 *        handlers that pass a command to the window; quit, checkUpdates and
 *        newWindow (opens another main window) act in the main process;
 *        settings: the current settings (display choices are checked)
 */
/** A label with "…" (opens a dialog); some translations already end with it. */
const dots = (s) => (/…\s*$/.test(s) ? s : `${s}…`);

function menuTemplate(t, isMac, { send, edit, quit, checkUpdates, newWindow = () => {}, settings = {} }) {
  // Display choices are shown with their current state (the menu is
  // rebuilt whenever the settings are saved).
  const pane = settings.readingPane || 'right';
  const font = settings.fontSize || 'normal';
  return [
    ...(isMac ? [{ label: 'MailSpace', submenu: [
      { role: 'about', label: t('menuAbout') },
      { type: 'separator' },
      { label: dots(t('settings')), accelerator: 'CmdOrCtrl+,', click: send('settings') },
      { type: 'separator' },
      { role: 'services', label: t('menuServices') },
      { type: 'separator' },
      { role: 'hide', label: t('menuHide') },
      { role: 'hideOthers', label: t('menuHideOthers') },
      { role: 'unhide', label: t('menuShowAll') },
      { type: 'separator' },
      { role: 'quit', label: t('menuQuitApp') }
    ] }] : []),
    { label: t('menuFile'), submenu: [
      { label: t('newMessage'), accelerator: 'CmdOrCtrl+N', click: send('compose') },
      // A further main window (own folder, own selection), like Thunderbird.
      { label: t('newWindow'), accelerator: 'CmdOrCtrl+Shift+N', click: newWindow },
      { label: dots(t('addAccount')), click: send('addAccount') },
      { label: dots(t('manageGroups')), click: send('groups') },
      { type: 'separator' },
      { label: dots(t('addressBook')), accelerator: 'CmdOrCtrl+Shift+B', click: send('addressBook') },
      { label: dots(t('rules')), click: send('rules') },
      { label: dots(t('encryptionKeys')), click: send('encryption') },
      { type: 'separator' },
      { label: t('importExport'), submenu: [
        { label: dots(t('importThunderbird')), click: send('importThunderbird') },
        { label: dots(t('importMessages')), click: send('importMessages') },
        { label: dots(t('importPst')), click: send('importPst') },
        { label: dots(t('exportFolder')), click: send('exportFolder') },
        { label: dots(t('exportAccount')), click: send('exportAccount') },
        { type: 'separator' },
        { label: dots(t('importContacts')), click: send('importContacts') },
        { label: dots(t('exportContacts')), click: send('exportContacts') },
        { type: 'separator' },
        { label: dots(t('backup')), click: send('backup') },
        { label: dots(t('restore')), click: send('restore') }
      ] },
      { label: dots(t('scheduled')), click: send('scheduled') },
      { label: dots(t('templatesSnippets')), click: send('templates') },
      { type: 'separator' },
      { label: t('print'), accelerator: 'CmdOrCtrl+P', click: send('print') },
      { label: t('savePdf'), accelerator: 'CmdOrCtrl+Shift+P', click: send('savePdf') },
      ...(isMac ? [] : [{ type: 'separator' }, { label: dots(t('settings')), accelerator: 'CmdOrCtrl+,', click: send('settings') }]),
      { type: 'separator' },
      isMac ? { role: 'close', label: t('menuCloseWindow') } : { label: t('quit'), accelerator: 'CmdOrCtrl+Q', click: quit }
    ] },
    { label: t('menuEdit'), submenu: [
      { label: t('menuUndo'), accelerator: 'CmdOrCtrl+Z', click: edit('undo') },
      { label: t('menuRedo'), accelerator: isMac ? 'Shift+Cmd+Z' : 'Ctrl+Y', click: edit('redo') },
      { type: 'separator' },
      { role: 'cut', label: t('menuCut') },
      { role: 'copy', label: t('menuCopy') },
      { role: 'paste', label: t('menuPaste') },
      { role: 'pasteAndMatchStyle', label: t('menuPastePlain') },
      { role: 'delete', label: t('menuDelete') },
      { role: 'selectAll', label: t('menuSelectAll') },
      { type: 'separator' },
      // Search dialog of the main window (fields for the search operators).
      { label: dots(t('advancedSearch')), accelerator: 'CmdOrCtrl+Shift+F', click: send('advancedSearch') }
    ] },
    { label: t('menuMessage'), submenu: [
      { label: t('getMail'), accelerator: 'CmdOrCtrl+Shift+T', click: send('refresh') },
      { label: t('reply'), accelerator: 'CmdOrCtrl+R', click: send('reply') },
      { label: t('replyAll'), accelerator: 'CmdOrCtrl+Shift+R', click: send('replyAll') },
      { label: t('forward'), accelerator: 'CmdOrCtrl+L', click: send('forward') },
      { label: t('openInWindow'), click: send('openWindow') },
      { type: 'separator' },
      { label: t('toggleFlag'), click: send('flag') },
      { label: dots(t('tags')), click: send('tag') },
      { label: dots(t('manageTags')), click: send('manageTags') },
      { label: t('markUnread'), click: send('unread') },
      { label: dots(t('snooze')), click: send('snooze') },
      { type: 'separator' },
      { label: t('markSpam'), click: send('junk') },
      { label: t('notSpam'), click: send('notJunk') },
      { label: t('blockSender'), click: send('block') },
      { label: t('addToContacts'), click: send('addSender') }
    ] },
    { label: t('menuView'), submenu: [
      { label: t('conversationView'), click: send('toggleThreads') },
      { label: t('folderAttachments'), click: send('folderAttachments') },
      { type: 'separator' },
      { label: t('readingPane'), submenu: [
        { label: t('readingPane_right'), type: 'radio', checked: pane === 'right', click: send('paneRight') },
        { label: t('readingPane_bottom'), type: 'radio', checked: pane === 'bottom', click: send('paneBottom') },
        { label: t('readingPane_off'), type: 'radio', checked: pane === 'off', click: send('paneOff') }
      ] },
      { label: t('quickFilterBar'), type: 'checkbox', checked: settings.quickFilterBar !== false, click: send('toggleQuickFilter') },
      { label: t('compactList'), type: 'checkbox', checked: !!settings.compactList, click: send('toggleCompact') },
      { label: t('listPhotos'), type: 'checkbox', checked: settings.listPhotos !== false, click: send('toggleListPhotos') },
      { label: t('fontSize'), submenu: [
        { label: t('fontSize_small'), type: 'radio', checked: font === 'small', click: send('fontSmall') },
        { label: t('fontSize_normal'), type: 'radio', checked: font === 'normal', click: send('fontNormal') },
        { label: t('fontSize_large'), type: 'radio', checked: font === 'large', click: send('fontLarge') },
        { label: t('fontSize_larger'), type: 'radio', checked: font === 'larger', click: send('fontLarger') }
      ] },
      { type: 'separator' },
      { role: 'reload', label: t('menuReload') },
      { role: 'toggleDevTools', label: t('menuDevTools') },
      { type: 'separator' },
      { role: 'resetZoom', label: t('menuActualSize') },
      { role: 'zoomIn', label: t('menuZoomIn') },
      { role: 'zoomOut', label: t('menuZoomOut') },
      { type: 'separator' },
      { role: 'togglefullscreen', label: t('menuFullScreen') }
    ] },
    { label: t('menuWindow'), role: 'windowMenu', submenu: [
      { role: 'minimize', label: t('menuMinimize') },
      // "Zoom" (maximise) and "Bring all to front" only exist on macOS.
      ...(isMac
        ? [{ role: 'zoom', label: t('menuZoomWindow') }, { type: 'separator' }, { role: 'front', label: t('menuFront') }]
        : [{ role: 'close', label: t('menuCloseWindow') }])
    ] },
    { label: t('menuHelp'), role: 'help', submenu: [
      // Description of the program and its functions (shared/help.js).
      { label: t('menuHelpContents'), click: send('help') },
      { label: t('shortcuts'), accelerator: 'F1', click: send('shortcuts') },
      { label: t('checkUpdates'), click: checkUpdates }
    ] }
  ];
}

/**
 * Context menu of text fields and selected text (the composer, search
 * field, dialogs): spelling suggestions and the usual edit commands, in
 * the language of the program. Returns null where no menu is needed.
 * @param {(key:string) => string} t translator
 * @param {Electron.ContextMenuParams} params what was right-clicked
 * @param {Electron.WebContents} wc the page (for replaceMisspelling)
 */
function contextMenuTemplate(t, params, wc) {
  const items = [];
  if (params.isEditable && params.misspelledWord) {
    const suggestions = (params.dictionarySuggestions || []).slice(0, 5);
    if (suggestions.length) {
      for (const word of suggestions) items.push({ label: word, click: () => wc.replaceMisspelling(word) });
    } else {
      items.push({ label: t('menuNoSuggestions'), enabled: false });
    }
    items.push({ label: t('menuAddToDictionary'), click: () => wc.session.addWordToSpellCheckerDictionary(params.misspelledWord) });
    items.push({ type: 'separator' });
  }
  if (params.isEditable) {
    const f = params.editFlags || {};
    items.push(
      { role: 'undo', label: t('menuUndo'), enabled: f.canUndo !== false },
      { role: 'redo', label: t('menuRedo'), enabled: f.canRedo !== false },
      { type: 'separator' },
      { role: 'cut', label: t('menuCut'), enabled: f.canCut !== false },
      { role: 'copy', label: t('menuCopy'), enabled: f.canCopy !== false },
      { role: 'paste', label: t('menuPaste'), enabled: f.canPaste !== false },
      { role: 'selectAll', label: t('menuSelectAll') }
    );
  } else if (params.selectionText?.trim()) {
    items.push({ role: 'copy', label: t('menuCopy') });
  }
  return items.length ? items : null;
}

module.exports = { menuTemplate, contextMenuTemplate };
