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
  remoteAllowed: false,
  update: null         // latest update status event from the main process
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

/** Show a short notification at the bottom of the window. */
let toastTimer;
function toast(msg, isError = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = isError ? 'error' : '';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), isError ? 6000 : 3000);
}

/**
 * Error codes from the main process that have a translated, more helpful
 * explanation (see explain() in src/main/mail.js).
 */
const ERROR_TEXTS = { NOT_CONNECTED: 'errNotConnected', OUTLOOK_PASSWORD: 'errOutlookPassword' };

/** Text to show for an error: the translated explanation if there is one. */
const errorText = (err) => (ERROR_TEXTS[err?.code] ? t(ERROR_TEXTS[err.code]) : err?.message || String(err));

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
const TRANSLATED_ROLES = { inbox: 'inbox', sent: 'sent', drafts: 'drafts', trash: 'trash', junk: 'junk', archive: 'archive', flagged: 'flagged', all: 'allMail' };
const folderName = (f) => (TRANSLATED_ROLES[f.role] ? t(TRANSLATED_ROLES[f.role]) : f.name);

/** Translated label of an account type preset. */
function providerLabel(key, p) {
  return { imap: t('imapOther'), pop3: t('popOther'), exchangeServer: t('exchangeServer') }[key] || p.label;
}

/* ------------------------------------------------------------------ */
/* Sidebar: group switcher, unified inbox, accounts and folders        */
/* ------------------------------------------------------------------ */

const ROLE_ICONS = { inbox: 'inbox', sent: 'sent', drafts: 'drafts', trash: 'trash', junk: 'junk', archive: 'archive', flagged: 'flag', all: 'all', folder: 'folder' };
const ROLE_ORDER = ['inbox', 'drafts', 'sent', 'flagged', 'archive', 'junk', 'trash', 'all', 'folder'];

/** Load folders for all accounts and redraw the sidebar. */
async function loadSidebar() {
  state.accounts = await api.listAccounts();
  await Promise.all(state.accounts.map(async (a) => {
    state.folders[a.id] = await api.folders(a.id).catch((e) => { toast(`${accountLabel(a)}: ${errorText(e)}`, true); return []; });
  }));
  renderGroupSwitch();
  renderSidebar();
}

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

/** Create a clickable sidebar entry. */
function sidebarItem({ iconName, text, badge, active, nested, onClick }) {
  const el = document.createElement('div');
  el.className = 'folder' + (nested ? ' nested' : '') + (active ? ' active' : '');
  el.innerHTML = `<span class="folder-label">${icon(iconName)}<span>${esc(text)}</span></span>` +
    (badge ? `<span class="badge">${badge}</span>` : '');
  el.onclick = onClick;
  return el;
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
  // when it combines at least two accounts.
  if (hasUnified(groupId)) {
    nav.append(sectionHead(t('mailboxes')));
    nav.append(sidebarItem({
      iconName: 'unified',
      text: groupId === 'all' ? t('allInboxes') : t('unifiedInbox'),
      badge: members.reduce((n, a) => n + (inboxOf(a.id)?.unseen || 0), 0),
      active: state.current?.type === 'unified' && state.current.groupId === groupId,
      onClick: () => openUnified(groupId)
    }));
  }

  // The member accounts with their folders. Each account is a block that can
  // be moved by dragging its header (see enableAccountDrag()).
  for (const acc of members) {
    const block = document.createElement('div');
    block.className = 'account-block';
    block.dataset.id = acc.id;
    const head = sectionHead(accountLabel(acc), 'edit', t('editAccount'), () => openAccountDialog(acc));
    head.classList.add('drag-handle');
    head.draggable = true;
    head.title = t('dragToReorder');
    block.append(head);
    nav.append(block);
    const folders = [...(state.folders[acc.id] || [])]
      .sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || a.path.localeCompare(b.path));
    for (const f of folders) {
      block.append(sidebarItem({
        iconName: ROLE_ICONS[f.role] || 'folder',
        text: folderName(f),
        badge: f.unseen,
        nested: f.delimiter && f.path.includes(f.delimiter) && f.role === 'folder',
        active: state.current?.type === 'folder' && state.current.accountId === acc.id && state.current.folder === f.path,
        onClick: () => openFolder(acc.id, f)
      }));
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

/** Open the unified inbox of a group ('all' = inboxes of all accounts). */
async function openUnified(groupId) {
  const name = groupId === 'all' ? t('allInboxes') : groupById(groupId).name;
  state.current = { type: 'unified', groupId, name, accountIds: accountsOf(groupId).map((a) => a.id), role: 'inbox' };
  await openCurrent();
}

async function openCurrent() {
  state.page = 0;
  state.query = $('#search').value = '';
  state.selected = null;
  renderSidebar();
  renderMessage();
  await loadMessages();
}

/**
 * Fetch one page of the current mailbox. For a unified inbox the same page
 * is requested from the inbox of every member account and merged by date.
 */
async function fetchPage(page) {
  const cur = state.current;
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

/** (Re-)load the current mailbox; `append` loads the next page. */
async function loadMessages(append = false) {
  if (!state.current) return;
  $('#folder-title').textContent = state.current.name;
  if (!append) { state.page = 0; $('#message-list').innerHTML = `<li class="muted">${esc(t('loading'))}</li>`; }
  const res = await guard(() => fetchPage(state.page));
  if (!res) { $('#message-list').innerHTML = ''; return; }
  state.messages = append ? state.messages.concat(res.messages) : res.messages;
  state.total = res.total;
  renderList();
  // POP3 accounts download new mail while listing; refresh their (local,
  // therefore cheap) folder counts so the sidebar badges are up to date.
  if (!append) {
    const ids = state.current.type === 'unified' ? state.current.accountIds : [state.current.accountId];
    const pop = ids.filter((id) => accountById(id)?.protocol === 'pop3');
    if (pop.length) {
      await Promise.all(pop.map(async (id) => { state.folders[id] = await api.folders(id).catch(() => state.folders[id]); }));
      renderSidebar();
    }
  }
}

/** Identity of a message across accounts. */
const sameMsg = (a, b) => a && b && a.uid === b.uid && a.accountId === b.accountId && a.folder === b.folder;

function renderList() {
  const ul = $('#message-list');
  ul.innerHTML = '';
  const showRecipient = ['sent', 'drafts'].includes(state.current?.role);
  const showAccount = state.current?.type === 'unified';
  for (const m of state.messages) {
    const li = document.createElement('li');
    li.className = (m.seen ? '' : 'unread') + (m.flagged ? ' flagged' : '');
    if (sameMsg(state.selected?.summary, m)) li.classList.add('selected');
    const who = showRecipient ? fmtAddrs(m.to) : (m.from.name || m.from.address);
    li.innerHTML = `<div class="row1"><span class="sender">${esc(who)}</span><span class="date">${esc(fmtDate(m.date))}</span></div>
      <div class="row2"><span class="subject">${esc(m.subject || t('noSubject'))}</span>${m.flagged ? icon('flag', 'flag-mark') : ''}</div>
      ${showAccount ? `<div class="account-tag">${esc(accountLabel(accountById(m.accountId)))}</div>` : ''}`;
    li.onclick = () => openMessage(m);
    ul.append(li);
  }
  $('#folder-count').textContent = state.total ? ` ${state.total}` : '';
  $('#list-more').classList.toggle('hidden', state.messages.length >= state.total);
}

/* ------------------------------------------------------------------ */
/* Reading pane                                                        */
/* ------------------------------------------------------------------ */

async function openMessage(summary) {
  const msg = await guard(() => api.get(summary.accountId, summary.folder, summary.uid));
  if (!msg) return;
  if (!summary.seen) { summary.seen = true; changeUnread(summary.accountId, summary.folder, -1); }
  state.selected = { ...msg, summary };
  state.remoteAllowed = state.settings.loadRemoteImages;
  renderList();
  renderMessage();
}

/** Adjust an unread badge locally without reloading all folders. */
function changeUnread(accountId, folderPath, delta) {
  const f = state.folders[accountId]?.find((x) => x.path === folderPath);
  if (f) { f.unseen = Math.max(0, (f.unseen || 0) + delta); renderSidebar(); }
}

function renderMessage() {
  const m = state.selected;
  $('#reader-empty').classList.toggle('hidden', !!m);
  $('#reader-content').classList.toggle('hidden', !m);
  if (!m) return;
  const { accountId, folder } = m.summary;
  $('#msg-subject').textContent = m.subject || t('noSubject');
  $('#msg-from').textContent = fmtAddrs(m.from);
  $('#msg-to').textContent = `${t('to')}: ${fmtAddrs(m.to)}` + (m.cc.length ? `   ${t('cc')}: ${fmtAddrs(m.cc)}` : '');
  $('#msg-date').textContent = fmtLong(m.date);

  // Move-to-folder selector (folders of the message's own account)
  const sel = $('#move-target');
  sel.innerHTML = `<option value="">${esc(t('moveTo'))}</option>`;
  for (const f of state.folders[accountId] || []) {
    if (f.path === folder) continue;
    const o = document.createElement('option');
    o.value = f.path; o.textContent = folderName(f);
    sel.append(o);
  }

  // Body: sanitised HTML or plain text, inside the sandboxed iframe.
  let html;
  let hasRemote = false;
  if (m.html) {
    html = DOMPurify.sanitize(m.html, { WHOLE_DOCUMENT: true, FORBID_TAGS: ['form', 'input', 'button'] });
    hasRemote = /(src|background)\s*=\s*["']?\s*https?:|url\(\s*["']?https?:/i.test(html);
  } else {
    html = `<pre style="white-space:pre-wrap;font-family:inherit">${esc(m.text)}</pre>`;
  }
  const imgSrc = state.remoteAllowed ? 'data: https: http:' : 'data:';
  const csp = `default-src 'none'; img-src ${imgSrc}; style-src 'unsafe-inline' ${state.remoteAllowed ? 'https:' : ''}; font-src data:`;
  $('#msg-body').srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank">
    <style>body{font-family:system-ui,sans-serif;font-size:14px;color:#111;margin:16px;word-wrap:break-word}img{max-width:100%;height:auto}a{color:#0066cc}</style>
    </head><body>${html}</body></html>`;
  $('#remote-banner').classList.toggle('hidden', !hasRemote || state.remoteAllowed);

  // Attachments
  const box = $('#msg-attachments');
  box.innerHTML = '';
  for (const a of m.attachments) {
    const b = document.createElement('button');
    b.innerHTML = `${icon('attach')}<span>${esc(a.filename)} (${esc(fmtSize(a.size))})</span>`;
    b.onclick = () => guard(async () => {
      if (await api.saveAttachment(accountId, folder, m.uid, a.index)) toast(t('attachmentSaved'));
    });
    box.append(b);
  }
}

/** Handle toolbar / menu actions. */
async function messageAction(act) {
  if (act === 'compose') return openCompose();
  if (act === 'refresh') return refreshAll();
  if (act === 'settings') return openSettings();
  if (act === 'addAccount') return openAccountDialog();
  if (act === 'groups') return openGroupsDialog();
  const m = state.selected;
  if (!m) return undefined;
  const s = m.summary;
  const { accountId, folder } = s;
  switch (act) {
    case 'reply': return openCompose(replyDraft(m, false));
    case 'replyAll': return openCompose(replyDraft(m, true));
    case 'forward': return openCompose(forwardDraft(m));
    case 'flag':
      s.flagged = !s.flagged;
      await guard(() => api.setFlags(accountId, folder, m.uid, { flagged: s.flagged }));
      return renderList();
    case 'unread':
      s.seen = false;
      await guard(() => api.setFlags(accountId, folder, m.uid, { seen: false }));
      changeUnread(accountId, folder, 1);
      return renderList();
    case 'delete':
      await guard(async () => {
        await api.remove(accountId, folder, m.uid);
        removeFromList(s);
      });
      return undefined;
    default: return undefined;
  }
}

/** Remove a message from the list and select the next one. */
function removeFromList(summary) {
  const i = state.messages.findIndex((x) => sameMsg(x, summary));
  if (i >= 0) state.messages.splice(i, 1);
  state.total--;
  state.selected = null;
  renderList();
  renderMessage();
  const next = state.messages[i] || state.messages[i - 1];
  if (next) openMessage(next);
}

/* ------------------------------------------------------------------ */
/* Composing                                                           */
/* ------------------------------------------------------------------ */

/** Build the quoted text used for replies and forwards. */
function quoteText(m) {
  const body = m.text || new DOMParser().parseFromString(DOMPurify.sanitize(m.html), 'text/html').body.textContent || '';
  return body.split('\n').map((l) => '> ' + l).join('\n');
}

function replyDraft(m, all) {
  const accountId = m.summary.accountId;
  const own = accountById(accountId)?.email?.toLowerCase();
  const to = (m.replyTo.length ? m.replyTo : m.from).map(fmtAddr);
  const cc = all ? [...m.to, ...m.cc].filter((a) => a.address?.toLowerCase() !== own).map(fmtAddr) : [];
  return {
    accountId,
    to: to.join(', '),
    cc: cc.join(', '),
    subject: /^(re|aw|sv|vs|r|antw|ynt):/i.test(m.subject) ? m.subject : `Re: ${m.subject}`,
    text: `\n\n${t('wrote', { date: fmtLong(m.date), from: fmtAddrs(m.from) })}\n${quoteText(m)}`,
    inReplyTo: m.messageId,
    references: [...m.references, m.messageId].filter(Boolean)
  };
}

function forwardDraft(m) {
  return {
    accountId: m.summary.accountId,
    subject: /^fwd?:/i.test(m.subject) ? m.subject : `Fwd: ${m.subject}`,
    text: `\n\n-------- ${t('fwdHeader')} --------\n${t('subject')}: ${m.subject}\n${t('date')}: ${fmtLong(m.date)}\n` +
      `${t('from')}: ${fmtAddrs(m.from)}\n${t('to')}: ${fmtAddrs(m.to)}\n\n${m.text || ''}`
  };
}

/** Open the compose window as a modal dialog. */
function openCompose(draft = {}) {
  if (!state.accounts.length) { toast(t('addAccountFirst'), true); return; }
  const accountId = draft.accountId || state.current?.accountId || state.current?.accountIds?.[0] || state.accounts[0].id;
  const attachments = [];
  const dlg = $('#modal');
  dlg.innerHTML = `
    <div class="modal-head">${esc(t('newMessage'))}</div>
    <div class="modal-body">
      <label class="field">${esc(t('from'))} <select name="from">${state.accounts.map((a) =>
        `<option value="${esc(a.id)}" ${a.id === accountId ? 'selected' : ''}>${esc(accountLabel(a))} – ${esc(fmtAddr({ name: a.name, address: a.email }))}</option>`).join('')}</select></label>
      <label class="field">${esc(t('to'))} <input name="to" value="${esc(draft.to)}" placeholder="name@example.com, …"></label>
      <label class="field">${esc(t('cc'))} <input name="cc" value="${esc(draft.cc)}"></label>
      <label class="field">${esc(t('bcc'))} <input name="bcc"></label>
      <label class="field">${esc(t('subject'))} <input name="subject" value="${esc(draft.subject)}"></label>
      <textarea class="body" name="text" spellcheck="true"></textarea>
      <div class="chips" id="att-list"></div>
    </div>
    <div class="modal-foot">
      <button id="c-attach">${icon('attach')}<span>${esc(t('attach'))}</span></button><span class="spacer"></span>
      <button id="c-cancel">${esc(t('cancel'))}</button>
      <button id="c-send" class="primary">${icon('sent')}<span>${esc(t('send'))}</span></button>
    </div>`;
  const field = (n) => $(`[name="${n}"]`, dlg);
  field('text').value = draft.text || '';
  const renderAtt = () => {
    $('#att-list', dlg).innerHTML = attachments.map((a, i) =>
      `<span class="chip">${icon('attach')}${esc(a.name)} (${esc(fmtSize(a.size))})
        <button class="chip-remove" data-i="${i}" title="${esc(t('remove'))}">${icon('close')}</button></span>`).join('');
    dlg.querySelectorAll('.chip-remove').forEach((x) => { x.onclick = () => { attachments.splice(+x.dataset.i, 1); renderAtt(); }; });
  };
  $('#c-attach', dlg).onclick = async () => { attachments.push(...(await guard(api.pickFiles) || [])); renderAtt(); };
  $('#c-cancel', dlg).onclick = () => dlg.close();
  $('#c-send', dlg).onclick = async () => {
    if (!field('to').value.trim()) { toast(t('needRecipient'), true); return; }
    const btn = $('#c-send', dlg);
    btn.disabled = true;
    $('span', btn).textContent = t('sending');
    const ok = await guard(() => api.send(field('from').value, {
      to: field('to').value, cc: field('cc').value, bcc: field('bcc').value,
      subject: field('subject').value, text: field('text').value,
      inReplyTo: draft.inReplyTo, references: draft.references,
      attachments: attachments.map((a) => ({ path: a.path }))
    }).then(() => true));
    if (ok) { dlg.close(); toast(t('messageSent')); } else { btn.disabled = false; $('span', btn).textContent = t('send'); }
  };
  dlg.showModal();
  (draft.to ? field('text') : field('to')).focus();
  if (draft.to) field('text').setSelectionRange(0, 0);
}

/* ------------------------------------------------------------------ */
/* Account setup                                                       */
/* ------------------------------------------------------------------ */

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
      <label class="field">${esc(t('group'))} <select name="groupId">
        <option value="">${esc(t('noGroup'))}</option>
        ${groups().map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('')}</select></label>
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
  const clientIdOf = (prov) => (prov === 'google' ? state.settings.oauth.googleClientId : state.settings.oauth.microsoftClientId);
  const updateAuth = () => {
    const key = f('provider').value;
    const p = P[key];
    const oauthSel = f('authType').value === 'oauth2';
    $('#pw-row', dlg).classList.toggle('hidden', oauthSel);
    // Microsoft hints: Exchange Online accepts only browser sign-in; for
    // Outlook.com password sign-in is switched off and app passwords may
    // no longer work, so browser sign-in is recommended.
    let hint;
    if (key === 'exchange') hint = `${t('exchangeOAuthOnly')} ${t('oauthHint')}`;
    else if (key === 'outlook') hint = (oauthSel ? t('oauthHint') : t('outlookPwHint')) + ' ' + t('outlookImapHint');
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
  if (existing) {
    f('label').value = acc.label || '';
    f('groupId').value = acc.groupId || '';
    f('name').value = acc.name || ''; f('email').value = acc.email || ''; f('username').value = acc.username || '';
    f('authType').value = acc.authType;
    f('inHost').value = acc.incoming.host; f('inPort').value = acc.incoming.port; f('inSecure').value = acc.incoming.secure ? '1' : '0';
    f('smtpHost').value = acc.smtp.host; f('smtpPort').value = acc.smtp.port; f('smtpSecure').value = acc.smtp.secure ? '1' : '0';
    f('deleteFromServer').checked = !!acc.deleteFromServer;
    updateAuth();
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
      groupId: f('groupId').value || null,
      name: f('name').value.trim(),
      email: f('email').value.trim(),
      username: f('username').value.trim(),
      authType: f('authType').value,
      deleteFromServer: f('deleteFromServer').checked,
      incoming: { host: f('inHost').value.trim(), port: Number(f('inPort').value), secure: f('inSecure').value === '1' },
      smtp: { host: f('smtpHost').value.trim(), port: Number(f('smtpPort').value), secure: f('smtpSecure').value === '1' }
    };
    if (!/^[^@\s]+@[^@\s]+$/.test(record.email)) { toast(t('invalidEmail'), true); return; }
    if (!record.incoming.host || !record.smtp.host) { toast(t('needHosts'), true); $('#advanced', dlg).open = true; return; }

    if (record.authType === 'oauth2' && !clientIdOf(p.oauthProvider) && !(await saveClientId(p.oauthProvider))) return;

    const btn = $('#a-save', dlg);
    btn.disabled = true; btn.textContent = t('checking');
    const ok = await guard(async () => {
      if (record.authType === 'oauth2') {
        // Re-run the browser sign-in for new accounts, when switching the
        // method or when the user explicitly asked to sign in again.
        if (!existing || existing.authType !== 'oauth2' || !existing.hasSecret || forceSignIn) {
          toast(t('completeSignIn'));
          const signed = await api.oauthSignIn(record.oauthProvider, record.email);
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
    if (ok) {
      dlg.close();
      toast(t('accountReady'));
      await loadSidebar();
      // The account may have joined or left the group that is shown, so the
      // unified inbox may have appeared or disappeared.
      if (!state.current || state.current.type === 'unified' || !hasUnified(activeGroup())) await openGroupStart(activeGroup());
    }
    else if (record.id && !existing) {
      // Keep the account so the user can fix the settings, but tell them.
      acc.id = record.id;
      toast(t('testFailed'), true);
      await loadSidebar();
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
      <label class="check"><input type="checkbox" name="loadRemoteImages"> ${esc(t('remoteAuto'))}</label>
      <div class="row"><label class="check"><input type="checkbox" name="autoUpdate"> ${esc(t('autoUpdate'))}</label>
        <span class="spacer"></span><button id="s-update">${icon('update')}<span>${esc(t('checkUpdates'))}</span></button></div>
      <fieldset><legend>${esc(t('oauthApps'))}</legend>
        <p class="hint">${esc(t('oauthHelp'))}</p>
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
async function refreshAll() {
  const before = totalUnread();
  await loadSidebar();
  if (state.current) {
    // Accounts may have been added to or removed from the shown group.
    if (state.current.type === 'unified') {
      if (!hasUnified(state.current.groupId)) { await openGroupStart(state.current.groupId); return; }
      state.current.accountIds = accountsOf(state.current.groupId).map((a) => a.id);
    }
    await loadMessages();
  }
  const after = totalUnread();
  if (after > before) api.notify('MailSpace', t('newMail', { n: after - before }));
}

const totalUnread = () => Object.values(state.folders).flat().filter((f) => f.role === 'inbox').reduce((n, f) => n + (f.unseen || 0), 0);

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

  $('#btn-compose').onclick = () => openCompose();
  $('#btn-refresh').onclick = () => refreshAll();
  $('#btn-add-account').onclick = () => openAccountDialog();
  $('#btn-settings').onclick = () => openSettings();
  $('#btn-groups').onclick = () => openGroupsDialog();
  $('#group-select').onchange = (e) => switchGroup(e.target.value);
  api.onUpdate(onUpdateEvent);
  $('#btn-more').onclick = () => { state.page++; loadMessages(true); };
  $('#btn-load-remote').onclick = () => { state.remoteAllowed = true; renderMessage(); };
  document.querySelectorAll('.toolbar [data-act]').forEach((b) => { b.onclick = () => messageAction(b.dataset.act); });
  $('#move-target').onchange = async (e) => {
    const target = e.target.value;
    if (!target || !state.selected) return;
    const s = state.selected.summary;
    if (await guard(() => api.move(s.accountId, s.folder, s.uid, target).then(() => true))) removeFromList(s);
  };
  let searchTimer;
  $('#search').oninput = (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.query = e.target.value.trim(); loadMessages(); }, 400);
  };
  api.onMenu(messageAction);

  // Keyboard: Delete removes the selected message, arrows move the selection.
  document.addEventListener('keydown', (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName) || $('#modal').open) return;
    if (e.key === 'Delete' || (e.key === 'Backspace' && e.metaKey)) messageAction('delete');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const i = state.messages.findIndex((m) => sameMsg(m, state.selected?.summary));
      const next = state.messages[i + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) { e.preventDefault(); openMessage(next); }
    }
  });

  await loadSidebar();
  // Start with the unified inbox of the last selected group.
  if (state.accounts.length) openGroupStart(activeGroup());
  else openAccountDialog();
  scheduleChecks();
}

init();
