'use strict';
/**
 * MailSpace renderer (user interface).
 *
 * Runs in a sandboxed browser context without Node.js. All mail operations go
 * through `window.mailspace`, the API exposed by the preload script.
 * Translations come from `window.I18N` (src/shared/i18n.js), icons from
 * `window.icon` (icons.js).
 *
 * Security notes:
 *  - Every piece of text coming from a mail server is inserted with
 *    `textContent` or escaped with `esc()` - never as raw HTML.
 *  - HTML message bodies are sanitised with DOMPurify and rendered in an
 *    iframe without script permission and with a restrictive CSP that blocks
 *    remote content (tracking pixels) unless the user allows it.
 */

const api = window.mailspace;

/** Translation function; replaced in applyLanguage(). */
let t = window.I18N.translator('en');

/** Central UI state. */
const state = {
  info: null,          // app info incl. provider presets and system locale
  settings: null,
  accounts: [],
  folders: {},         // accountId -> folder list
  /**
   * Currently shown mailbox:
   *  { type: 'folder', accountId, folder, role, name }  or
   *  { type: 'unified', groupId, name, accountIds }  (inbox of a group / of all accounts)
   */
  current: null,
  messages: [],        // summaries, each tagged with accountId and folder
  total: 0,
  page: 0,
  query: '',
  selected: null,      // full message currently displayed (+ summary)
  rows: [],            // list rows: conversations or single messages
  sel: new Set(),      // keys of the selected rows (multi-selection)
  anchor: null,        // row index where a Shift selection starts
  dragMessages: null,  // messages being dragged onto a folder
  scheduled: [],       // "send later" and snoozed messages
  remoteAllowed: false,
  update: null,        // latest update status event from the main process
  opening: null,       // promise of the message being opened (context menu)
  offline: new Set(),  // accounts currently without connection (cache in use)
  searchAll: false     // search all folders (local full-text index) instead of the current one
};

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const $ = (sel, root = document) => root.querySelector(sel);

/** Escape text for safe use inside HTML templates. */
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Format an address object as "Name <address>". */
const fmtAddr = (a) => (a?.name ? `${a.name} <${a.address}>` : a?.address || '');
const fmtAddrs = (list) => (list || []).map(fmtAddr).join(', ');

/** Short, locale-aware date: time for today, otherwise the date. */
function fmtDate(iso) {
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(document.documentElement.lang, { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString(document.documentElement.lang);
}
const fmtLong = (iso) => new Date(iso).toLocaleString(document.documentElement.lang);

const fmtSize = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Display name of an account: its own name, falling back to the address. */
const accountLabel = (acc) => acc?.label || acc?.email || '';
const accountById = (id) => state.accounts.find((a) => a.id === id);

/**
 * Colours an account can have (folder icons in the sidebar, account name
 * in unified inboxes). Mid tones that are readable on light and dark
 * backgrounds; '' is the default (accent colour).
 */
const ACCOUNT_COLORS = [
  ['', 'colorDefault'], ['#e5484d', 'colorRed'], ['#f76b15', 'colorOrange'], ['#c99a06', 'colorYellow'],
  ['#30a46c', 'colorGreen'], ['#12a594', 'colorTeal'], ['#0090ff', 'colorBlue'], ['#8e4ec6', 'colorPurple'],
  ['#d6409f', 'colorPink'], ['#8b8d98', 'colorGray']
];
/** Colour of an account, or '' (only values of the palette are used). */
/**
 * Messages per load, chosen per account (see backends/paging.js in the
 * main process; 50 for accounts created before the setting existed).
 */
const PAGE_SIZES = [25, 50, 100, 200, 'all'];
const pageSizeOf = (acc) => (PAGE_SIZES.includes(acc?.pageSize) ? acc.pageSize : 50);
const accountColor = (acc) => (ACCOUNT_COLORS.some(([c]) => c && c === acc?.color) ? acc.color : '');

/** Show a short notification at the bottom of the window. */
let toastTimer;
/**
 * @param {string} msg
 * @param {boolean} [isError]
 * @param {{label:string, run:Function}} [action] a button in the note (e.g. "Undo")
 */
function toast(msg, isError = false, action = null) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = isError ? 'error' : '';
  if (action) {
    const b = document.createElement('button');
    b.className = 'toast-action';
    b.textContent = action.label;
    b.onclick = () => { el.classList.add('hidden'); action.run(); };
    el.append(b);
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), isError ? 6000 : action ? 8000 : 3000);
}

/**
 * Error codes from the main process that have a translated, more helpful
 * explanation (see explain() in src/main/mail.js).
 */
/**
 * Text to show for an error: the translated explanation if there is one
 * (I18N.errorText in src/shared/i18n.js, shared with the message windows).
 */
const errorText = (err) => window.I18N.errorText(t, err);

/** Run an async action and report errors as toast. */
async function guard(fn) {
  try { return await fn(); } catch (err) { toast(errorText(err), true); return undefined; }
}

/** Generate a random id (used for unified inboxes). */
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()));

/* ------------------------------------------------------------------ */
/* Language                                                            */
/* ------------------------------------------------------------------ */

/** Activate the configured language and translate all static texts. */
function applyLanguage() {
  const lang = window.I18N.resolveLanguage(state.settings.language, state.info.locale);
  t = window.I18N.translator(lang);
  document.documentElement.lang = lang;
  document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll('[data-i18n-title]').forEach((el) => { el.title = t(el.dataset.i18nTitle); });
  document.querySelectorAll('[data-i18n-ph]').forEach((el) => { el.placeholder = t(el.dataset.i18nPh); });
  if (state.current) $('#folder-title').textContent = state.current.name;
}

/** Insert the icons into all elements marked with data-icon. */
function applyIcons() {
  document.querySelectorAll('[data-icon]').forEach((el) => { el.innerHTML = icon(el.dataset.icon); });
}

/** Translated display name of a folder: special folders use the UI language. */
const TRANSLATED_ROLES = { inbox: 'inbox', sent: 'sent', drafts: 'drafts', trash: 'trash', junk: 'junk', archive: 'archive', flagged: 'flagged', all: 'allMail', snoozed: 'snoozedFolder' };
const folderName = (f) => (TRANSLATED_ROLES[f.role] ? t(TRANSLATED_ROLES[f.role]) : f.name);

/** Translated label of an account type preset. */
function providerLabel(key, p) {
  return { imap: t('imapOther'), pop3: t('popOther'), exchangeServer: t('exchangeServer') }[key] || p.label;
}

/* ------------------------------------------------------------------ */
/* Sidebar: group switcher, unified inbox, accounts and folders        */
/* ------------------------------------------------------------------ */

const ROLE_ICONS = { inbox: 'inbox', sent: 'sent', drafts: 'drafts', trash: 'trash', junk: 'junk', archive: 'archive', flagged: 'flag', all: 'all', snoozed: 'clock', folder: 'folder' };
const ROLE_ORDER = ['inbox', 'drafts', 'sent', 'snoozed', 'flagged', 'archive', 'junk', 'trash', 'all', 'folder'];

/**
 * Folders of an account in display order: special folders first, then the
 * user's folders as a tree (IMAP: sorted by path so subfolders follow their
 * parent; Graph and Gmail already deliver them in tree order).
 */
function sortedFolders(accountId) {
  const list = (state.folders[accountId] || []).map((f, i) => ({ f, i }));
  const special = list.filter((x) => x.f.role !== 'folder')
    .sort((a, b) => ROLE_ORDER.indexOf(a.f.role) - ROLE_ORDER.indexOf(b.f.role) || a.i - b.i);
  const own = list.filter((x) => x.f.role === 'folder')
    .sort((a, b) => (a.f.delimiter && b.f.delimiter ? a.f.path.localeCompare(b.f.path) : a.i - b.i));
  return [...special, ...own].map((x) => x.f);
}

/**
 * Fast start: fill the sidebar with the folder lists of the local cache
 * (the server is asked right afterwards). Returns false when nothing is
 * cached yet, e.g. on the first start.
 */
async function primeFromCache() {
  state.accounts = await api.listAccounts();
  let any = false;
  await Promise.all(state.accounts.map(async (a) => {
    const folders = needsSecret(a) ? null : await api.cachedFolders(a.id).catch(() => null);
    if (folders) any = true;
    state.folders[a.id] = folders || [];
  }));
  return any;
}

/** Load folders for all accounts and redraw the sidebar. */
async function loadSidebar() {
  state.accounts = await api.listAccounts();
  await Promise.all(state.accounts.map(async (a) => {
    // Accounts restored from a backup have no password/sign-in yet.
    if (needsSecret(a)) { state.folders[a.id] = []; return; }
    state.folders[a.id] = await api.folders(a.id).catch((e) => { toast(`${accountLabel(a)}: ${errorText(e)}`, true); return []; });
  }));
  renderGroupSwitch();
  renderSidebar();
}

/** Restored from a backup, still without password or sign-in. */
const needsSecret = (a) => !!a.restored && !a.hasSecret;

/* --- Groups ----------------------------------------------------------- */

/** All groups defined by the user, in their order. */
const groups = () => state.settings.groups || [];
const groupById = (id) => groups().find((g) => g.id === id);

/** Currently selected group id ('all' = all accounts). */
function activeGroup() {
  const id = state.settings.activeGroup;
  return id && id !== 'all' && groupById(id) ? id : 'all';
}

/** Accounts shown for a group ('all' = every account). */
function accountsOf(groupId) {
  return groupId === 'all' ? state.accounts : state.accounts.filter((a) => a.groupId === groupId);
}

/** Fill the group switcher at the top of the sidebar. */
function renderGroupSwitch() {
  const sel = $('#group-select');
  sel.innerHTML = `<option value="all">${esc(t('allAccounts'))}</option>` +
    groups().map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('');
  sel.value = activeGroup();
}

/**
 * A unified inbox only makes sense when it combines at least two accounts:
 * for a group with a single account it would just repeat that account's
 * inbox, so it is not offered then (the same applies to "All accounts").
 */
const hasUnified = (groupId) => accountsOf(groupId).length >= 2;

/** Switch the sidebar to another group and show its start mailbox. */
async function switchGroup(groupId) {
  state.settings = await guard(() => api.saveSettings({ activeGroup: groupId })) || state.settings;
  renderGroupSwitch();
  await openGroupStart(activeGroup());
}

/**
 * Show the start mailbox of a group: its unified inbox if it has two or more
 * accounts, otherwise the inbox of its only account, or nothing for an empty
 * group.
 */
async function openGroupStart(groupId) {
  const members = accountsOf(groupId);
  if (hasUnified(groupId)) return openUnified(groupId);
  const inbox = members[0] && inboxOf(members[0].id);
  if (inbox) return openFolder(members[0].id, inbox);
  // Empty group (or an account whose folders could not be loaded)
  state.current = null;
  state.messages = [];
  state.total = 0;
  state.selected = null;
  $('#folder-title').textContent = groupId === 'all' ? t('welcome') : groupById(groupId)?.name || t('welcome');
  renderSidebar();
  renderList();
  renderMessage();
  return undefined;
}

/* --- Sidebar rendering ----------------------------------------------- */

/** The inbox folder of an account, if known. */
const inboxOf = (accountId) => state.folders[accountId]?.find((f) => f.role === 'inbox');

/** Create a section header with an optional action button. */
function sectionHead(text, actionIcon, actionTitle, onAction) {
  const head = document.createElement('div');
  head.className = 'section-name';
  head.innerHTML = `<span>${esc(text)}</span>`;
  if (actionIcon) {
    const b = document.createElement('button');
    b.className = 'section-action';
    b.title = actionTitle;
    b.innerHTML = icon(actionIcon);
    b.onclick = onAction;
    head.append(b);
  }
  return head;
}

/**
 * Create a clickable sidebar entry. `twisty` ('open' or 'closed') adds the
 * small arrow of a folder with subfolders; a click on it calls onToggle.
 */
function sidebarItem({ iconName, text, badge, active, depth, onClick, twisty, onToggle }) {
  const el = document.createElement('div');
  el.className = 'folder' + (active ? ' active' : '');
  if (depth) el.style.paddingLeft = `${12 + depth * 16}px`;
  // The arrow sits in the indentation, so folder names stay aligned.
  el.style.setProperty('--twisty-left', `${(depth || 0) * 16 - 2}px`);
  el.innerHTML = `<span class="folder-label">${twisty ? `<button class="twisty${twisty === 'open' ? ' open' : ''}" title="${esc(t(twisty === 'open' ? 'collapse' : 'expand'))}">${icon('chevron')}</button>` : ''}${icon(iconName)}<span>${esc(text)}</span></span>` +
    (badge ? `<span class="badge">${badge}</span>` : '');
  el.onclick = onClick;
  if (twisty) $('.twisty', el).onclick = (e) => { e.stopPropagation(); onToggle(); };
  return el;
}

/**
 * A section header that can be collapsed (mailboxes, tags): an arrow in
 * front, and a click on the name collapses or expands the section too.
 * `key` is stored in settings.collapsed. Returns { head, collapsed }.
 */
function collapsibleHead(text, key, actionIcon, actionTitle, onAction) {
  const collapsed = collapsedKeys().has(key);
  const head = sectionHead(text, actionIcon, actionTitle, onAction);
  head.classList.add('collapsible');
  head.classList.toggle('collapsed', collapsed);
  head.dataset.key = key;
  const twisty = document.createElement('button');
  twisty.className = 'twisty' + (collapsed ? '' : ' open');
  twisty.title = t(collapsed ? 'expand' : 'collapse');
  twisty.innerHTML = icon('chevron');
  twisty.onclick = (e) => { e.stopPropagation(); toggleCollapsed(key); };
  head.prepend(twisty);
  head.querySelector('span').onclick = () => toggleCollapsed(key);
  return { head, collapsed };
}

/* --- Collapsing accounts and folders (like Thunderbird) --------------- */

/** Keys of collapsed sidebar entries (stored in the settings). */
const collapsedKeys = () => new Set(state.settings.collapsed || []);
const accountKey = (accountId) => `a:${accountId}`;
const folderKey = (accountId, path) => `f:${accountId}:${path}`;

/** Collapse or expand an account or folder and remember it. */
async function toggleCollapsed(key) {
  const keys = collapsedKeys();
  if (keys.has(key)) keys.delete(key); else keys.add(key);
  state.settings.collapsed = [...keys];
  renderSidebar();
  state.settings = await guard(() => api.saveSettings({ collapsed: [...keys] })) || state.settings;
}

/**
 * Folders of an account as shown in the sidebar: each with `children`
 * (does it have subfolders?) and `hidden` (inside a collapsed folder).
 * Subfolders follow their parent with a greater depth (sortedFolders()).
 */
function folderTree(accountId) {
  const list = sortedFolders(accountId).map((f) => ({ f, depth: f.role === 'folder' ? f.depth || 0 : 0 }));
  const keys = collapsedKeys();
  let hideBelow = Infinity;
  list.forEach((x, i) => {
    const next = list[i + 1];
    x.children = x.f.role === 'folder' && !!next && next.f.role === 'folder' && next.depth > x.depth;
    if (x.depth <= hideBelow) hideBelow = Infinity;
    x.hidden = x.depth > hideBelow;
    x.collapsed = x.children && keys.has(folderKey(accountId, x.f.path));
    if (!x.hidden && x.collapsed) hideBelow = x.depth;
    // A collapsed folder shows the unread messages of its subfolders too.
    x.unseen = x.f.unseen || 0;
    if (x.collapsed) {
      for (let j = i + 1; j < list.length && list[j].depth > x.depth; j++) x.unseen += list[j].f.unseen || 0;
    }
  });
  return list;
}

/**
 * The entries of the "Mailboxes" section: scheduled messages, the unified
 * inbox, the smart mailboxes and the saved searches.
 */
function renderMailboxes(nav, groupId, members) {
  if (state.scheduled.length) {
    nav.append(sidebarItem({ iconName: 'clock', text: t('scheduled'), badge: state.scheduled.length, onClick: openScheduledDialog }));
  }
  if (hasUnified(groupId)) {
    nav.append(sidebarItem({
      iconName: 'unified',
      text: groupId === 'all' ? t('allInboxes') : t('unifiedInbox'),
      badge: members.reduce((n, a) => n + (inboxOf(a.id)?.unseen || 0), 0),
      active: state.current?.type === 'unified' && state.current.groupId === groupId,
      onClick: () => openUnified(groupId)
    }));
    nav.lastChild.addEventListener('contextmenu', (e) => newWindowMenu(e, { type: 'unified', groupId }));
  }
  // Smart mailboxes and saved searches (over the accounts of the group).
  if (smartOn()) {
    for (const [kind, iconName, label] of SMART_BOXES) {
      nav.append(sidebarItem({
        iconName, text: t(label),
        active: state.current?.type === 'smart' && state.current.kind === kind,
        onClick: () => openSmart(kind)
      }));
      nav.lastChild.addEventListener('contextmenu', (e) => newWindowMenu(e, { type: 'smart', kind }));
    }
    for (const s of state.settings.savedSearches || []) {
      const item = sidebarItem({
        iconName: 'savedSearch', text: s.name,
        active: state.current?.type === 'saved' && state.current.id === s.id,
        onClick: () => openSaved(s)
      });
      item.addEventListener('contextmenu', (e) => contextMenu(e, [
        { icon: 'edit', label: t('rename'), action: () => renameSavedSearch(s) },
        { icon: 'trash', label: t('deleteSavedSearch'), danger: true, action: () => deleteSavedSearch(s) }
      ]));
      nav.append(item);
    }
  }
}

/**
 * The "Tags" section: every tag is a mailbox of the messages carrying it
 * (from the cache, like the smart mailboxes). The section can be collapsed,
 * and the tags can be put into another order by dragging them (or with
 * "Move up"/"Move down" in their context menu). The order is that of
 * settings.tags, so the keys 1-9 follow it.
 */
function renderTagSection(nav) {
  const tags = allTags();
  if (!tags.length) return;
  const { head, collapsed } = collapsibleHead(t('tags'), 'tags', 'edit', t('manageTags'), openTagsDialog);
  nav.append(head);
  if (collapsed) return;
  const box = document.createElement('div');
  box.className = 'tag-list';
  tags.forEach((tag, i) => {
    const item = sidebarItem({
      iconName: 'tag', text: tagName(tag),
      active: state.current?.type === 'smart' && state.current.kind === 'tag' && state.current.tagId === tag.id,
      onClick: () => openTagBox(tag)
    });
    item.classList.add('tag-item');
    item.dataset.id = tag.id;
    item.dataset.color = tag.color;
    item.style.setProperty('--tag-color', tag.color);
    item.draggable = true;
    item.title = t('dragToReorder');
    item.addEventListener('contextmenu', (e) => contextMenu(e, [
      { icon: 'window', label: t('openInNewWindow'), action: () => guard(() => api.openMainWindow({ type: 'smart', kind: 'tag', tagId: tag.id })) },
      '-',
      { icon: 'arrowUp', label: t('moveUp'), disabled: i === 0, action: () => moveTag(tag.id, tags[i - 1].id, false) },
      { icon: 'arrowDown', label: t('moveDown'), disabled: i === tags.length - 1, action: () => moveTag(tag.id, tags[i + 1].id, true) },
      '-',
      { icon: 'edit', label: t('manageTags'), action: openTagsDialog }
    ]));
    box.append(item);
  });
  nav.append(box);
  enableTagDrag(box);
}

/** Drag and drop of tags in the sidebar (the same marks as for accounts). */
function enableTagDrag(box) {
  let dragId = null;
  const clear = () => box.querySelectorAll('.drop-before, .drop-after, .dragging')
    .forEach((el) => el.classList.remove('drop-before', 'drop-after', 'dragging'));
  box.querySelectorAll('.tag-item').forEach((item) => {
    item.addEventListener('dragstart', (e) => {
      dragId = item.dataset.id;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', tagName(allTags().find((x) => x.id === dragId) || {}));
      item.classList.add('dragging');
    });
    item.addEventListener('dragend', () => { dragId = null; clear(); });
    item.addEventListener('dragover', (e) => {
      if (!dragId || dragId === item.dataset.id) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      const r = item.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      box.querySelectorAll('.drop-before, .drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'));
      item.classList.add(after ? 'drop-after' : 'drop-before');
    });
    item.addEventListener('dragleave', (e) => {
      if (!item.contains(e.relatedTarget)) item.classList.remove('drop-before', 'drop-after');
    });
    item.addEventListener('drop', async (e) => {
      if (!dragId) return;
      e.preventDefault();
      e.stopPropagation();
      const after = item.classList.contains('drop-after');
      const moved = dragId;
      clear();
      if (moved !== item.dataset.id) await moveTag(moved, item.dataset.id, after);
    });
  });
}

/** Put a tag before or after another one and store the new order. */
async function moveTag(movedId, targetId, after) {
  const list = [...(state.settings.tags || [])];
  const from = list.findIndex((x) => x.id === movedId);
  if (from < 0 || movedId === targetId) return;
  const [moved] = list.splice(from, 1);
  const to = list.findIndex((x) => x.id === targetId);
  if (to < 0) return;
  list.splice(after ? to + 1 : to, 0, moved);
  state.settings.tags = list;
  renderSidebar();
  refreshTagViews();
  state.settings = await guard(() => api.saveSettings({ tags: list })) || state.settings;
  nameDefaultTags();
}
/** Let messages be dropped onto a folder entry (moves them there). */
function makeDropTarget(el, accountId, folderPath) {
  el.addEventListener('dragover', (e) => {
    if (!canDrop(accountId, folderPath)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    clearDropMarks();
    el.classList.add('drop-target');
  });
  el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
  el.addEventListener('drop', (e) => {
    if (!canDrop(accountId, folderPath)) return;
    e.preventDefault();
    e.stopPropagation();
    const list = state.dragMessages;
    state.dragMessages = null;
    clearDropMarks();
    moveMessages(list, folderPath);
  });
}

function renderSidebar() {
  const nav = $('#accounts');
  nav.innerHTML = '';
  if (!state.accounts.length) {
    nav.innerHTML = `<p class="muted" style="padding:12px">${esc(t('noAccounts'))}</p>`;
    return;
  }
  const groupId = activeGroup();
  const members = accountsOf(groupId);

  if (!members.length) {
    const p = document.createElement('p');
    p.className = 'hint sidebar-hint';
    p.textContent = t('groupEmpty');
    nav.append(p);
    return;
  }
  // The unified inbox of the selected group (or of all accounts) - only
  // when it combines at least two accounts - and the scheduled messages.
  // The section can be collapsed like an account; the tags below have a
  // section of their own.
  let boxesCollapsed = false;
  if (hasUnified(groupId) || state.scheduled.length || smartOn()) {
    const { head, collapsed } = collapsibleHead(t('mailboxes'), 'mailboxes');
    boxesCollapsed = collapsed;
    // Collapsed: the unread messages of the unified inbox next to the name.
    const unread = hasUnified(groupId) ? members.reduce((n, a) => n + (inboxOf(a.id)?.unseen || 0), 0) : 0;
    if (collapsed && unread) {
      const b = document.createElement('span');
      b.className = 'badge';
      b.textContent = unread;
      head.append(b);
    }
    nav.append(head);
  }
  if (!boxesCollapsed) renderMailboxes(nav, groupId, members);
  if (smartOn()) renderTagSection(nav);

  // The member accounts with their folders. Each account is a block that can
  // be moved by dragging its header (see enableAccountDrag()).
  for (const acc of members) {
    const block = document.createElement('div');
    block.className = 'account-block';
    block.dataset.id = acc.id;
    // The account's colour for its folder icons (see styles.css).
    if (accountColor(acc)) block.style.setProperty('--account-color', accountColor(acc));
    const collapsed = collapsedKeys().has(accountKey(acc.id));
    const head = sectionHead(accountLabel(acc), 'edit', t('editAccount'), () => openAccountDialog(acc));
    head.classList.add('drag-handle');
    head.classList.toggle('collapsed', collapsed);
    head.classList.toggle('offline', state.offline.has(acc.id));
    head.draggable = true;
    head.title = t('dragToReorder');
    // The arrow (and a click on the name) collapses the account's folder list.
    const twisty = document.createElement('button');
    twisty.className = 'twisty' + (collapsed ? '' : ' open');
    twisty.title = t(collapsed ? 'expand' : 'collapse');
    twisty.innerHTML = icon('chevron');
    twisty.onclick = (e) => { e.stopPropagation(); toggleCollapsed(accountKey(acc.id)); };
    head.prepend(twisty);
    head.querySelector('span').onclick = () => toggleCollapsed(accountKey(acc.id));
    if (state.offline.has(acc.id)) {
      const mark = document.createElement('span');
      mark.className = 'offline-mark';
      mark.title = t('offlineAccount');
      mark.innerHTML = icon('offline');
      head.querySelector('span').after(mark);
    }
    // Collapsed: the account's unread messages in the inbox next to its name.
    const unread = inboxOf(acc.id)?.unseen || 0;
    if (collapsed && unread) {
      const b = document.createElement('span');
      b.className = 'badge';
      b.textContent = unread;
      head.querySelector('.section-action').before(b);
    }
    head.addEventListener('contextmenu', (e) => accountMenu(e, acc));
    block.append(head);
    nav.append(block);
    if (collapsed) continue;
    if (needsSecret(acc)) {
      block.append(sidebarItem({ iconName: 'key', text: t('completeAccount'), onClick: () => openAccountDialog(acc) }));
    }
    for (const x of folderTree(acc.id)) {
      if (x.hidden) continue;
      const f = x.f;
      const item = sidebarItem({
        iconName: ROLE_ICONS[f.role] || 'folder',
        text: folderName(f),
        badge: f.role === 'sent' || f.role === 'drafts' ? 0 : x.unseen,
        depth: x.depth,
        active: state.current?.type === 'folder' && state.current.accountId === acc.id && state.current.folder === f.path,
        onClick: () => openFolder(acc.id, f),
        twisty: x.children ? (x.collapsed ? 'closed' : 'open') : null,
        onToggle: () => toggleCollapsed(folderKey(acc.id, f.path))
      });
      item.addEventListener('contextmenu', (e) => folderMenu(e, acc, f));
      makeDropTarget(item, acc.id, f.path);
      block.append(item);
    }
  }
  enableAccountDrag(nav);
}

/* --- Drag and drop: account order ------------------------------------ */

/**
 * Let the user reorder accounts by dragging an account header onto another
 * account block. The upper or lower half of the target decides whether the
 * account is placed before or after it. The new order is stored, so it is
 * the same in every group view and after a restart.
 */
function enableAccountDrag(nav) {
  let dragId = null;
  const clear = () => nav.querySelectorAll('.drop-before, .drop-after, .dragging')
    .forEach((el) => el.classList.remove('drop-before', 'drop-after', 'dragging'));

  nav.querySelectorAll('.account-block').forEach((block) => {
    const head = $('.drag-handle', block);
    head.addEventListener('dragstart', (e) => {
      dragId = block.dataset.id;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', dragId);
      block.classList.add('dragging');
    });
    head.addEventListener('dragend', () => { dragId = null; clear(); });

    block.addEventListener('dragover', (e) => {
      if (!dragId || dragId === block.dataset.id) return;
      e.preventDefault(); // allow dropping here
      e.dataTransfer.dropEffect = 'move';
      const r = block.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      nav.querySelectorAll('.drop-before, .drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'));
      block.classList.add(after ? 'drop-after' : 'drop-before');
    });
    block.addEventListener('dragleave', (e) => {
      if (!block.contains(e.relatedTarget)) block.classList.remove('drop-before', 'drop-after');
    });
    block.addEventListener('drop', async (e) => {
      e.preventDefault();
      const after = block.classList.contains('drop-after');
      const moved = dragId;
      clear();
      if (!moved || moved === block.dataset.id) return;
      await moveAccount(moved, block.dataset.id, after);
    });
  });
}

/**
 * Move one account before or after another and store the order. In a group
 * view only the group's accounts are visible; their new relative order is
 * merged into the full list so that hidden accounts keep their places.
 */
async function moveAccount(movedId, targetId, after) {
  const visible = [...$('#accounts').querySelectorAll('.account-block')].map((b) => b.dataset.id)
    .filter((id) => id !== movedId);
  visible.splice(visible.indexOf(targetId) + (after ? 1 : 0), 0, movedId);
  const visibleSet = new Set(visible);
  let next = 0;
  const order = state.accounts.map((a) => (visibleSet.has(a.id) ? visible[next++] : a.id));

  state.accounts.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  renderSidebar();
  await guard(() => api.reorderAccounts(order));
  // The unified inbox lists accounts in this order as well.
  if (state.current?.type === 'unified') state.current.accountIds = accountsOf(state.current.groupId).map((a) => a.id);
}

/* ------------------------------------------------------------------ */
/* Message list                                                        */
/* ------------------------------------------------------------------ */

async function openFolder(accountId, folder) {
  state.current = { type: 'folder', accountId, folder: folder.path, role: folder.role, name: folderName(folder) };
  await openCurrent();
}

/** Smart mailboxes: kind, icon, translation key (see mail.smartList). */
const SMART_BOXES = [['unread', 'unread', 'smartUnread'], ['flagged', 'flag', 'smartFlagged'], ['today', 'today', 'smartToday'], ['attachments', 'attach', 'smartAttachments']];
const smartOn = () => state.settings.smartMailboxes !== false && state.accounts.length > 0;
/** Midnight of today in the local time zone (for "Today"). */
const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.toISOString(); };

/** Open a smart mailbox over the accounts of the shown group. */
async function openSmart(kind) {
  const label = SMART_BOXES.find((b) => b[0] === kind)[2];
  state.current = { type: 'smart', kind, name: t(label), accountIds: accountsOf(activeGroup()).map((a) => a.id), role: '' };
  await openCurrent();
}

/** Open the mailbox of a tag: its messages in all accounts of the group. */
async function openTagBox(tag) {
  state.current = { type: 'smart', kind: 'tag', tagId: tag.id, name: tagName(tag), accountIds: accountsOf(activeGroup()).map((a) => a.id), role: '' };
  await openCurrent();
}

/* --- Several main windows ---------------------------------------------- */

/**
 * What this window was opened for (File → New Window opens the start view,
 * "Open in new window" a folder, unified inbox or smart mailbox): given by
 * the main process as ?view=<JSON>.
 */
const startView = (() => {
  try { return JSON.parse(new URLSearchParams(location.search).get('view') || 'null'); } catch { return null; }
})();

/** Show the start view of this window. */
async function openStart() {
  const v = startView;
  if (v?.type === 'folder') {
    const f = (state.folders[v.accountId] || []).find((x) => x.path === v.folder);
    if (f) return openFolder(v.accountId, f);
  }
  if (v?.type === 'unified' && (v.groupId === 'all' || groupById(v.groupId)) && hasUnified(v.groupId)) return openUnified(v.groupId);
  if (v?.type === 'smart') {
    const tag = v.kind === 'tag' ? allTags().find((x) => x.id === v.tagId) : null;
    if (tag) return openTagBox(tag);
    if (SMART_BOXES.some((b) => b[0] === v.kind)) return openSmart(v.kind);
  }
  return openGroupStart(activeGroup());
}

/** Context menu "Open in new window" for a view of the sidebar. */
function newWindowMenu(e, view) {
  contextMenu(e, [{ icon: 'window', label: t('openInNewWindow'), action: () => guard(() => api.openMainWindow(view)) }]);
}

/**
 * Another main window saved settings, accounts, groups or folders. The
 * shown group stays this window's own choice; everything else is read
 * again, and a folder or account that no longer exists is left.
 */
async function onStateChanged() {
  const group = state.settings.activeGroup;
  const lang = state.settings.language;
  state.settings = await api.getSettings();
  state.settings.activeGroup = group;
  if (state.settings.language !== lang) applyLanguage();
  await loadSidebar();
  const cur = state.current;
  const gone = cur?.type === 'folder' && !(state.folders[cur.accountId] || []).some((f) => f.path === cur.folder);
  if (state.accounts.length && (!cur || gone)) await openGroupStart(activeGroup());
  else if (cur) { renderList(); scheduleChecks(); }
}

/** Open a saved search (full-text search over all folders of the group). */
async function openSaved(s) {
  state.current = { type: 'saved', id: s.id, query: s.query, name: s.name, accountIds: accountsOf(activeGroup()).map((a) => a.id), role: '' };
  await openCurrent();
}

/** Save the current search as a smart mailbox. */
async function saveSearch() {
  const query = state.query;
  if (!query) return;
  const name = await askText(t('saveSearch'), query);
  if (!name) return;
  const savedSearches = [...(state.settings.savedSearches || []), { id: uid(), name, query }];
  state.settings = await guard(() => api.saveSettings({ savedSearches })) || state.settings;
  renderSidebar();
  toast(t('searchSaved'));
}

async function renameSavedSearch(s) {
  const name = await askText(t('rename'), s.name);
  if (!name) return;
  const savedSearches = (state.settings.savedSearches || []).map((x) => (x.id === s.id ? { ...x, name } : x));
  state.settings = await guard(() => api.saveSettings({ savedSearches })) || state.settings;
  if (state.current?.type === 'saved' && state.current.id === s.id) { state.current.name = name; $('#folder-title').textContent = name; }
  renderSidebar();
}

async function deleteSavedSearch(s) {
  const savedSearches = (state.settings.savedSearches || []).filter((x) => x.id !== s.id);
  state.settings = await guard(() => api.saveSettings({ savedSearches })) || state.settings;
  if (state.current?.type === 'saved' && state.current.id === s.id) await openGroupStart(activeGroup());
  else renderSidebar();
}

/** Open the unified inbox of a group ('all' = inboxes of all accounts). */
async function openUnified(groupId) {
  const name = groupId === 'all' ? t('allInboxes') : groupById(groupId).name;
  state.current = { type: 'unified', groupId, name, accountIds: accountsOf(groupId).map((a) => a.id), role: 'inbox' };
  await openCurrent();
}

async function openCurrent() {
  state.page = 0;
  state.query = $('#search').value = '';
  $('#btn-save-search').classList.add('hidden');
  state.selected = null;
  state.sel.clear();
  renderSidebar();
  renderMessage();
  // The window title names the mailbox, which tells several windows apart.
  document.title = state.current?.name ? `${state.current.name} – MailSpace` : 'MailSpace';
  await loadMessages();
}

/**
 * Fetch one page of the current mailbox. For a unified inbox the same page
 * is requested from the inbox of every member account and merged by date.
 */
async function fetchPage(page) {
  const cur = state.current;
  // Smart mailboxes and saved searches: one page from the local cache.
  if (cur.type === 'smart' || cur.type === 'saved') {
    if (page > 0) return { total: state.total, messages: [] };
    const ids = cur.accountIds;
    // smartList returns a plain list, searchAll a page ({total, messages}).
    const tag = cur.kind === 'tag' ? allTags().find((x) => x.id === cur.tagId) : null;
    if (cur.kind === 'tag' && !tag) return { total: 0, messages: [] };
    const found = cur.type === 'smart' ? await api.smartList(ids, cur.kind, startOfToday(), tag ? tagRef(tag) : undefined)
      : (await api.searchAll(ids, state.query ? `${cur.query} ${state.query}` : cur.query)).messages || [];
    const messages = state.query && cur.type === 'smart'
      ? found.filter((m) => `${m.subject} ${m.from?.name} ${m.from?.address}`.toLowerCase().includes(state.query.toLowerCase()))
      : found;
    return { total: messages.length, messages };
  }
  // Search in all folders: answered by the local full-text index.
  if (state.query && state.searchAll) {
    if (page > 0) return { total: state.total, messages: [] };
    return api.searchAll(cur.type === 'folder' ? [cur.accountId] : cur.accountIds, state.query);
  }
  if (cur.type === 'folder') {
    const res = await api.list(cur.accountId, cur.folder, page, state.query);
    res.messages.forEach((m) => { m.accountId = cur.accountId; m.folder = cur.folder; });
    return res;
  }
  const parts = await Promise.all(cur.accountIds.map(async (id) => {
    const inbox = inboxOf(id);
    if (!inbox) return { total: 0, messages: [] };
    const res = await api.list(id, inbox.path, page, state.query)
      .catch((e) => { toast(`${accountLabel(accountById(id))}: ${errorText(e)}`, true); return { total: 0, messages: [] }; });
    res.messages.forEach((m) => { m.accountId = id; m.folder = inbox.path; });
    return res;
  }));
  return {
    total: parts.reduce((n, p) => n + p.total, 0),
    messages: parts.flatMap((p) => p.messages).sort((a, b) => b.date.localeCompare(a.date))
  };
}

/**
 * First page of the current mailbox as stored in the local cache (null if
 * nothing is cached). Shown at once while the server is asked.
 */
async function cachedPage() {
  const cur = state.current;
  if (cur.type === 'smart' || cur.type === 'saved') return null;
  const ids = cur.type === 'folder' ? [cur.accountId] : cur.accountIds;
  const parts = await Promise.all(ids.map(async (id) => {
    const folder = cur.type === 'folder' ? cur.folder : inboxOf(id)?.path;
    if (folder == null) return null;
    const res = await api.cachedList(id, folder).catch(() => null);
    res?.messages.forEach((m) => { m.accountId = id; m.folder = folder; });
    return res;
  }));
  if (parts.every((p) => !p)) return null;
  const ok = parts.filter(Boolean);
  return {
    total: ok.reduce((n, p) => n + p.total, 0),
    messages: ok.flatMap((p) => p.messages).sort((a, b) => b.date.localeCompare(a.date))
  };
}

/** Show a page of messages (see loadMessages). */
function showPage(res, append, requestedAt = -Infinity) {
  // Messages removed after this list was requested stay removed (see
  // removedKeys); the others exist on the server, whatever happened before.
  const fresh = res.messages.filter((m) => !wasRemoved(m, requestedAt));
  const gone = res.messages.length - fresh.length;
  for (const m of fresh) removedKeys.delete(msgKey(m));
  // Search results of the local index may repeat on later server pages.
  const known = append ? new Set(state.messages.map(msgKey)) : null;
  state.messages = append ? state.messages.concat(fresh.filter((m) => !known.has(msgKey(m)))) : fresh;
  state.total = Math.max(0, res.total - gone);
  // The open message may have disappeared (moved, deleted or sent elsewhere).
  if (!append && state.selected && !state.messages.some((m) => sameMsg(m, state.selected.summary))) {
    state.selected = null;
    renderMessage();
  }
  renderList();
}

/**
 * (Re-)load the current mailbox; `append` loads the next page. `quiet`
 * keeps the list on screen while loading (automatic refresh). Otherwise the
 * cached copy of the mailbox is shown at once while the server is asked.
 */
async function loadMessages(append = false, quiet = false) {
  if (!state.current) return;
  const current = state.current;
  $('#folder-title').textContent = current.name;
  renderOfflineNote();
  if (!append) {
    state.page = 0;
    const cachedAt = Date.now();
    const early = !quiet && !state.query ? await cachedPage() : null;
    if (early && state.current === current) showPage(early, false, cachedAt);
    else if (!quiet) $('#message-list').innerHTML = `<li class="muted">${esc(t('loading'))}</li>`;
  }
  const requestedAt = Date.now();
  const res = await guard(() => fetchPage(state.page));
  // The user may have opened another mailbox in the meantime.
  if (state.current !== current) return;
  if (!res) { if (!quiet && !state.messages.length) $('#message-list').innerHTML = ''; return; }
  showPage(res, append, requestedAt);
  if (append) return;
  // POP3 accounts download new mail while listing; refresh their (local,
  // therefore cheap) folder counts so the sidebar badges are up to date.
  const ids = current.accountIds || [current.accountId];
  const pop = ids.filter((id) => accountById(id)?.protocol === 'pop3');
  if (pop.length) {
    await Promise.all(pop.map(async (id) => { state.folders[id] = await api.folders(id).catch(() => state.folders[id]); }));
    renderSidebar();
  }
}

/** Note above the list while the shown accounts have no connection. */
function renderOfflineNote() {
  const cur = state.current;
  const ids = !cur ? [] : cur.type === 'folder' ? [cur.accountId] : cur.accountIds;
  $('#offline-note').classList.toggle('hidden', !ids.some((id) => state.offline.has(id)));
}

/** Identity of a message across accounts. */
const msgKey = (m) => `${m.accountId}|${m.folder}|${m.uid}`;

/**
 * Messages deleted or moved away in this window, with the time the server
 * had carried out the change. A list that was requested BEFORE that time
 * (the automatic refresh, push, a slow page) may still contain them - with
 * their old identity, which no longer exists on the server (Outlook gives
 * a moved message a new id). Such answers must not bring them back.
 * A list requested afterwards shows the server's real state and is taken
 * as it is - also when a message came back under the same identity (e.g.
 * "Not spam" in a POP3 account, whose messages keep their number).
 */
const removedKeys = new Map();
const REMOVED_MAX = 2000;
function rememberRemoved(list) {
  const now = Date.now();
  for (const m of list) { removedKeys.delete(msgKey(m)); removedKeys.set(msgKey(m), now); }
  // Oldest entries first (insertion order): keep the map small.
  for (const k of removedKeys.keys()) { if (removedKeys.size <= REMOVED_MAX) break; removedKeys.delete(k); }
}
/** Was the message removed after `since` (time a list was requested)? Without `since`: removed at all. */
const wasRemoved = (m, since = -Infinity) => (removedKeys.get(msgKey(m)) ?? -Infinity) > since;
const sameMsg = (a, b) => a && b && msgKey(a) === msgKey(b);

/** Is the conversation view switched on? */
const threadsOn = () => state.settings.conversationView !== false;

/**
 * Rows of the list: one per conversation (conversation view) or one per
 * message. Each row has a key and its messages, newest first.
 */
function buildRows() {
  if (threadsOn()) return Threads.groupThreads(state.messages, msgKey);
  return state.messages.map((m) => ({ key: msgKey(m), messages: [m], latest: m, unread: m.seen ? 0 : 1, flagged: m.flagged }));
}

/** Row that contains a message. */
const rowOf = (m) => state.rows.find((r) => r.messages.some((x) => sameMsg(x, m)));

/** Messages the toolbar actions apply to: the selected rows, else the open message. */
function selectedMessages() {
  if (state.sel.size) return state.rows.filter((r) => state.sel.has(r.key)).flatMap((r) => r.messages);
  return state.selected ? [state.selected.summary] : [];
}

function renderList() {
  const ul = $('#message-list');
  ul.innerHTML = '';
  state.rows = buildRows();
  // Forget selected rows that no longer exist.
  const keys = new Set(state.rows.map((r) => r.key));
  for (const k of [...state.sel]) if (!keys.has(k)) state.sel.delete(k);
  const showRecipient = ['sent', 'drafts'].includes(state.current?.role);
  const showAccount = state.current?.type === 'unified';
  // Results of "search all folders" and smart mailboxes: account and folder of each message.
  const showFolder = !!(state.query && state.searchAll) || ['smart', 'saved'].includes(state.current?.type);
  state.rows.forEach((row, index) => {
    const m = row.latest;
    const li = document.createElement('li');
    li.className = (row.unread ? 'unread' : '') + (row.flagged ? ' flagged' : '');
    li.dataset.key = row.key;
    if (state.sel.has(row.key)) li.classList.add('selected');
    const who = showRecipient ? fmtAddrs(m.to)
      : [...new Set(row.messages.map((x) => x.from.name || x.from.address))].slice(0, 3).join(', ');
    const count = row.messages.length > 1 ? `<span class="thread-count">${row.messages.length}</span>` : '';
    // Marks after the subject: priority, paper clip (files attached), flag.
    const prio = row.messages.some((x) => x.priority === 'high') ? 'high' : m.priority === 'low' ? 'low' : '';
    const marks = (prio ? `<span class="prio-mark ${prio}" title="${esc(t(prio === 'high' ? 'priorityHigh' : 'priorityLow'))}">${icon(prio === 'high' ? 'priorityHigh' : 'priorityLow')}</span>` : '') +
      (row.messages.some((x) => x.hasAttachments) ? `<span class="att-mark" title="${esc(t('hasAttachments'))}">${icon('attach')}</span>` : '') +
      (row.flagged ? icon('flag', 'flag-mark') : '') +
      tagDotsHtml(row.messages);
    li.innerHTML = `<div class="row1"><span class="sender">${esc(who)}</span>${count}<span class="date">${esc(fmtDate(m.date))}</span></div>
      <div class="row2"><span class="subject">${esc(m.subject || t('noSubject'))}</span>${marks}</div>
      ${showAccount || showFolder ? `<div class="account-tag">${esc(locationOf(m, showFolder))}</div>` : ''}`;
    // Account name in the account's colour (set through the DOM: the CSP
    // allows no inline style attributes).
    applyTagColors(li);
    const tag = $('.account-tag', li);
    if (tag && accountColor(accountById(m.accountId))) tag.style.color = accountColor(accountById(m.accountId));
    li.onclick = (e) => clickRow(row, index, e);
    li.ondblclick = () => openMessageWindow(row.latest);
    li.addEventListener('contextmenu', (e) => rowMenu(e, row, index));
    // Drag messages onto a folder in the sidebar.
    li.draggable = true;
    li.addEventListener('dragstart', (e) => {
      if (!state.sel.has(row.key)) { state.sel = new Set([row.key]); state.anchor = index; markSelection(); }
      state.dragMessages = selectedMessages();
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('application/x-mailspace-messages', String(state.dragMessages.length));
      const ghost = $('#drag-ghost');
      ghost.textContent = t('nMessages', { n: state.dragMessages.length });
      e.dataTransfer.setDragImage(ghost, 10, 10);
    });
    li.addEventListener('dragend', () => { state.dragMessages = null; clearDropMarks(); });
    ul.append(li);
  });
  $('#folder-count').textContent = state.total ? ` ${state.total}` : '';
  // "Load more" is the last entry of the list: it only comes into view
  // when the list has been scrolled to its end (or is shorter than the pane).
  if (state.messages.length < state.total) {
    const more = document.createElement('li');
    more.id = 'list-more';
    const btn = document.createElement('button');
    btn.id = 'btn-more';
    btn.textContent = t('loadMore');
    btn.onclick = () => { btn.disabled = true; state.page++; loadMessages(true); };
    more.append(btn);
    ul.append(more);
  }
}

/** "Account" or "Account · Folder" for the tag below a list row. */
function locationOf(m, withFolder) {
  const parts = [];
  if (state.accounts.length > 1 || !withFolder) parts.push(accountLabel(accountById(m.accountId)));
  if (withFolder) {
    const f = state.folders[m.accountId]?.find((x) => x.path === m.folder);
    parts.push(f ? folderName(f) : m.folder);
  }
  return parts.join(' · ');
}

/** Update the "selected" marks without rebuilding the list. */
function markSelection() {
  $('#message-list').querySelectorAll('li[data-key]').forEach((li) => li.classList.toggle('selected', state.sel.has(li.dataset.key)));
}

/**
 * Click on a row: plain click opens it, Ctrl/Cmd adds or removes it from
 * the selection, Shift selects a range (like Finder, Explorer, Thunderbird).
 */
function clickRow(row, index, e) {
  if (e.shiftKey && state.anchor != null) {
    const [a, b] = [Math.min(state.anchor, index), Math.max(state.anchor, index)];
    state.sel = new Set(state.rows.slice(a, b + 1).map((r) => r.key));
  } else if (e.ctrlKey || e.metaKey) {
    if (state.sel.has(row.key)) state.sel.delete(row.key); else state.sel.add(row.key);
    state.anchor = index;
  } else {
    state.sel = new Set([row.key]);
    state.anchor = index;
    markSelection();
    openMessage(row.latest);
    return;
  }
  markSelection();
  if (state.sel.size === 1) {
    const only = state.rows.find((r) => state.sel.has(r.key));
    openMessage(only.latest);
  } else {
    renderMessage();
  }
}

/** Select the row at a list position (keyboard navigation). */
function selectRowAt(index, extend = false) {
  const row = state.rows[index];
  if (!row) return;
  if (extend && state.anchor != null) {
    const [a, b] = [Math.min(state.anchor, index), Math.max(state.anchor, index)];
    state.sel = new Set(state.rows.slice(a, b + 1).map((r) => r.key));
    markSelection();
    renderMessage();
  } else {
    state.sel = new Set([row.key]);
    state.anchor = index;
    markSelection();
    openMessage(row.latest);
  }
  $(`#message-list li[data-key="${CSS.escape(row.key)}"]`)?.scrollIntoView({ block: 'nearest' });
}

/** Index of the row that is currently open (or -1). */
const currentRowIndex = () => (state.selected ? state.rows.findIndex((r) => r.messages.some((x) => sameMsg(x, state.selected.summary))) : -1);

/* ------------------------------------------------------------------ */
/* Moving messages by drag and drop                                    */
/* ------------------------------------------------------------------ */

function clearDropMarks() {
  document.querySelectorAll('.drop-target').forEach((el) => el.classList.remove('drop-target'));
}

/** Can the dragged messages be dropped onto this folder? (same account only) */
function canDrop(accountId, folderPath) {
  const list = state.dragMessages;
  return !!list?.length && list.every((m) => m.accountId === accountId) && list.some((m) => m.folder !== folderPath);
}

/** Move messages to a folder of their account. */
async function moveMessages(list, target) {
  const moved = [];
  const undo = [];
  for (const m of list) {
    if (m.folder === target) continue;
    const newUid = await guard(() => api.move(m.accountId, m.folder, m.uid, target).then((u) => ({ u })));
    if (!newUid) continue;
    moved.push(m);
    undo.push({ accountId: m.accountId, back: m.folder, folder: target, uid: newUid.u ?? null, messageId: m.messageId || '' });
  }
  if (moved.length) {
    removeMessages(moved);
    offerUndo(t('movedN', { n: moved.length }), undo);
    refreshCounts(moved);
  }
}

/* --- Undo (move, delete, archive, spam) -------------------------------- */

/**
 * Actions that can be undone, newest last. Each entry lists where messages
 * are now ({folder, uid}) and where they came from (`back`); undoing moves
 * them back (the main process finds a message by its Message-ID when the
 * server did not report the new uid). Deleting permanently cannot be undone.
 */
const undoStack = [];
const UNDO_MAX = 20;

/** Remember an action and show the note with an "Undo" button. */
function offerUndo(message, items) {
  const valid = items.filter((x) => x && x.folder && x.back && x.folder !== x.back);
  if (!valid.length) { toast(message); return; }
  undoStack.push(valid);
  if (undoStack.length > UNDO_MAX) undoStack.shift();
  toast(message, false, { label: t('menuUndo'), run: undoLast });
}

/** Undo the latest action (Ctrl+Z / Cmd+Z, Edit menu, button in the note). */
async function undoLast() {
  const items = undoStack.pop();
  if (!items) { toast(t('nothingToUndo')); return; }
  let done = 0;
  for (const x of items) {
    if (await guard(() => api.undoMove(x.accountId, x.folder, x.uid, x.back, x.messageId).then(() => true))) done++;
  }
  if (done) toast(t('undoneN', { n: done }));
  refreshCounts(items);
  await loadMessages(false, true);
}

/**
 * Undo/Redo from the menu or the keyboard: in a text field the text is
 * meant; elsewhere the last action on messages.
 */
function editCommand(cmd) {
  const el = document.activeElement;
  const typing = el && (['INPUT', 'TEXTAREA'].includes(el.tagName) || el.isContentEditable);
  if (typing) { document.execCommand(cmd); return; }
  if (cmd === 'undo' && !$('#modal').open && !$('#picker').open) undoLast();
}

/** Reload the folder lists of the accounts concerned (unread badges). */
async function refreshCounts(list) {
  const ids = [...new Set(list.map((m) => m.accountId))];
  await Promise.all(ids.map(async (id) => { state.folders[id] = await api.folders(id).catch(() => state.folders[id]); }));
  renderSidebar();
  updateBadge();
}

/* ------------------------------------------------------------------ */
/* Reading pane                                                        */
/* ------------------------------------------------------------------ */

/** Number of the latest request to open a message (older answers are ignored). */
let openTicket = 0;

function openMessage(summary) {
  state.opening = loadAndShow(summary, ++openTicket);
  return state.opening;
}

async function loadAndShow(summary, ticket) {
  let msg;
  try {
    msg = await api.get(summary.accountId, summary.folder, summary.uid);
  } catch (err) {
    if (ticket !== openTicket) return;
    // The message no longer exists on the server (deleted or moved in
    // another program or window): take it out of the list instead of
    // leaving an entry that can never be opened.
    if (err?.code === 'NOT_FOUND') {
      toast(t('messageGone'), true);
      removeMessages([summary]);
      return;
    }
    toast(errorText(err), true);
    return;
  }
  // Another message was chosen meanwhile, or this one was deleted: an
  // answer that arrives late must not replace what is shown now.
  if (ticket !== openTicket || !msg) return;
  if (wasRemoved(summary)) return;
  if (!summary.seen) {
    summary.seen = true;
    // The unread badge is cosmetic: a problem there must never keep the
    // message from being shown.
    try { changeUnread(summary.accountId, summary.folder, -1); } catch (err) { console.error(err); }
  }
  state.selected = { ...msg, summary };
  state.remoteAllowed = state.settings.loadRemoteImages;
  // Keep the selection in step with the open message.
  const row = rowOf(summary);
  if (row && !state.sel.has(row.key)) { state.sel = new Set([row.key]); }
  // The message is shown even if the list cannot be redrawn, and an error
  // while showing it is reported instead of leaving the pane silently empty.
  try { renderList(); } catch (err) { console.error(err); }
  try {
    renderMessage();
  } catch (err) {
    console.error(err);
    toast(`${t('displayError')} (${err?.message || err})`, true);
  }
}

/** Adjust an unread badge locally without reloading all folders. */
function changeUnread(accountId, folderPath, delta) {
  const f = state.folders[accountId]?.find((x) => x.path === folderPath);
  if (f) { f.unseen = Math.max(0, (f.unseen || 0) + delta); renderSidebar(); updateBadge(); }
}

function renderMessage() {
  const multi = state.sel.size > 1;
  const m = multi ? null : state.selected;
  $('#reader-empty').classList.toggle('hidden', !!m || multi);
  $('#reader-multi').classList.toggle('hidden', !multi);
  $('#reader-content').classList.toggle('hidden', !m);
  if (multi) return renderMulti();
  if (!m) return undefined;
  const { accountId, folder } = m.summary;
  $('#msg-subject').textContent = m.subject || t('noSubject');
  $('#msg-from').textContent = fmtAddrs(m.from);
  $('#msg-to').textContent = `${t('to')}: ${fmtAddrs(m.to)}` + (m.cc.length ? `   ${t('cc')}: ${fmtAddrs(m.cc)}` : '');
  $('#msg-date').textContent = fmtLong(m.date);
  // Body first: sanitised HTML or plain text, inside the sandboxed iframe,
  // with tracking pixels and link trackers removed and suspicious links
  // marked (render.js).
  const body = MailRender.body(m, { remoteAllowed: state.remoteAllowed, protect: protectOn() });
  const remote = state.remoteAllowed;
  MailRender.showInFrame($('#msg-body'), body.html, (html) => api.viewBody(html, remote));
  $('#remote-banner').classList.toggle('hidden', !body.hasRemote || state.remoteAllowed);

  // Additions around the message. Each one on its own: a problem in one of
  // them must not keep the message from being shown (it is reported in the
  // developer console).
  const extra = (fn) => { try { fn(); } catch (err) { console.error(err); } };
  // Drafts can be opened in the composer.
  extra(() => {
    const isDraft = state.folders[accountId]?.find((f) => f.path === folder)?.role === 'drafts';
    $('#btn-edit-draft').classList.toggle('hidden', !isDraft);
  });
  // "Spam" or, in the spam folder, "Not spam".
  extra(() => showSpamButtons($('#reader-content .toolbar'), [m.summary]));
  extra(() => renderThreadPanel(m));
  extra(() => renderSenderCheck(m));
  extra(() => renderPrivacyNote(body));
  extra(() => renderPriority(m));
  extra(() => renderMessageTags(m.summary));
  extra(() => renderReceipt(m));

  // Attachments: images and PDFs can be previewed, everything can be saved.
  const box = $('#msg-attachments');
  box.innerHTML = '';
  for (const a of m.attachments) {
    const previewable = /^image\/(png|jpe?g|gif|webp|bmp|avif)$/i.test(a.contentType) || /pdf/i.test(a.contentType) || /\.pdf$/i.test(a.filename);
    const chip = document.createElement('span');
    chip.className = 'att';
    chip.innerHTML = `<button class="att-main" title="${esc(previewable ? t('preview') : t('saveAttachment'))}">${icon(previewable ? 'eye' : 'attach')}<span>${esc(a.filename)} (${esc(fmtSize(a.size))})</span></button>
      <button class="att-save icon-btn" title="${esc(t('saveAttachment'))}">${icon('download')}</button>`;
    const save = () => guard(async () => { if (await api.saveAttachment(accountId, folder, m.uid, a.index)) toast(t('attachmentSaved')); });
    $('.att-save', chip).onclick = save;
    $('.att-main', chip).onclick = () => (previewable ? previewAttachment(m, a) : save());
    box.append(chip);
  }
  return undefined;
}

/** "High importance" / "Low importance" below the header. */
function renderPriority(m) {
  const el = $('#msg-prio');
  el.classList.toggle('hidden', !m.priority);
  el.classList.toggle('high', m.priority === 'high');
  el.innerHTML = m.priority ? `${icon(m.priority === 'high' ? 'priorityHigh' : 'priorityLow')}<span>${esc(t(m.priority === 'high' ? 'priorityHigh' : 'priorityLow'))}</span>` : '';
}

/**
 * Read receipt requested by the sender (RFC 8098). Depending on the setting
 * MailSpace asks (banner), sends it or refuses it silently. A receipt is
 * never sent without the user's consent: "always" is a choice in the settings.
 */
function renderReceipt(m) {
  const banner = $('#mdn-banner');
  banner.classList.add('hidden');
  if (!m.mdnTo) return;
  const { accountId, folder } = m.summary;
  const texts = { text: t('receiptText', { subject: m.subject || t('noSubject'), date: fmtLong(m.date) }), subjectPrefix: t('receiptSubject') };
  const answer = async (send, quiet) => {
    m.mdnTo = '';
    banner.classList.add('hidden');
    const ok = await (quiet ? api.answerReceipt(accountId, folder, m.uid, send, texts).catch(() => false)
      : guard(() => api.answerReceipt(accountId, folder, m.uid, send, texts)));
    if (ok && send && !quiet) toast(t('receiptSent'));
  };
  const policy = state.settings.mdnPolicy || 'ask';
  if (policy === 'never') { answer(false, true); return; }
  if (policy === 'always') { answer(true, true); return; }
  $('#mdn-text').textContent = t('receiptAsked', { who: m.mdnTo });
  $('#btn-mdn-send').onclick = () => answer(true, false);
  $('#btn-mdn-ignore').onclick = () => answer(false, false);
  banner.classList.remove('hidden');
}

/** Is tracking protection switched on (default: yes)? */
const protectOn = () => state.settings.trackingProtection !== false;

/**
 * Sender verification next to the sender (SPF/DKIM/DMARC as found by the
 * user's provider) and a warning when the display name contains another
 * address than the real sender.
 */
function renderSenderCheck(m) {
  const info = MailRender.senderInfo(m, t);
  const badge = $('#msg-check');
  badge.className = `sender-check ${info.badge}` + (info.badge ? '' : ' hidden');
  badge.innerHTML = info.badge ? `${icon(info.badge === 'pass' ? 'verified' : 'warning')}<span>${esc(info.badgeText)}</span>` : '';
  badge.title = info.badgeTitle;
  const spoof = $('#msg-spoof');
  spoof.classList.toggle('hidden', !info.spoof);
  spoof.innerHTML = info.spoof ? `${icon('warning')}<span>${esc(t('senderSpoof'))}</span>` : '';
}

/** One line about removed trackers, cleaned and suspicious links. */
function renderPrivacyNote(body) {
  const parts = [];
  if (body.warnings) parts.push(t('suspiciousLinks', { n: body.warnings }));
  if (body.trackers) parts.push(t('trackersBlocked', { n: body.trackers }));
  if (body.cleaned) parts.push(t('linksCleaned', { n: body.cleaned }));
  const note = $('#msg-privacy');
  note.classList.toggle('hidden', !parts.length);
  note.classList.toggle('warn', !!body.warnings);
  note.innerHTML = parts.length ? `${icon(body.warnings ? 'warning' : 'shield')}<span>${esc(parts.join(' · '))}</span>` : '';
}

/** Fill a "Move to …" selector with the folders of an account. */
function fillMoveSelect(sel, accountId, exclude) {
  sel.innerHTML = `<option value="">${esc(t('moveTo'))}</option>`;
  for (const f of sortedFolders(accountId)) {
    if (f.path === exclude) continue;
    const o = document.createElement('option');
    o.value = f.path;
    o.textContent = ' '.repeat((f.depth || 0) * 3) + folderName(f);
    sel.append(o);
  }
}

/**
 * Conversation panel above the message: all messages of the conversation,
 * the open one highlighted; a click opens another one.
 */
function renderThreadPanel(m) {
  const panel = $('#thread-panel');
  const row = threadsOn() ? rowOf(m.summary) : null;
  if (!row || row.messages.length < 2) { panel.classList.add('hidden'); panel.innerHTML = ''; return; }
  panel.classList.remove('hidden');
  panel.innerHTML = `<div class="thread-title">${esc(t('conversationN', { n: row.messages.length }))}</div>`;
  for (const x of row.messages) {
    const item = document.createElement('button');
    item.className = 'thread-item' + (sameMsg(x, m.summary) ? ' current' : '') + (x.seen ? '' : ' unread');
    item.innerHTML = `<span class="sender">${esc(x.from.name || x.from.address)}</span><span class="muted">${esc(fmtDate(x.date))}</span>`;
    item.onclick = () => openMessage(x);
    panel.append(item);
  }
}

/** Is a message in the spam folder of its account? */
const inJunk = (m) => folderWithRole(m.accountId, 'junk')?.path === m.folder;

/** Show either the "Spam" or the "Not spam" button of a toolbar. */
function showSpamButtons(bar, list) {
  const junk = list.length > 0 && list.every(inJunk);
  $('[data-act="junk"]', bar).classList.toggle('hidden', junk);
  $('[data-act="notJunk"]', bar).classList.toggle('hidden', !junk);
}

/** Reading pane while several conversations/messages are selected. */
function renderMulti() {
  const list = selectedMessages();
  showSpamButtons($('#reader-multi'), list);
  $('#multi-count').textContent = t('nMessages', { n: list.length });
  const accounts = new Set(list.map((m) => m.accountId));
  const sel = $('#multi-move');
  if (accounts.size === 1) {
    sel.disabled = false;
    fillMoveSelect(sel, list[0].accountId, list.every((x) => x.folder === list[0].folder) ? list[0].folder : null);
  } else {
    sel.disabled = true;
    sel.innerHTML = `<option>${esc(t('moveTo'))}</option>`;
  }
}

/** Show an image in a dialog or a PDF in its own window. */
async function previewAttachment(m, a) {
  const res = await guard(() => api.previewAttachment(m.summary.accountId, m.summary.folder, m.uid, a.index));
  if (!res || res.kind !== 'image') return;
  const dlg = $('#picker');
  dlg.innerHTML = `<div class="modal-head">${esc(res.filename)}</div>
    <div class="modal-body preview"><img alt=""></div>
    <div class="modal-foot"><button id="pv-save">${icon('download')}<span>${esc(t('saveAttachment'))}</span></button>
      <span class="spacer"></span><button id="pv-close" class="primary">${esc(t('close'))}</button></div>`;
  $('img', dlg).src = res.url; // data: URL created by the main process
  $('#pv-close', dlg).onclick = () => dlg.close();
  $('#pv-save', dlg).onclick = () => guard(async () => { if (await api.saveAttachment(m.summary.accountId, m.summary.folder, m.uid, a.index)) toast(t('attachmentSaved')); });
  dlg.showModal();
}

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

/** Folder with a role in an account ('archive', 'junk', ...). */
const folderWithRole = (accountId, role) => state.folders[accountId]?.find((f) => f.role === role);

/** Handle toolbar / menu / keyboard actions. */
async function messageAction(act) {
  switch (act) {
    case 'compose': return openCompose();
    case 'refresh': return refreshAll();
    case 'settings': return openSettings();
    case 'addAccount': return openAccountDialog();
    case 'groups': return openGroupsDialog();
    case 'scheduled': return openScheduledDialog();
    case 'shortcuts': return openShortcuts();
    case 'importThunderbird': return importThunderbird();
    case 'importMessages': return state.current?.type === 'folder' ? importMessagesInto(state.current.accountId, state.current.folder) : toast(t('chooseFolderFirst'), true);
    case 'exportFolder': return state.current?.type === 'folder' ? exportFolder(state.current.accountId, state.current.folder, state.current.name) : toast(t('chooseFolderFirst'), true);
    case 'backup': return backupSettings();
    case 'restore': return restoreSettings();
    case 'undo':
    case 'redo': return editCommand(act);
    case 'addressBook': return openAddressBook();
    case 'importContacts': return importContactsFile();
    case 'exportContacts': return exportContactsFile();
    case 'rules': return openRulesDialog();
    case 'manageTags': return openTagsDialog();
    case 'saveSearch': return saveSearch();
    case 'toggleThreads':
      state.settings = await guard(() => api.saveSettings({ conversationView: !threadsOn() })) || state.settings;
      toast(threadsOn() ? t('conversationOn') : t('conversationOff'));
      return renderList();
    default: break;
  }
  // A message opened from the context menu may still be loading.
  // (Waits at most a few seconds, so a slow server never blocks the actions.)
  if (state.opening) await Promise.race([state.opening.catch(() => {}), new Promise((r) => setTimeout(r, 4000))]);
  const list = selectedMessages();
  const m = state.selected;
  if (!list.length) return undefined;
  switch (act) {
    case 'reply': return m && openCompose(replyDraft(m, false));
    case 'replyAll': return m && openCompose(replyDraft(m, true));
    case 'forward': return m && openCompose(forwardDraft(m));
    case 'editDraft': return m && editDraft(m);
    case 'print': return m && printMessage(m, 'print');
    case 'savePdf': return m && printMessage(m, 'pdf');
    case 'openWindow': return m && openMessageWindow(m.summary);
    case 'tag': return tagMenuFromToolbar();
    case 'clearTags': return clearTags(list);
    case 'flag': {
      const value = !list.every((x) => x.flagged);
      for (const x of list) { x.flagged = value; await guard(() => api.setFlags(x.accountId, x.folder, x.uid, { flagged: value })); }
      return renderList();
    }
    case 'unread':
    case 'read':
    case 'toggleRead': {
      const seen = act === 'read' || (act === 'toggleRead' && list.some((x) => !x.seen));
      for (const x of list) {
        if (x.seen === seen) continue;
        x.seen = seen;
        await guard(() => api.setFlags(x.accountId, x.folder, x.uid, { seen }));
        changeUnread(x.accountId, x.folder, seen ? -1 : 1);
      }
      return renderList();
    }
    case 'delete': {
      const done = [];
      const undo = [];
      for (const x of list) {
        const res = await guard(() => api.remove(x.accountId, x.folder, x.uid).then((r) => r || {}));
        if (!res) continue;
        done.push(x);
        if (!res.permanent && res.folder) undo.push({ accountId: x.accountId, back: x.folder, folder: res.folder, uid: res.uid ?? null, messageId: x.messageId || '' });
      }
      if (done.length) {
        removeMessages(done);
        if (undo.length) offerUndo(t('deletedN', { n: done.length }), undo);
        refreshCounts(done);
      }
      return undefined;
    }
    case 'junk': return markSpam(list.filter((x) => !inJunk(x)));
    case 'notJunk': return markNotSpam(list.filter(inJunk));
    case 'move': {
      if (new Set(list.map((x) => x.accountId)).size > 1) return toast(t('moveOneAccount'), true);
      const target = await chooseFolder(list[0].accountId, list.every((x) => x.folder === list[0].folder) ? list[0].folder : null);
      return target && moveMessages(list, target);
    }
    case 'archive': {
      // Every message goes to the archive folder of its own account.
      const byAccount = new Map();
      for (const x of list) {
        const target = folderWithRole(x.accountId, act);
        if (!target) { toast(t('noArchive'), true); return undefined; }
        if (!byAccount.has(target.path + '|' + x.accountId)) byAccount.set(target.path + '|' + x.accountId, { target: target.path, list: [] });
        byAccount.get(target.path + '|' + x.accountId).list.push(x);
      }
      for (const { target, list: part } of byAccount.values()) await moveMessages(part, target);
      return undefined;
    }
    case 'snooze': return snoozeMessages(list);
    case 'block': return blockSenders(list);
    case 'addSender': return addSendersToContacts(list);
    default: return undefined;
  }
}

/**
 * Print a message or save it as PDF. The page is built here (header and
 * sanitised body, see render.js) and rendered by the main process.
 * @param {'print'|'pdf'} mode
 */
async function printMessage(m, mode) {
  const html = MailRender.printDocument(m, {
    remoteAllowed: state.remoteAllowed, protect: protectOn(), t, fmtAddrs, fmtDate: fmtLong, lang: document.documentElement.lang
  });
  const done = await guard(() => api.printMessage(html, mode, m.subject || t('noSubject')));
  if (done && mode === 'pdf') toast(t('pdfSaved'));
}

/**
 * Mark messages as spam: each goes to the spam folder of its account (the
 * main process remembers where it came from, see "Not spam").
 */
async function markSpam(list) {
  if (!list.length) return;
  const done = [];
  const undo = [];
  for (const x of list) {
    let messageId = x.messageId;
    if (!messageId && state.selected && sameMsg(state.selected.summary, x)) messageId = state.selected.messageId;
    const res = await guard(() => api.markSpam(x.accountId, x.folder, x.uid, { messageId }).then((r) => r || {}));
    if (!res) continue;
    done.push(x);
    undo.push({ accountId: x.accountId, back: x.folder, folder: res.folder, uid: res.uid ?? null, messageId: messageId || '' });
  }
  if (done.length) {
    removeMessages(done);
    offerUndo(t('markedSpam', { n: done.length }), undo);
    refreshCounts(done);
  }
}

/** "Not spam": move messages from the spam folder back to where they came from. */
async function markNotSpam(list) {
  if (!list.length) return;
  const done = [];
  const undo = [];
  for (const x of list) {
    let messageId = x.messageId;
    if (!messageId && state.selected && sameMsg(state.selected.summary, x)) messageId = state.selected.messageId;
    const res = await guard(() => api.notSpam(x.accountId, x.folder, x.uid, { messageId }).then((r) => r || {}));
    if (!res) continue;
    done.push(x);
    undo.push({ accountId: x.accountId, back: x.folder, folder: res.folder, uid: res.uid ?? null, messageId: messageId || '' });
  }
  if (done.length) {
    removeMessages(done);
    offerUndo(t('notSpamDone', { n: done.length }), undo);
    refreshCounts(done);
  }
}

/** Ask for a folder of an account ("Move to…"); resolves to its path or null. */
function chooseFolder(accountId, exclude) {
  return new Promise((resolve) => {
    const dlg = $('#picker');
    dlg.innerHTML = `<div class="modal-head">${esc(t('moveToFolder'))}</div>
      <div class="modal-body"><select id="cf-folder" size="12" class="folder-pick"></select></div>
      <div class="modal-foot"><button id="cf-cancel">${esc(t('cancel'))}</button>
        <button id="cf-ok" class="primary">${esc(t('move'))}</button></div>`;
    const sel = $('#cf-folder', dlg);
    fillMoveSelect(sel, accountId, exclude);
    sel.querySelector('option[value=""]')?.remove();
    sel.selectedIndex = 0;
    const finish = (value) => { dlg.close(); resolve(value || null); };
    $('#cf-cancel', dlg).onclick = () => finish(null);
    $('#cf-ok', dlg).onclick = () => finish(sel.value);
    sel.ondblclick = () => finish(sel.value);
    sel.onkeydown = (e) => { if (e.key === 'Enter') finish(sel.value); };
    dlg.oncancel = () => resolve(null);
    dlg.showModal();
    sel.focus();
  });
}

/**
 * Context menu of a row in the message list: the actions of the reading
 * pane's toolbar (and of its "more" menu). A row that is not selected
 * becomes the selection first, as in Thunderbird and Apple Mail.
 */
function rowMenu(e, row, index) {
  e.preventDefault();
  if (!state.sel.has(row.key)) {
    state.sel = new Set([row.key]);
    state.anchor = index;
    markSelection();
    openMessage(row.latest);
  }
  const list = selectedMessages();
  const single = state.sel.size === 1;
  const m = row.latest;
  const act = (name) => () => messageAction(name);
  const isDraft = single && state.folders[m.accountId]?.find((f) => f.path === m.folder)?.role === 'drafts';
  const junk = list.every(inJunk);
  const oneAccount = new Set(list.map((x) => x.accountId)).size === 1;
  const items = [];
  if (single) {
    if (isDraft) items.push({ icon: 'edit', label: t('editDraft'), action: act('editDraft') });
    items.push(
      { icon: 'reply', label: t('reply'), action: act('reply') },
      { icon: 'replyAll', label: t('replyAll'), action: act('replyAll') },
      { icon: 'forward', label: t('forward'), action: act('forward') },
      { icon: 'window', label: t('openInWindow'), action: () => openMessageWindow(m) },
      '-'
    );
  }
  items.push(
    list.some((x) => !x.seen)
      ? { icon: 'read', label: t('markRead'), action: act('read') }
      : { icon: 'unread', label: t('markUnread'), action: act('unread') },
    { icon: 'flag', label: t('toggleFlag'), action: act('flag') },
    // Tags: a second menu at the same place (see tags.js).
    { icon: 'tag', label: `${t('tags')}…`, action: () => tagMenu({ preventDefault() {}, clientX: e.clientX, clientY: e.clientY }, list) },
    { icon: 'clock', label: `${t('snooze')}…`, action: act('snooze') },
    { icon: 'archive', label: t('archive'), action: act('archive') },
    junk ? { icon: 'notJunk', label: t('notSpam'), action: act('notJunk') } : { icon: 'junk', label: t('markSpam'), action: act('junk') }
  );
  if (oneAccount) items.push({ icon: 'move', label: `${t('moveToFolder')}…`, action: act('move') });
  if (single) {
    items.push('-',
      { icon: 'print', label: t('print'), action: act('print') },
      { icon: 'pdf', label: t('savePdf'), action: act('savePdf') });
  }
  items.push('-',
    { icon: 'personAdd', label: t('addToContacts'), action: act('addSender') },
    { icon: 'block', label: t('blockSender'), action: act('block') });
  items.push('-', { icon: 'trash', label: t('delete'), danger: true, action: act('delete') });
  contextMenu(e, items);
}

/** "More" button of the reading pane: print, PDF, own window. */
function moreMenu(e) {
  const r = e.currentTarget.getBoundingClientRect();
  contextMenu({ preventDefault() {}, clientX: r.right, clientY: r.bottom + 4 }, [
    { icon: 'print', label: t('print'), action: () => messageAction('print') },
    { icon: 'pdf', label: t('savePdf'), action: () => messageAction('savePdf') },
    '-',
    { icon: 'window', label: t('openInWindow'), action: () => messageAction('openWindow') },
    '-',
    { icon: 'personAdd', label: t('addToContacts'), action: () => messageAction('addSender') },
    { icon: 'block', label: t('blockSender'), action: () => messageAction('block') }
  ]);
}

/** Open a message in a window of its own (double-click, Enter). */
function openMessageWindow(summary) {
  guard(() => api.openMessageWindow(summary.accountId, summary.folder, summary.uid));
}

/**
 * Reply/forward requested by a message window: the composer lives in this
 * window, so the message is fetched again here.
 */
async function composeFor({ kind, accountId, folder, uid }) {
  const msg = await guard(() => api.get(accountId, folder, uid, { markSeen: false }));
  if (!msg) return;
  const m = { ...msg, summary: { accountId, folder, uid } };
  if (kind === 'forward') openCompose(forwardDraft(m));
  else openCompose(replyDraft(m, kind === 'replyAll'));
}

/** Save settings, accounts and groups to a file (no passwords). */
async function backupSettings() {
  if (await guard(() => api.backup())) toast(t('backupSaved'));
}

/** Restore a backup; restored accounts need their password / sign-in. */
async function restoreSettings() {
  const res = await guard(() => api.restore());
  if (!res) return;
  state.settings = await api.getSettings();
  applyLanguage();
  await loadSidebar();
  renderGroupSwitch();
  toast(t('backupRestored', { n: res.accounts }));
  if (state.accounts.length && !state.current) await openGroupStart(activeGroup());
}

/** Remove messages from the list and open the next one. */
function removeMessages(list) {
  rememberRemoved(list);
  const keys = new Set(list.map(msgKey));
  const index = Math.max(0, currentRowIndex());
  state.messages = state.messages.filter((x) => !keys.has(msgKey(x)));
  state.total = Math.max(0, state.total - list.length);
  state.sel.clear();
  const wasOpen = state.selected && keys.has(msgKey(state.selected.summary));
  if (wasOpen) state.selected = null;
  renderList();
  renderMessage();
  if (wasOpen || !state.selected) {
    const next = state.rows[index] || state.rows[index - 1];
    if (next) selectRowAt(state.rows.indexOf(next));
  }
}

/** "Remind me": move messages into the snooze folder until the chosen time. */
async function snoozeMessages(list) {
  const at = await chooseTime(t('snooze'));
  if (!at) return;
  const done = [];
  for (const x of list) {
    let messageId = x.messageId;
    if (!messageId && state.selected && sameMsg(state.selected.summary, x)) messageId = state.selected.messageId;
    const ok = await guard(() => api.snooze(x.accountId, x.folder, x.uid, at, { messageId, subject: x.subject }).then(() => true));
    if (ok) done.push(x);
  }
  if (done.length) {
    removeMessages(done);
    toast(t('snoozedUntil', { time: fmtLong(new Date(at).toISOString()) }));
    loadScheduled();
    refreshCounts(done);
  }
}

/* ------------------------------------------------------------------ */
/* Account setup                                                       */
/* ------------------------------------------------------------------ */

/** Choices for emptying trash / junk automatically (days; 0 = never). */
const CLEANUP_DAYS = [0, 7, 14, 30, 60, 90, 180, 365];

/** Show the account dialog for a new or an existing account. */
function openAccountDialog(existing) {
  const P = state.info.providers;
  const acc = existing ? structuredClone(existing) : { provider: 'imap' };
  const dlg = $('#modal');
  dlg.innerHTML = `
    <div class="modal-head">${esc(existing ? t('editAccount') : t('addAccount'))}</div>
    <div class="modal-body">
      <label class="field">${esc(t('accountType'))} <select name="provider" ${existing ? 'disabled' : ''}>
        ${Object.entries(P).map(([k, p]) => `<option value="${k}">${esc(providerLabel(k, p))}</option>`).join('')}</select></label>
      <label class="field">${esc(t('email'))} <input name="email" type="email" placeholder="name@example.com"></label>
      <label class="field">${esc(t('accountName'))} <input name="label" placeholder="${esc(t('accountNamePh'))}"></label>
      <label class="field">${esc(t('senderName'))} <input name="name" placeholder="${esc(t('senderNamePh'))}"></label>
      <div class="field"><span>${esc(t('accountColor'))}</span><div class="swatches" role="radiogroup" aria-label="${esc(t('accountColor'))}">
        ${ACCOUNT_COLORS.map(([c, name]) => `<label class="swatch${c ? '' : ' default'}" title="${esc(t(name))}">
          <input type="radio" name="color" value="${c}" aria-label="${esc(t(name))}"><span></span></label>`).join('')}</div></div>
      <label class="field">${esc(t('pageSize'))} <select name="pageSize">
        ${PAGE_SIZES.map((n) => `<option value="${n}">${n === 'all' ? esc(t('pageSizeAll')) : n}</option>`).join('')}</select></label>
      <label class="field">${esc(t('group'))} <select name="groupId">
        <option value="">${esc(t('noGroup'))}</option>
        ${groups().map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('')}</select></label>
      <label class="field" id="api-row">${esc(t('connection'))} <select name="api"></select></label>
      <label class="field">${esc(t('signIn'))} <select name="authType"></select></label>
      <label class="field" id="pw-row">${esc(t('password'))} <input name="password" type="password" placeholder="${existing ? esc(t('unchanged')) : ''}"></label>
      <p class="hint" id="auth-hint"></p>
      <!-- Shown when browser sign-in is chosen but no client ID is configured -->
      <div id="client-id-box" class="notice hidden">
        <p class="hint">${esc(t('needClientId'))}</p>
        <label class="field"><span id="client-id-label">Client ID</span> <input name="clientId" autocomplete="off" spellcheck="false"></label>
        <label class="field hidden" id="client-secret-row">Client Secret <input name="clientSecret" type="password" autocomplete="off"></label>
        <button type="button" id="a-guide" class="link">${esc(t('setupGuide'))}</button>
      </div>
      <details id="identity-box">
        <summary>${esc(t('signaturesAndAddresses'))}</summary>
        <label class="field">${esc(t('signature'))} <textarea name="signature" rows="3"></textarea></label>
        <fieldset><legend>${esc(t('moreAddresses'))}</legend>
          <p class="hint">${esc(t('aliasHint'))}</p>
          <div id="id-list" class="stack"></div>
          <button type="button" id="id-add" class="ab-more">${icon('add')}<span>${esc(t('addAddress'))}</span></button>
        </fieldset>
      </details>
      <details id="cleanup-box">
        <summary>${esc(t('cleanupAndStorage'))}</summary>
        <label class="field">${esc(t('emptyTrashAfter'))} <select name="cleanTrash">${CLEANUP_DAYS.map((d) => `<option value="${d}">${esc(d ? t('nDays', { n: d }) : t('never'))}</option>`).join('')}</select></label>
        <label class="field">${esc(t('emptyJunkAfter'))} <select name="cleanJunk">${CLEANUP_DAYS.map((d) => `<option value="${d}">${esc(d ? t('nDays', { n: d }) : t('never'))}</option>`).join('')}</select></label>
        ${existing ? `<div class="row"><span id="a-quota" class="hint"></span><span class="spacer"></span>
          <button type="button" id="a-cleanup">${icon('cleanup')}<span>${esc(t('cleanupNow'))}</span></button></div>` : ''}
      </details>
      <details id="advanced">
        <summary>${esc(t('serverSettings'))}</summary>
        <fieldset><legend>${esc(t('incoming'))} (<span id="proto"></span>)</legend>
          <div class="grid3"><input name="inHost" placeholder="${esc(t('host'))}"><input name="inPort" type="number" placeholder="${esc(t('port'))}">
          <select name="inSecure"><option value="1">SSL/TLS</option><option value="0">STARTTLS</option></select></div>
          <label class="field">${esc(t('username'))} <input name="username" placeholder="${esc(t('sameAsEmail'))}"></label>
          <label id="pop-del" class="hint"><input type="checkbox" name="deleteFromServer"> ${esc(t('deleteFromServer'))}</label>
        </fieldset>
        <fieldset><legend>${esc(t('outgoing'))} (SMTP)</legend>
          <div class="grid3"><input name="smtpHost" placeholder="${esc(t('host'))}"><input name="smtpPort" type="number" placeholder="${esc(t('port'))}">
          <select name="smtpSecure"><option value="1">SSL/TLS</option><option value="0">STARTTLS</option></select></div>
        </fieldset>
      </details>
    </div>
    <div class="modal-foot">
      ${existing ? `<button id="a-delete" class="danger">${icon('trash')}<span>${esc(t('removeAccount'))}</span></button>` : ''}
      ${existing ? `<button id="a-reauth" class="hidden">${icon('key')}<span>${esc(t('signInAgain'))}</span></button>` : ''}<span class="spacer"></span>
      <button id="a-cancel">${esc(t('cancel'))}</button><button id="a-save" class="primary">${esc(existing ? t('save') : t('add'))}</button>
    </div>`;

  const f = (n) => $(`[name="${n}"]`, dlg);
  /** OAuth client ID currently configured for an identity provider. */
  // Release builds contain built-in ids (state.info.builtIn), so users
  // normally never see the client-ID box.
  const clientIdOf = (prov) => state.info.builtIn?.[prov] ||
    (prov === 'google' ? state.settings.oauth.googleClientId : state.settings.oauth.microsoftClientId);
  const updateAuth = () => {
    const key = f('provider').value;
    const p = P[key];
    // The Graph / Gmail API work with browser sign-in only and need no servers.
    const viaApi = !!f('api').value;
    if (viaApi) f('authType').value = 'oauth2';
    f('authType').disabled = viaApi;
    $('#advanced', dlg).classList.toggle('hidden', viaApi);
    const oauthSel = f('authType').value === 'oauth2';
    $('#pw-row', dlg).classList.toggle('hidden', oauthSel);
    // Microsoft hints: Exchange Online accepts only browser sign-in; for
    // Outlook.com password sign-in is switched off and app passwords may
    // no longer work, so browser sign-in is recommended.
    let hint;
    if (key === 'exchange') hint = `${t('exchangeOAuthOnly')} ${t('oauthHint')}`;
    else if (key === 'outlook') hint = (oauthSel ? t('oauthHint') : t('outlookPwHint')) + ' ' + (viaApi ? t('graphHint') : t('outlookImapHint'));
    else if (oauthSel) hint = t('oauthHint');
    else hint = key === 'icloud' || key === 'gmail' ? t('appPwHint') : (p.custom ? t('customHint') : '');
    $('#auth-hint', dlg).textContent = hint;
    // Ask for the client ID right here instead of failing later.
    const needId = oauthSel && !clientIdOf(p.oauthProvider);
    $('#client-id-box', dlg).classList.toggle('hidden', !needId);
    $('#client-id-label', dlg).textContent = `${p.oauthProvider === 'google' ? 'Google' : 'Microsoft'} Client ID`;
    $('#client-secret-row', dlg).classList.toggle('hidden', p.oauthProvider !== 'google');
    $('#a-reauth', dlg)?.classList.toggle('hidden', !(existing && oauthSel && existing.authType === 'oauth2'));
  };
  const fill = (key, keepServers) => {
    const p = P[key];
    f('authType').innerHTML = p.auth.map((a) => `<option value="${a}">${esc(a === 'oauth2' ? t('oauth') : t('passwordAuth'))}</option>`).join('');
    // Connection type: IMAP/SMTP or the provider's own web API.
    const apiName = p.oauthProvider === 'microsoft' ? 'graph' : p.oauthProvider === 'google' ? 'gmail' : '';
    f('api').innerHTML = `<option value="">IMAP / SMTP</option>` +
      (apiName ? `<option value="${apiName}">${esc(apiName === 'graph' ? t('viaGraph') : t('viaGmailApi'))}</option>` : '');
    $('#api-row', dlg).classList.toggle('hidden', !apiName);
    $('#proto', dlg).textContent = p.protocol.toUpperCase();
    $('#pop-del', dlg).classList.toggle('hidden', p.protocol !== 'pop3');
    if (!keepServers) {
      f('inHost').value = p.incoming.host; f('inPort').value = p.incoming.port; f('inSecure').value = p.incoming.secure ? '1' : '0';
      f('smtpHost').value = p.smtp.host; f('smtpPort').value = p.smtp.port; f('smtpSecure').value = p.smtp.secure ? '1' : '0';
    }
    $('#advanced', dlg).open = !!p.custom;
    updateAuth();
  };
  f('provider').onchange = () => fill(f('provider').value);
  f('authType').onchange = updateAuth;
  f('api').onchange = updateAuth;
  $('#a-guide', dlg).onclick = () => api.openExternal(GUIDE_URL);
  f('email').onchange = async () => {
    if (existing) return;
    const guess = await api.guessProvider(f('email').value);
    if (guess && guess !== f('provider').value) { f('provider').value = guess; fill(guess); }
  };

  // Populate (new accounts join the group currently shown in the sidebar)
  if (!existing && activeGroup() !== 'all') f('groupId').value = activeGroup();
  f('provider').value = acc.provider;
  fill(acc.provider, !!existing);
  // Colour swatches: each shows its colour (set through the DOM, see above).
  dlg.querySelectorAll('.swatch input').forEach((r) => { if (r.value) r.nextElementSibling.style.background = r.value; });
  (dlg.querySelector(`.swatch input[value="${accountColor(acc)}"]`) || dlg.querySelector('.swatch input')).checked = true;
  f('pageSize').value = String(pageSizeOf(acc));
  if (existing) {
    f('label').value = acc.label || '';
    f('groupId').value = acc.groupId || '';
    f('name').value = acc.name || ''; f('email').value = acc.email || ''; f('username').value = acc.username || '';
    f('api').value = acc.api || '';
    f('authType').value = acc.authType;
    f('inHost').value = acc.incoming.host; f('inPort').value = acc.incoming.port; f('inSecure').value = acc.incoming.secure ? '1' : '0';
    f('smtpHost').value = acc.smtp.host; f('smtpPort').value = acc.smtp.port; f('smtpSecure').value = acc.smtp.secure ? '1' : '0';
    f('deleteFromServer').checked = !!acc.deleteFromServer;
    updateAuth();
  }

  /* --- Signature, further addresses (aliases), cleaning up --- */
  f('signature').value = acc.signature || '';
  const identities = structuredClone(acc.identities || []);
  const renderIdentities = () => {
    const box = $('#id-list', dlg);
    box.innerHTML = '';
    identities.forEach((x, i) => {
      const row = document.createElement('div');
      row.className = 'identity-row';
      row.innerHTML = `<div class="row"><input data-k="name" placeholder="${esc(t('senderName'))}">
          <input data-k="email" type="email" placeholder="alias@example.com">
          <button type="button" class="icon-btn danger" title="${esc(t('remove'))}">${icon('trash')}</button></div>
        <textarea data-k="signature" rows="2" placeholder="${esc(t('signature'))}"></textarea>`;
      row.querySelectorAll('[data-k]').forEach((el) => { el.value = x[el.dataset.k] || ''; el.oninput = () => { x[el.dataset.k] = el.value; }; });
      $('button', row).onclick = () => { identities.splice(i, 1); renderIdentities(); };
      box.append(row);
    });
  };
  $('#id-add', dlg).onclick = () => { identities.push({ id: uid(), name: f('name').value.trim(), email: '', signature: f('signature').value }); renderIdentities(); };
  renderIdentities();
  f('cleanTrash').value = String(acc.cleanup?.trash || 0);
  f('cleanJunk').value = String(acc.cleanup?.junk || 0);
  if (existing) {
    // Storage used on the server (IMAP servers with QUOTA).
    api.quota(acc.id).then((q) => {
      if (q?.limit) $('#a-quota', dlg).textContent = t('quotaInfo', { used: fmtSize(q.used), limit: fmtSize(q.limit), pct: Math.round((q.used / q.limit) * 100) });
    }).catch(() => {});
    $('#a-cleanup', dlg).onclick = async () => {
      await guard(() => api.saveAccount({ id: acc.id, cleanup: { trash: Number(f('cleanTrash').value), junk: Number(f('cleanJunk').value) } }));
      if (!Number(f('cleanTrash').value) && !Number(f('cleanJunk').value)) { toast(t('cleanupChooseDays'), true); return; }
      const n = await guard(() => api.cleanup(acc.id));
      if (n !== undefined) { toast(t('cleanedN', { n })); refreshAll(); }
    };
  }

  /** Store the client ID typed into the dialog in the settings. */
  const saveClientId = async (prov) => {
    const id = f('clientId').value.trim();
    if (!id) { toast(t('needClientId'), true); f('clientId').focus(); return false; }
    const oauthCfg = { ...state.settings.oauth };
    if (prov === 'google') { oauthCfg.googleClientId = id; oauthCfg.googleClientSecret = f('clientSecret').value.trim(); }
    else oauthCfg.microsoftClientId = id;
    state.settings = await guard(() => api.saveSettings({ oauth: oauthCfg })) || state.settings;
    return !!clientIdOf(prov);
  };

  // "Sign in again" runs the browser sign-in even though a token is stored.
  let forceSignIn = false;
  if (existing) $('#a-reauth', dlg).onclick = () => { forceSignIn = true; $('#a-save', dlg).click(); };

  $('#a-cancel', dlg).onclick = () => dlg.close();
  if (existing) {
    $('#a-delete', dlg).onclick = async () => {
      if (!confirm(t('confirmRemove', { name: accountLabel(acc) }))) return;
      await guard(() => api.deleteAccount(acc.id));
      const shown = state.current?.accountId === acc.id || state.current?.accountIds?.includes(acc.id);
      dlg.close();
      await loadSidebar();
      // Leave a mailbox of the removed account, and a unified inbox that now
      // has fewer than two accounts.
      if (shown || (state.current?.type === 'unified' && !hasUnified(state.current.groupId))) await openGroupStart(activeGroup());
    };
  }
  $('#a-save', dlg).onclick = async () => {
    const key = f('provider').value;
    const p = P[key];
    const record = {
      id: acc.id,
      provider: key,
      protocol: p.protocol,
      oauthProvider: p.oauthProvider,
      label: f('label').value.trim(),
      color: dlg.querySelector('.swatch input:checked')?.value || '',
      groupId: f('groupId').value || null,
      pageSize: f('pageSize').value === 'all' ? 'all' : Number(f('pageSize').value),
      name: f('name').value.trim(),
      email: f('email').value.trim(),
      username: f('username').value.trim(),
      authType: f('api').value ? 'oauth2' : f('authType').value,
      api: f('api').value,
      deleteFromServer: f('deleteFromServer').checked,
      signature: f('signature').value.trim(),
      identities: identities.filter((x) => /^[^@\s]+@[^@\s]+$/.test(String(x.email || '').trim())),
      cleanup: { trash: Number(f('cleanTrash').value), junk: Number(f('cleanJunk').value) },
      incoming: { host: f('inHost').value.trim(), port: Number(f('inPort').value), secure: f('inSecure').value === '1' },
      smtp: { host: f('smtpHost').value.trim(), port: Number(f('smtpPort').value), secure: f('smtpSecure').value === '1' }
    };
    if (!/^[^@\s]+@[^@\s]+$/.test(record.email)) { toast(t('invalidEmail'), true); return; }
    if (!record.api && (!record.incoming.host || !record.smtp.host)) { toast(t('needHosts'), true); $('#advanced', dlg).open = true; return; }

    if (record.authType === 'oauth2' && !clientIdOf(p.oauthProvider) && !(await saveClientId(p.oauthProvider))) return;

    const btn = $('#a-save', dlg);
    btn.disabled = true; btn.textContent = t('checking');
    const ok = await guard(async () => {
      if (record.authType === 'oauth2') {
        // Re-run the browser sign-in for new accounts, when switching the
        // method or when the user explicitly asked to sign in again.
        // Microsoft issues Graph and Outlook (IMAP) tokens separately, so a
        // change of the connection type needs a new sign-in as well.
        const apiChanged = record.oauthProvider === 'microsoft' && (existing?.api || '') !== record.api;
        if (!existing || existing.authType !== 'oauth2' || !existing.hasSecret || forceSignIn || apiChanged) {
          // Microsoft signs in in an own window, Google in the browser.
          if (record.oauthProvider !== 'microsoft') toast(t('completeSignIn'));
          const signed = await api.oauthSignIn(record.oauthProvider, record.email, record.api);
          record.secret = signed.secret;
          // XOAUTH2 must use the address of the account actually chosen in
          // the browser - it may differ from what was typed (aliases,
          // another account picked on the Microsoft page).
          if (signed.email && signed.email !== record.email.toLowerCase()) {
            record.username = signed.email;
            f('username').value = signed.email;
            toast(t('signedInAs', { email: signed.email }));
          }
        }
      } else if (f('password').value || !existing) {
        record.secret = f('password').value;
      }
      record.id = await api.saveAccount(record);
      if (record.secret !== undefined) acc.hasSecret = true;
      await api.testAccount(record.id);
      return true;
    });
    forceSignIn = false;
    btn.disabled = false; btn.textContent = existing ? t('save') : t('add');
    // A changed number of messages per load applies to the open list at
    // once (it was saved even when the connection test failed).
    const sizeChanged = () => existing && state.current?.type === 'folder' && state.current.accountId === record.id &&
      pageSizeOf(existing) !== record.pageSize;
    if (ok) {
      dlg.close();
      toast(t('accountReady'));
      await loadSidebar();
      // The account may have joined or left the group that is shown, so the
      // unified inbox may have appeared or disappeared.
      if (!state.current || state.current.type === 'unified' || !hasUnified(activeGroup())) await openGroupStart(activeGroup());
      else if (sizeChanged()) await loadMessages();
    }
    else if (record.id) {
      // Keep the account so the user can fix the settings, but tell them
      // (for existing accounts the error itself was shown already). The
      // sidebar is reloaded either way: the password may have been saved.
      if (!existing) { acc.id = record.id; toast(t('testFailed'), true); }
      await loadSidebar();
      if (sizeChanged()) await loadMessages();
    }
  };
  dlg.showModal();
}

/* ------------------------------------------------------------------ */
/* Account groups                                                      */
/* ------------------------------------------------------------------ */

/** Online setup guide for OAuth2 (README section in the repository). */
const GUIDE_URL = 'https://github.com/Chrisski333/MailSpace#oauth2-setup-gmail-outlookcom-microsoft-365';

/**
 * Manage account groups: create, rename, delete and assign accounts.
 * Every group automatically gets its own unified inbox in the sidebar.
 */
function openGroupsDialog() {
  // Work on copies; nothing is stored before "Save".
  let list = structuredClone(groups());
  const assign = Object.fromEntries(state.accounts.map((a) => [a.id, a.groupId || '']));
  const dlg = $('#modal');
  dlg.innerHTML = `
    <div class="modal-head">${esc(t('manageGroups'))}</div>
    <div class="modal-body">
      <fieldset><legend>${esc(t('groups'))}</legend>
        <div id="g-list" class="stack"></div>
        <div class="row"><input name="newGroup" placeholder="${esc(t('groupNamePh'))}">
          <button id="g-add">${icon('add')}<span>${esc(t('newGroup'))}</span></button></div>
      </fieldset>
      <fieldset><legend>${esc(t('accounts'))}</legend><div id="g-accounts" class="stack"></div></fieldset>
    </div>
    <div class="modal-foot"><span class="spacer"></span>
      <button id="g-cancel">${esc(t('cancel'))}</button><button id="g-save" class="primary">${esc(t('save'))}</button></div>`;

  const render = () => {
    // Group names (editable) with a delete button each
    $('#g-list', dlg).innerHTML = list.map((g, i) => `<div class="row">
        <input data-i="${i}" class="g-name" value="${esc(g.name)}">
        <button class="icon-btn danger g-del" data-i="${i}" title="${esc(t('remove'))}">${icon('trash')}</button></div>`).join('');
    dlg.querySelectorAll('.g-name').forEach((inp) => { inp.oninput = () => { list[+inp.dataset.i].name = inp.value; renderAccounts(); }; });
    dlg.querySelectorAll('.g-del').forEach((b) => {
      b.onclick = () => {
        const g = list[+b.dataset.i];
        if (!confirm(t('confirmDeleteGroup', { name: g.name }))) return;
        list.splice(+b.dataset.i, 1);
        for (const id of Object.keys(assign)) if (assign[id] === g.id) assign[id] = '';
        render();
      };
    });
    renderAccounts();
  };
  // One group selector per account
  const renderAccounts = () => {
    $('#g-accounts', dlg).innerHTML = state.accounts.map((a) => `<label class="field">
        <span title="${esc(a.email)}">${esc(accountLabel(a))} <span class="muted">${esc(a.email)}</span></span>
        <select data-acc="${esc(a.id)}"><option value="">${esc(t('noGroup'))}</option>
          ${list.map((g) => `<option value="${esc(g.id)}" ${assign[a.id] === g.id ? 'selected' : ''}>${esc(g.name || '…')}</option>`).join('')}
        </select></label>`).join('');
    dlg.querySelectorAll('[data-acc]').forEach((sel) => { sel.onchange = () => { assign[sel.dataset.acc] = sel.value; }; });
  };
  $('#g-add', dlg).onclick = () => {
    const name = $('[name="newGroup"]', dlg).value.trim();
    if (!name) { $('[name="newGroup"]', dlg).focus(); return; }
    list.push({ id: uid(), name });
    $('[name="newGroup"]', dlg).value = '';
    render();
  };
  $('[name="newGroup"]', dlg).onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#g-add', dlg).click(); } };
  $('#g-cancel', dlg).onclick = () => dlg.close();
  $('#g-save', dlg).onclick = async () => {
    list = list.map((g) => ({ ...g, name: g.name.trim() })).filter((g) => g.name);
    const valid = new Set(list.map((g) => g.id));
    const mapping = Object.fromEntries(Object.entries(assign).map(([id, g]) => [id, valid.has(g) ? g : null]));
    const ok = await guard(async () => {
      state.settings = await api.saveSettings({ groups: list });
      await api.setAccountGroups(mapping);
      return true;
    });
    if (!ok) return;
    dlg.close();
    await loadSidebar();
    // Group membership may have changed: show the start mailbox again.
    await switchGroup(activeGroup());
  };
  render();
  dlg.showModal();
}

/* ------------------------------------------------------------------ */
/* Folder management (context menu)                                    */
/* ------------------------------------------------------------------ */

/** Show a small context menu at the mouse position. items: [{label, icon, action, danger}] or '-' */
function contextMenu(e, items) {
  e.preventDefault();
  closeContextMenu();
  const menu = document.createElement('div');
  menu.id = 'ctx-menu';
  for (const it of items) {
    if (it === '-') { menu.append(Object.assign(document.createElement('hr'), {})); continue; }
    const b = document.createElement('button');
    b.className = it.danger ? 'danger' : '';
    b.disabled = !!it.disabled;
    // A tag shows its colour instead of an icon, and a check mark when set.
    b.innerHTML = `${it.swatch ? `<span class="tag-swatch" data-color="${esc(it.swatch)}"></span>` : icon(it.icon || 'folder')}<span>${esc(it.label)}</span>` +
      (it.checked ? icon('check', 'ctx-check') : '');
    if (it.swatch) applyTagColors(b);
    b.onclick = () => { closeContextMenu(); it.action(); };
    menu.append(b);
  }
  // A modal dialog lies in the browser's top layer, above everything in the
  // page: a menu opened from inside one (e.g. "Export" in the address book)
  // has to be placed in that dialog, or it would be hidden behind it.
  (e.target?.closest?.('dialog[open]') || document.body).append(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(e.clientX, window.innerWidth - r.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(e.clientY, window.innerHeight - r.height - 4))}px`;
  setTimeout(() => document.addEventListener('mousedown', outsideClose), 0);
}
function outsideClose(e) { if (!e.target.closest('#ctx-menu')) closeContextMenu(); }
function closeContextMenu() {
  $('#ctx-menu')?.remove();
  document.removeEventListener('mousedown', outsideClose);
}

/** Context menu of a folder in the sidebar. */
function folderMenu(e, acc, f) {
  const own = f.role === 'folder';
  contextMenu(e, [
    { label: t('openInNewWindow'), icon: 'window', action: () => guard(() => api.openMainWindow({ type: 'folder', accountId: acc.id, folder: f.path })) },
    '-',
    { label: t('newSubfolder'), icon: 'folderAdd', action: () => createFolderIn(acc.id, f.path) },
    ...(own ? [
      { label: t('renameFolder'), icon: 'edit', action: () => renameFolderOf(acc.id, f) },
      { label: t('deleteFolder'), icon: 'trash', danger: true, action: () => deleteFolderOf(acc.id, f) }
    ] : []),
    '-',
    { label: t('markAllRead'), icon: 'read', action: () => markFolderRead(acc.id, f) },
    { label: t('importMessages'), icon: 'import', action: () => importMessagesInto(acc.id, f.path) },
    { label: t('exportFolder'), icon: 'export', action: () => exportFolder(acc.id, f.path, folderName(f)) }
  ]);
}

/** Context menu of an account header. */
function accountMenu(e, acc) {
  contextMenu(e, [
    { label: t('newFolder'), icon: 'folderAdd', action: () => createFolderIn(acc.id, '') },
    { label: t('editAccount'), icon: 'edit', action: () => openAccountDialog(acc) }
  ]);
}

async function createFolderIn(accountId, parent) {
  const name = await askText(t('newFolder'), '', t('add'));
  if (!name) return;
  if (await guard(() => api.createFolder(accountId, parent, name).then(() => true))) {
    toast(t('folderCreated', { name }));
    await refreshCounts([{ accountId }]);
  }
}

async function renameFolderOf(accountId, f) {
  const name = await askText(t('renameFolder'), f.name, t('save'));
  if (!name || name === f.name) return;
  const newPath = await guard(() => api.renameFolder(accountId, f.path, name));
  if (newPath === undefined) return;
  const wasOpen = state.current?.type === 'folder' && state.current.accountId === accountId && state.current.folder === f.path;
  await refreshCounts([{ accountId }]);
  if (wasOpen) {
    const nf = state.folders[accountId]?.find((x) => x.path === newPath);
    if (nf) openFolder(accountId, nf);
  }
}

async function deleteFolderOf(accountId, f) {
  if (!confirm(t('confirmDeleteFolder', { name: f.name }))) return;
  if (!(await guard(() => api.deleteFolder(accountId, f.path).then(() => true)))) return;
  const wasOpen = state.current?.type === 'folder' && state.current.accountId === accountId && state.current.folder === f.path;
  await refreshCounts([{ accountId }]);
  if (wasOpen) openGroupStart(activeGroup());
}

/** Mark every message of a folder as read (page by page). */
async function markFolderRead(accountId, f) {
  await guard(async () => {
    for (let page = 0; ; page++) {
      const { messages } = await api.list(accountId, f.path, page, '');
      for (const m of messages.filter((x) => !x.seen)) await api.setFlags(accountId, f.path, m.uid, { seen: true });
      if (messages.length < 50) break;
    }
  });
  await refreshCounts([{ accountId }]);
  if (state.current?.accountId === accountId && state.current.folder === f.path) loadMessages(false, true);
}

/* ------------------------------------------------------------------ */
/* Import and export                                                   */
/* ------------------------------------------------------------------ */

/** Import .eml/.emlx/mbox files (or an Apple Mail export folder) into a folder. */
async function importMessagesInto(accountId, folder) {
  const asFolder = confirm(t('importWhat'));
  const n = await guard(() => api.importMessages(accountId, folder, asFolder));
  if (n == null) return;
  toast(t('importedN', { n }));
  await refreshCounts([{ accountId }]);
  if (state.current?.accountId === accountId && state.current.folder === folder) loadMessages(false, true);
}

async function exportFolder(accountId, folder, name) {
  const n = await guard(() => api.exportFolder(accountId, folder, name));
  if (n != null) toast(t('exportedN', { n }));
}

/** Import accounts from a Thunderbird profile (passwords cannot be imported). */
async function importThunderbird() {
  const profiles = await guard(api.thunderbirdProfiles) || [];
  const dlg = $('#modal');
  dlg.innerHTML = `
    <div class="modal-head">${esc(t('importThunderbird'))}</div>
    <div class="modal-body">
      <p class="hint">${esc(t('importTbHint'))}</p>
      ${profiles.length ? `<div class="stack">${profiles.map((p, i) => `<label class="check"><input type="radio" name="profile" value="${i}" ${i ? '' : 'checked'}>
        <span>${esc(p.name)} <span class="muted">${esc(p.path)}</span></span></label>`).join('')}</div>` : `<p>${esc(t('noTbProfile'))}</p>`}
      <p class="hint">${esc(t('appleMailHint'))}</p>
    </div>
    <div class="modal-foot"><button id="tb-other">${esc(t('chooseProfile'))}</button><span class="spacer"></span>
      <button id="tb-cancel">${esc(t('cancel'))}</button>
      <button id="tb-go" class="primary" ${profiles.length ? '' : 'disabled'}>${icon('import')}<span>${esc(t('import'))}</span></button></div>`;
  const run = async (path) => {
    const n = await guard(() => api.importThunderbird(path));
    if (n == null) return;
    dlg.close();
    toast(t('importedAccounts', { n }));
    await loadSidebar();
    if (!state.current) openGroupStart(activeGroup());
  };
  $('#tb-cancel', dlg).onclick = () => dlg.close();
  $('#tb-other', dlg).onclick = () => run(null);
  $('#tb-go', dlg).onclick = () => {
    const i = Number($('[name="profile"]:checked', dlg)?.value);
    if (profiles[i]) run(profiles[i].path);
  };
  dlg.showModal();
}

/* ------------------------------------------------------------------ */
/* Send later / snoozed messages                                       */
/* ------------------------------------------------------------------ */

async function loadScheduled() {
  state.scheduled = await api.scheduledList().catch(() => []);
  renderSidebar();
}

function openScheduledDialog() {
  const dlg = $('#modal');
  const render = () => {
    const jobs = [...state.scheduled].sort((a, b) => a.at - b.at);
    dlg.innerHTML = `
      <div class="modal-head">${esc(t('scheduled'))}</div>
      <div class="modal-body">
        ${jobs.length ? jobs.map((j) => `<div class="job">
          ${icon(j.type === 'send' ? 'sent' : 'clock')}
          <div class="job-text"><strong>${esc(j.subject || t('noSubject'))}</strong>
            <span class="muted">${esc(j.type === 'send' ? `${t('sendAt')} ${fmtLong(new Date(j.at).toISOString())} · ${j.to}` : `${t('returnsAt')} ${fmtLong(new Date(j.at).toISOString())}`)}
            · ${esc(accountLabel(accountById(j.accountId)))}</span>
            ${j.error ? `<span class="error-text">${esc(j.error)}</span>` : ''}</div>
          <button data-id="${esc(j.id)}">${esc(j.type === 'send' ? t('cancelSending') : t('returnNow'))}</button></div>`).join('')
        : `<p class="muted">${esc(t('nothingScheduled'))}</p>`}
      </div>
      <div class="modal-foot"><button id="sc-close" class="primary">${esc(t('close'))}</button></div>`;
    $('#sc-close', dlg).onclick = () => dlg.close();
    dlg.querySelectorAll('[data-id]').forEach((b) => {
      b.onclick = async () => {
        b.disabled = true;
        await guard(() => api.cancelScheduled(b.dataset.id));
        await loadScheduled();
        render();
      };
    });
  };
  render();
  dlg.showModal();
}

/* ------------------------------------------------------------------ */
/* Keyboard shortcuts                                                  */
/* ------------------------------------------------------------------ */

const mod = () => (state.info.platform === 'darwin' ? '⌘' : 'Ctrl+');

/** Shortcut overview (F1 or "?"). */
function openShortcuts() {
  const k = mod();
  const rows = [
    [`${k}N`, t('newMessage')], [`${k}Shift+N`, t('newWindow')], [`${k}R`, t('reply')], [`${k}Shift+R`, t('replyAll')], [`${k}L`, t('forward')],
    [`${k}Enter`, t('send')], ['F5', t('getMail')], [`${k}K`, t('search')],
    ['↑ ↓ / F B', t('kbNextPrev')], ['Shift+↑ ↓', t('kbExtend')], [`${k}A`, t('kbSelectAll')], ['N', t('kbNextUnread')],
    ['M', t('kbToggleRead')], ['S', t('toggleFlag')], ['A', t('archive')], ['J', t('kbJunk')], ['Shift+J', t('notSpam')],
    ['1 … 9', t('tags')], ['0', t('removeAllTags')], ['Z', t('snooze')], ['Del', t('delete')], ['Enter', t('openInWindow')], [`${k}P`, t('print')], ['T', t('conversationView')], ['Esc', t('kbClear')], [`F1 / ?`, t('shortcuts')]
  ];
  const dlg = $('#modal');
  dlg.innerHTML = `<div class="modal-head">${esc(t('shortcuts'))}</div>
    <div class="modal-body"><table class="keys">${rows.map(([key, what]) => `<tr><td><kbd>${esc(key)}</kbd></td><td>${esc(what)}</td></tr>`).join('')}</table></div>
    <div class="modal-foot"><button id="k-close" class="primary">${esc(t('close'))}</button></div>`;
  $('#k-close', dlg).onclick = () => dlg.close();
  dlg.showModal();
}

/** Thunderbird-like single-key shortcuts in the main window. */
function onKey(e) {
  const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName) || document.activeElement.isContentEditable;
  if ($('#modal').open || $('#picker').open) return;
  const cmd = e.ctrlKey || e.metaKey;
  if (cmd && e.key.toLowerCase() === 'k') { e.preventDefault(); $('#search').focus(); $('#search').select(); return; }
  if (e.key === 'Escape') {
    if (document.activeElement === $('#search')) { $('#search').blur(); return; }
    closeContextMenu();
    if (state.sel.size > 1) { state.sel.clear(); markSelection(); renderMessage(); }
    return;
  }
  if (typing) return;
  if (cmd && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    state.sel = new Set(state.rows.map((r) => r.key));
    markSelection();
    renderMessage();
    return;
  }
  if (cmd || e.altKey) return;
  const i = currentRowIndex();
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const actions = {
    ArrowDown: () => selectRowAt(Math.min(state.rows.length - 1, i + 1), e.shiftKey),
    ArrowUp: () => selectRowAt(Math.max(0, i - 1), e.shiftKey),
    f: () => selectRowAt(Math.min(state.rows.length - 1, i + 1)),
    b: () => selectRowAt(Math.max(0, i - 1)),
    n: () => {
      const next = state.rows.findIndex((r, j) => j > i && r.unread);
      if (next >= 0) selectRowAt(next); else toast(t('noMoreUnread'));
    },
    Home: () => selectRowAt(0),
    End: () => selectRowAt(state.rows.length - 1),
    Enter: () => state.selected && openMessageWindow(state.selected.summary),
    Delete: () => messageAction('delete'),
    Backspace: () => messageAction('delete'),
    m: () => messageAction('toggleRead'),
    s: () => messageAction('flag'),
    a: () => messageAction('archive'),
    j: () => messageAction(e.shiftKey ? 'notJunk' : 'junk'),
    z: () => messageAction('snooze'),
    t: () => messageAction('toggleThreads'),
    '?': () => openShortcuts(),
    F5: () => refreshAll()
  };
  if (actions[key]) { e.preventDefault(); actions[key](); return; }
  // 1–9 set or remove the n-th tag, 0 removes all tags (like Thunderbird).
  if (/^[0-9]$/.test(key) && !e.shiftKey && state.sel.size && tagKey(key)) e.preventDefault();
}

/* ------------------------------------------------------------------ */
/* Unread counter (Dock / taskbar)                                     */
/* ------------------------------------------------------------------ */

/** Small red circle with the number, for the Windows taskbar overlay. */
function overlayImage(count) {
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const g = c.getContext('2d');
  g.fillStyle = '#d32f2f';
  g.beginPath(); g.arc(16, 16, 15, 0, Math.PI * 2); g.fill();
  g.fillStyle = '#fff';
  g.font = `bold ${count > 99 ? 13 : 18}px system-ui, sans-serif`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(count > 99 ? '99+' : String(count), 16, 17);
  return c.toDataURL('image/png');
}

let lastBadge = -1;
function updateBadge() {
  const n = totalUnread();
  if (n === lastBadge) return;
  lastBadge = n;
  api.setBadge(n, state.info.platform === 'win32' && n ? overlayImage(n) : undefined).catch(() => {});
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

function openSettings() {
  const s = state.settings;
  const langs = window.I18N.LANGUAGES;
  const dlg = $('#modal');
  dlg.innerHTML = `
    <div class="modal-head">${esc(t('settings'))}</div>
    <div class="modal-body">
      <label class="field">${esc(t('language'))} <select name="language">
        <option value="auto">${esc(t('auto'))}</option>
        ${Object.entries(langs).map(([k, n]) => `<option value="${k}">${esc(n)}</option>`).join('')}</select></label>
      <label class="field">${esc(t('appearance'))} <select name="theme">
        <option value="system">${esc(t('system'))}</option><option value="light">${esc(t('light'))}</option>
        <option value="dark">${esc(t('dark'))}</option></select></label>
      <label class="field">${esc(t('checkEvery'))} <span><input name="checkInterval" type="number" min="1" style="width:80px"> ${esc(t('minutes'))}</span></label>
      <label class="check"><input type="checkbox" name="push"> ${esc(t('pushSetting'))}</label>
      <label class="check"><input type="checkbox" name="conversationView"> ${esc(t('conversationView'))}</label>
      <label class="check"><input type="checkbox" name="smartMailboxes"> ${esc(t('showSmartMailboxes'))}</label>
      <label class="field">${esc(t('composeFormat'))} <select name="composeFormat">
        <option value="html">${esc(t('formatHtml'))}</option><option value="text">${esc(t('formatText'))}</option></select></label>
      <label class="field">${esc(t('receiptPolicy'))} <select name="mdnPolicy">
        <option value="ask">${esc(t('receiptAsk'))}</option><option value="never">${esc(t('receiptNever'))}</option>
        <option value="always">${esc(t('receiptAlways'))}</option></select></label>
      <fieldset><legend>${esc(t('addressBook'))}</legend>
        <label class="check"><input type="checkbox" name="collectRecipients"> ${esc(t('collectRecipients'))}</label>
        <label class="field">${esc(t('syncContactsVia'))} <select name="contactsSync"><option value="">${esc(t('syncOff'))}</option>
          ${state.accounts.filter((a) => a.protocol !== 'pop3').map((a) => `<option value="${esc(a.id)}">${esc(accountLabel(a))} – ${esc(a.email)}</option>`).join('')}</select></label>
        <p class="hint">${esc(t('syncContactsHint'))}</p>
      </fieldset>
      <label class="check"><input type="checkbox" name="loadRemoteImages"> ${esc(t('remoteAuto'))}</label>
      <label class="check"><input type="checkbox" name="trackingProtection"> ${esc(t('trackingProtection'))}</label>
      <label class="check"><input type="checkbox" name="offlineCache"> ${esc(t('offlineCache'))}</label>
      <label class="check indent"><input type="checkbox" name="offlineDownload"> ${esc(t('offlineDownload'))}</label>
      <div class="row"><span id="s-cache-info" class="hint"></span><span class="spacer"></span>
        <button id="s-cache-clear">${icon('trash')}<span>${esc(t('clearCache'))}</span></button></div>
      <label class="check"><input type="checkbox" name="showTray"> ${esc(t('showTray'))}</label>
      <label class="check"><input type="checkbox" name="closeToTray"> ${esc(t('closeToTray'))}</label>
      <div class="row"><span id="s-default-state" class="hint"></span><span class="spacer"></span>
        <button id="s-default">${icon('inbox')}<span>${esc(t('makeDefault'))}</span></button></div>
      <div class="row"><span class="hint">${esc(t('importExport'))}</span><span class="spacer"></span>
        <button id="s-import-tb">${icon('import')}<span>${esc(t('importThunderbird'))}</span></button></div>
      <div class="row"><span class="hint">${esc(t('backupHint'))}</span><span class="spacer"></span>
        <button id="s-backup">${icon('backup')}<span>${esc(t('backupShort'))}</span></button>
        <button id="s-restore">${icon('import')}<span>${esc(t('restoreShort'))}</span></button></div>
      <div class="row"><label class="check"><input type="checkbox" name="autoUpdate"> ${esc(t('autoUpdate'))}</label>
        <span class="spacer"></span><button id="s-update">${icon('update')}<span>${esc(t('checkUpdates'))}</span></button></div>
      <fieldset><legend>${esc(t('oauthApps'))}</legend>
        <p class="hint">${esc(state.info.builtIn?.microsoft || state.info.builtIn?.google ? t('oauthBuiltIn') : t('oauthHelp'))}</p>
        <label class="field">Google Client ID <input name="googleClientId"></label>
        <label class="field">Google Client Secret <input name="googleClientSecret" type="password"></label>
        <label class="field">Microsoft Client ID <input name="microsoftClientId"></label>
      </fieldset>
      ${state.info.encryption ? '' : `<p class="banner">${esc(t('noKeyring'))}</p>`}
      <p class="hint">MailSpace ${esc(state.info.version)}</p>
    </div>
    <div class="modal-foot"><button id="s-cancel">${esc(t('cancel'))}</button><button id="s-save" class="primary">${esc(t('save'))}</button></div>`;
  const f = (n) => $(`[name="${n}"]`, dlg);
  f('language').value = s.language || 'auto';
  f('theme').value = s.theme;
  f('checkInterval').value = s.checkInterval;
  f('loadRemoteImages').checked = s.loadRemoteImages;
  f('trackingProtection').checked = s.trackingProtection !== false;
  f('offlineCache').checked = s.offlineCache !== false;
  f('offlineDownload').checked = s.offlineDownload !== false;
  f('offlineDownload').disabled = !f('offlineCache').checked;
  f('offlineCache').onchange = () => { f('offlineDownload').disabled = !f('offlineCache').checked; };
  const showCache = async () => {
    const st = await api.cacheStats().catch(() => null);
    $('#s-cache-info', dlg).textContent = st ? t('cacheInfo', { n: st.messages, offline: st.offline, size: fmtSize(st.bytes) }) : '';
  };
  showCache();
  $('#s-cache-clear', dlg).onclick = async () => {
    if (await guard(() => api.clearCache().then(() => true))) { toast(t('cacheCleared')); showCache(); }
  };
  $('#s-backup', dlg).onclick = () => backupSettings();
  $('#s-restore', dlg).onclick = () => { dlg.close(); restoreSettings(); };
  f('push').checked = s.push !== false;
  f('conversationView').checked = s.conversationView !== false;
  f('smartMailboxes').checked = s.smartMailboxes !== false;
  f('mdnPolicy').value = s.mdnPolicy || 'ask';
  f('composeFormat').value = s.composeFormat === 'text' ? 'text' : 'html';
  f('collectRecipients').checked = s.collectRecipients !== false;
  f('contactsSync').value = s.contactsSync?.accountId || '';
  f('showTray').checked = s.showTray !== false;
  f('closeToTray').checked = !!s.closeToTray;
  const showDefault = () => { $('#s-default-state', dlg).textContent = state.info.defaultMail ? t('isDefault') : t('notDefault'); };
  showDefault();
  $('#s-default', dlg).onclick = async () => {
    const ok = await guard(api.setDefaultMail);
    if (ok !== undefined) state.info.defaultMail = ok;
    showDefault();
    toast(ok ? t('isDefault') : t('defaultInSystem'));
  };
  $('#s-import-tb', dlg).onclick = () => { dlg.close(); importThunderbird(); };
  f('autoUpdate').checked = s.autoUpdate !== false;
  $('#s-update', dlg).onclick = () => { dlg.close(); checkUpdatesNow(); };
  f('googleClientId').value = s.oauth.googleClientId;
  f('googleClientSecret').value = s.oauth.googleClientSecret;
  f('microsoftClientId').value = s.oauth.microsoftClientId;
  $('#s-cancel', dlg).onclick = () => dlg.close();
  $('#s-save', dlg).onclick = async () => {
    state.settings = await guard(() => api.saveSettings({
      language: f('language').value,
      theme: f('theme').value,
      checkInterval: Math.max(1, Number(f('checkInterval').value) || 5),
      loadRemoteImages: f('loadRemoteImages').checked,
      trackingProtection: f('trackingProtection').checked,
      offlineCache: f('offlineCache').checked,
      offlineDownload: f('offlineDownload').checked,
      push: f('push').checked,
      conversationView: f('conversationView').checked,
      smartMailboxes: f('smartMailboxes').checked,
      mdnPolicy: f('mdnPolicy').value,
      composeFormat: f('composeFormat').value,
      collectRecipients: f('collectRecipients').checked,
      contactsSync: { accountId: f('contactsSync').value },
      showTray: f('showTray').checked,
      closeToTray: f('closeToTray').checked && f('showTray').checked,
      autoUpdate: f('autoUpdate').checked,
      oauth: {
        googleClientId: f('googleClientId').value.trim(),
        googleClientSecret: f('googleClientSecret').value.trim(),
        microsoftClientId: f('microsoftClientId').value.trim()
      }
    })) || state.settings;
    applyLanguage();
    if (state.current?.type === 'folder') {
      const fo = state.folders[state.current.accountId]?.find((x) => x.path === state.current.folder);
      if (fo) state.current.name = folderName(fo);
    }
    if (state.current?.type === 'unified') state.current.name = state.current.groupId === 'all' ? t('allInboxes') : groupById(state.current.groupId)?.name;
    renderGroupSwitch();
    renderSidebar();
    renderList();
    renderMessage();
    renderUpdate();
    $('#folder-title').textContent = state.current?.name || t('welcome');
    scheduleChecks();
    dlg.close();
  };
  dlg.showModal();
}

/* ------------------------------------------------------------------ */
/* Periodic mail check                                                 */
/* ------------------------------------------------------------------ */

/** Refresh folder counts and the current list; notify about new mail. */
let refreshing = null;
async function refreshAll() {
  // Several triggers (timer, push, button) may coincide: run once at a time.
  if (refreshing) return refreshing;
  refreshing = doRefresh().finally(() => { refreshing = null; });
  return refreshing;
}
async function doRefresh() {
  const before = totalUnread();
  await loadSidebar();
  if (state.current) {
    // Accounts may have been added to or removed from the shown group.
    if (state.current.type === 'unified') {
      if (!hasUnified(state.current.groupId)) { await openGroupStart(state.current.groupId); return; }
      state.current.accountIds = accountsOf(state.current.groupId).map((a) => a.id);
    }
    if (state.current.type === 'smart' || state.current.type === 'saved') state.current.accountIds = accountsOf(activeGroup()).map((a) => a.id);
    await loadMessages(false, true);
  }
  const after = totalUnread();
  if (after > before) api.notify('MailSpace', t('newMail', { n: after - before }));
  updateBadge();
}

const totalUnread = () => Object.values(state.folders).flat().filter((f) => f.role === 'inbox').reduce((n, f) => n + (f.unseen || 0), 0);

/** Push (IMAP IDLE) reported new mail: refresh shortly afterwards. */
let pushTimer;
function onMailChanged() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(refreshAll, 1500);
}

let checkTimer;
function scheduleChecks() {
  clearInterval(checkTimer);
  checkTimer = setInterval(refreshAll, state.settings.checkInterval * 60 * 1000);
}

/* ------------------------------------------------------------------ */
/* Updates                                                             */
/* ------------------------------------------------------------------ */

/** Ask the main process to look for a new version (shows the result). */
function checkUpdatesNow() {
  guard(() => api.checkUpdates());
}

/**
 * Show the current update status in the box above the sidebar footer:
 * available → download/install (or open the download page on macOS),
 * downloading → progress, ready → restart. "Current" and errors from a
 * manual check are shown as a toast.
 */
function renderUpdate() {
  const box = $('#update-box');
  const u = state.update;
  if (!u || u.state === 'current' || u.state === 'error' || u.dismissed) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  if (u.state === 'available') {
    box.innerHTML = `<div class="update-title">${icon('update')}<span>${esc(t('updateAvailable', { version: u.version }))}</span></div>
      <div class="row"><button id="u-go" class="primary">${esc(u.canInstall ? t('updateInstall') : t('updateDownloadPage'))}</button>
      <button id="u-later">${esc(t('later'))}</button></div>`;
    $('#u-go', box).onclick = () => guard(api.downloadUpdate);
  } else if (u.state === 'downloading') {
    box.innerHTML = `<div class="update-title">${icon('download')}<span>${esc(t('updateDownloading', { percent: u.percent || 0 }))}</span></div>
      <progress max="100" value="${Number(u.percent) || 0}"></progress>`;
  } else if (u.state === 'ready') {
    box.innerHTML = `<div class="update-title">${icon('update')}<span>${esc(t('updateReady', { version: u.version }))}</span></div>
      <div class="row"><button id="u-restart" class="primary">${esc(t('restartNow'))}</button>
      <button id="u-later">${esc(t('later'))}</button></div>`;
    $('#u-restart', box).onclick = () => guard(api.installUpdate);
  }
  const later = $('#u-later', box);
  if (later) later.onclick = () => { state.update.dismissed = true; renderUpdate(); };
}

/** Handle status events sent by the main process (see updater.js). */
function onUpdateEvent(ev) {
  if (ev.state === 'current') toast(t('upToDate', { version: ev.version }));
  if (ev.state === 'error') toast(t('updateFailed', { error: ev.error }), true);
  // Keep the version of an available update while it downloads.
  state.update = { ...(state.update || {}), ...ev, dismissed: false };
  renderUpdate();
}

/* ------------------------------------------------------------------ */
/* Start-up                                                            */
/* ------------------------------------------------------------------ */

async function init() {
  state.info = await api.info();
  state.settings = await api.getSettings();
  document.body.classList.add(state.info.platform);
  applyIcons();
  applyLanguage();
  // Standard tags get their names in the language in use (see tags.js).
  await nameDefaultTags();

  $('#btn-compose').onclick = () => openCompose();
  $('#btn-refresh').onclick = () => refreshAll();
  $('#btn-contacts').onclick = () => openAddressBook();
  $('#btn-save-search').onclick = () => saveSearch();
  api.onContactsChanged(() => addressBookRefresh());
  $('#btn-add-account').onclick = () => openAccountDialog();
  $('#btn-settings').onclick = () => openSettings();
  $('#btn-groups').onclick = () => openGroupsDialog();
  $('#group-select').onchange = (e) => switchGroup(e.target.value);
  api.onUpdate(onUpdateEvent);
  $('#btn-load-remote').onclick = () => { state.remoteAllowed = true; renderMessage(); };
  document.querySelectorAll('.toolbar [data-act]').forEach((b) => { b.onclick = () => messageAction(b.dataset.act); });
  $('#btn-edit-draft').onclick = () => messageAction('editDraft');
  $('#btn-more-actions').onclick = (e) => moreMenu(e);
  $('#multi-move').onchange = (e) => { if (e.target.value) moveMessages(selectedMessages(), e.target.value); };
  document.querySelectorAll('#reader-multi [data-act]').forEach((b) => { b.onclick = () => messageAction(b.dataset.act); });
  // The tag buttons open the tag menu below themselves.
  document.querySelectorAll('[data-act="tag"]').forEach((b) => { b.onclick = () => tagMenuBelow(b); });
  let searchTimer;
  $('#search').oninput = (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.query = e.target.value.trim();
      $('#btn-save-search').classList.toggle('hidden', !state.query || state.current?.type === 'saved');
      loadMessages();
    }, 400);
  };
  // Search scope: the current folder (server + local index) or all folders
  // of the shown accounts (local full-text index).
  $('#search-scope').onclick = () => {
    state.searchAll = !state.searchAll;
    $('#search-scope').classList.toggle('active', state.searchAll);
    $('#search-scope').title = t(state.searchAll ? 'searchAllFolders' : 'searchThisFolder');
    if (state.query) loadMessages();
    $('#search').focus();
  };
  $('#search-scope').title = t('searchThisFolder');
  api.onMenu(messageAction);

  document.addEventListener('keydown', onKey);
  // Dropping files anywhere outside the composer must not open them.
  document.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
  document.addEventListener('drop', (e) => { if ([...e.dataTransfer.types].includes('Files')) e.preventDefault(); });

  // Background events from the main process
  api.onMailChanged(onMailChanged);
  // An account lost or regained its connection: mark it, use the cache.
  api.onOffline(({ accountId, offline }) => {
    const was = state.offline.size;
    if (offline) state.offline.add(accountId); else state.offline.delete(accountId);
    renderSidebar();
    renderOfflineNote();
    if (!offline && was && !state.offline.size) refreshAll();
  });
  api.onScheduled((ev) => {
    if (ev.type === 'sent') toast(t('scheduledSent', { subject: ev.subject || t('noSubject') }));
    if (ev.type === 'returned') api.notify('MailSpace', t('snoozeReturned', { subject: ev.subject || t('noSubject') }));
    if (ev.type === 'error') toast(`${ev.subject}: ${ev.error}`, true);
    loadScheduled();
  });
  api.onMailto((fields) => openCompose({ ...fields, text: fields.body }));
  // Another main window changed settings, accounts or folders.
  api.onStateChanged(onStateChanged);
  api.onComposeFor(composeFor);
  api.onProgress(({ done, total }) => toast(t('progress', { done, total })));

  // Fast start: show the cached folders and messages at once, then ask the
  // servers (loadMessages() itself shows the cache first, then the server).
  if (await primeFromCache()) {
    renderGroupSwitch();
    renderSidebar();
    await openStart();
    await loadSidebar();
    if (!state.current && state.accounts.length) await openStart();
  } else {
    await loadSidebar();
    // Start with the unified inbox of the last selected group (or the view
    // this window was opened for).
    if (state.accounts.length) await openStart();
    else if (!startView) openAccountDialog();
  }
  scheduleChecks();
  updateBadge();
  loadScheduled();
  // MailSpace was started through a mailto: link.
  const mailto = await api.pendingMailto().catch(() => null);
  if (mailto && state.accounts.length) openCompose({ ...mailto, text: mailto.body });
}

init();
