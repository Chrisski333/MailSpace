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
   *  { type: 'unified', id, name, accountIds }
   */
  current: null,
  messages: [],        // summaries, each tagged with accountId and folder
  total: 0,
  page: 0,
  query: '',
  selected: null,      // full message currently displayed (+ summary)
  remoteAllowed: false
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

/** Run an async action and report errors as toast. */
async function guard(fn) {
  try { return await fn(); } catch (err) { toast(err.message, true); return undefined; }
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
/* Sidebar: unified inboxes, accounts and folders                      */
/* ------------------------------------------------------------------ */

const ROLE_ICONS = { inbox: 'inbox', sent: 'sent', drafts: 'drafts', trash: 'trash', junk: 'junk', archive: 'archive', flagged: 'flag', all: 'all', folder: 'folder' };
const ROLE_ORDER = ['inbox', 'drafts', 'sent', 'flagged', 'archive', 'junk', 'trash', 'all', 'folder'];

/** Load folders for all accounts and redraw the sidebar. */
async function loadSidebar() {
  state.accounts = await api.listAccounts();
  await Promise.all(state.accounts.map(async (a) => {
    state.folders[a.id] = await api.folders(a.id).catch((e) => { toast(`${accountLabel(a)}: ${e.message}`, true); return []; });
  }));
  renderSidebar();
}

/** Account ids that belong to a unified inbox ("all" includes new accounts). */
function unifiedAccountIds(u) {
  return u.all ? state.accounts.map((a) => a.id) : u.accountIds.filter((id) => accountById(id));
}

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
function sidebarItem({ iconName, text, badge, active, nested, onClick, onEdit }) {
  const el = document.createElement('div');
  el.className = 'folder' + (nested ? ' nested' : '') + (active ? ' active' : '');
  el.innerHTML = `<span class="folder-label">${icon(iconName)}<span>${esc(text)}</span></span>` +
    (badge ? `<span class="badge">${badge}</span>` : '');
  el.onclick = onClick;
  if (onEdit) {
    const b = document.createElement('button');
    b.className = 'item-edit';
    b.title = t('edit');
    b.innerHTML = icon('edit');
    b.onclick = (e) => { e.stopPropagation(); onEdit(); };
    el.append(b);
  }
  return el;
}

function renderSidebar() {
  const nav = $('#accounts');
  nav.innerHTML = '';
  if (!state.accounts.length) {
    nav.innerHTML = `<p class="muted" style="padding:12px">${esc(t('noAccounts'))}</p>`;
    return;
  }

  // Unified inboxes
  nav.append(sectionHead(t('unified'), 'add', t('newUnified'), () => openUnifiedDialog()));
  for (const u of state.settings.unifiedInboxes || []) {
    const ids = unifiedAccountIds(u);
    const unseen = ids.reduce((n, id) => n + (inboxOf(id)?.unseen || 0), 0);
    nav.append(sidebarItem({
      iconName: 'unified', text: u.name, badge: unseen,
      active: state.current?.type === 'unified' && state.current.id === u.id,
      onClick: () => openUnified(u),
      onEdit: () => openUnifiedDialog(u)
    }));
  }

  // Accounts with their folders
  for (const acc of state.accounts) {
    nav.append(sectionHead(accountLabel(acc), 'edit', t('editAccount'), () => openAccountDialog(acc)));
    const folders = [...(state.folders[acc.id] || [])]
      .sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || a.path.localeCompare(b.path));
    for (const f of folders) {
      nav.append(sidebarItem({
        iconName: ROLE_ICONS[f.role] || 'folder',
        text: folderName(f),
        badge: f.unseen,
        nested: f.delimiter && f.path.includes(f.delimiter) && f.role === 'folder',
        active: state.current?.type === 'folder' && state.current.accountId === acc.id && state.current.folder === f.path,
        onClick: () => openFolder(acc.id, f)
      }));
    }
  }
}

/* ------------------------------------------------------------------ */
/* Message list                                                        */
/* ------------------------------------------------------------------ */

async function openFolder(accountId, folder) {
  state.current = { type: 'folder', accountId, folder: folder.path, role: folder.role, name: folderName(folder) };
  await openCurrent();
}

async function openUnified(u) {
  state.current = { type: 'unified', id: u.id, name: u.name, accountIds: unifiedAccountIds(u), role: 'inbox' };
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
      .catch((e) => { toast(`${accountLabel(accountById(id))}: ${e.message}`, true); return { total: 0, messages: [] }; });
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
      <label class="field">${esc(t('signIn'))} <select name="authType"></select></label>
      <label class="field" id="pw-row">${esc(t('password'))} <input name="password" type="password" placeholder="${existing ? esc(t('unchanged')) : ''}"></label>
      <p class="hint" id="auth-hint"></p>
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
      ${existing ? `<button id="a-delete" class="danger">${icon('trash')}<span>${esc(t('removeAccount'))}</span></button>` : ''}<span class="spacer"></span>
      <button id="a-cancel">${esc(t('cancel'))}</button><button id="a-save" class="primary">${esc(existing ? t('save') : t('add'))}</button>
    </div>`;

  const f = (n) => $(`[name="${n}"]`, dlg);
  const updateAuth = () => {
    const key = f('provider').value;
    const oauthSel = f('authType').value === 'oauth2';
    $('#pw-row', dlg).classList.toggle('hidden', oauthSel);
    $('#auth-hint', dlg).textContent = oauthSel
      ? t('oauthHint')
      : (key === 'icloud' || key === 'gmail' ? t('appPwHint') : (P[key].custom ? t('customHint') : ''));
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
  f('email').onchange = async () => {
    if (existing) return;
    const guess = await api.guessProvider(f('email').value);
    if (guess && guess !== f('provider').value) { f('provider').value = guess; fill(guess); }
  };

  // Populate
  f('provider').value = acc.provider;
  fill(acc.provider, !!existing);
  if (existing) {
    f('label').value = acc.label || '';
    f('name').value = acc.name || ''; f('email').value = acc.email || ''; f('username').value = acc.username || '';
    f('authType').value = acc.authType;
    f('inHost').value = acc.incoming.host; f('inPort').value = acc.incoming.port; f('inSecure').value = acc.incoming.secure ? '1' : '0';
    f('smtpHost').value = acc.smtp.host; f('smtpPort').value = acc.smtp.port; f('smtpSecure').value = acc.smtp.secure ? '1' : '0';
    f('deleteFromServer').checked = !!acc.deleteFromServer;
    updateAuth();
  }

  $('#a-cancel', dlg).onclick = () => dlg.close();
  if (existing) {
    $('#a-delete', dlg).onclick = async () => {
      if (!confirm(t('confirmRemove', { name: accountLabel(acc) }))) return;
      await guard(() => api.deleteAccount(acc.id));
      // Drop the account from unified inboxes as well.
      for (const u of state.settings.unifiedInboxes) u.accountIds = u.accountIds.filter((id) => id !== acc.id);
      state.settings = await api.saveSettings({ unifiedInboxes: state.settings.unifiedInboxes });
      const shown = state.current?.accountId === acc.id || state.current?.accountIds?.includes(acc.id);
      if (shown) { state.current = null; state.messages = []; state.selected = null; renderList(); renderMessage(); }
      dlg.close();
      loadSidebar();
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

    const btn = $('#a-save', dlg);
    btn.disabled = true; btn.textContent = t('checking');
    const ok = await guard(async () => {
      if (record.authType === 'oauth2') {
        // Re-run the browser sign-in for new accounts or when switching method.
        if (!existing || existing.authType !== 'oauth2' || !existing.hasSecret) {
          toast(t('completeSignIn'));
          record.secret = await api.oauthSignIn(record.oauthProvider, record.email);
        }
      } else if (f('password').value || !existing) {
        record.secret = f('password').value;
      }
      record.id = await api.saveAccount(record);
      await api.testAccount(record.id);
      return true;
    });
    btn.disabled = false; btn.textContent = existing ? t('save') : t('add');
    if (ok) { dlg.close(); toast(t('accountReady')); await loadSidebar(); }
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
/* Unified inboxes                                                     */
/* ------------------------------------------------------------------ */

/**
 * Create or edit a unified inbox: a name plus a selection of accounts
 * (or "all accounts", which automatically includes accounts added later).
 */
function openUnifiedDialog(existing) {
  if (!state.accounts.length) { toast(t('addAccountFirst'), true); return; }
  const u = existing ? structuredClone(existing) : { id: uid(), name: t('inbox'), all: true, accountIds: [] };
  const dlg = $('#modal');
  dlg.innerHTML = `
    <div class="modal-head">${esc(existing ? t('editUnified') : t('newUnified'))}</div>
    <div class="modal-body">
      <label class="field">${esc(t('name'))} <input name="uname" value="${esc(u.name)}"></label>
      <fieldset><legend>${esc(t('accounts'))}</legend>
        <label class="check"><input type="checkbox" name="all" ${u.all ? 'checked' : ''}> <strong>${esc(t('allAccounts'))}</strong></label>
        ${state.accounts.map((a) => `<label class="check"><input type="checkbox" name="acc" value="${esc(a.id)}"
          ${u.all || u.accountIds.includes(a.id) ? 'checked' : ''}> ${esc(accountLabel(a))} <span class="muted">${esc(a.email)}</span></label>`).join('')}
      </fieldset>
    </div>
    <div class="modal-foot">
      ${existing ? `<button id="u-delete" class="danger">${icon('trash')}<span>${esc(t('remove'))}</span></button>` : ''}<span class="spacer"></span>
      <button id="u-cancel">${esc(t('cancel'))}</button><button id="u-save" class="primary">${esc(t('save'))}</button>
    </div>`;
  const all = $('[name="all"]', dlg);
  const boxes = [...dlg.querySelectorAll('[name="acc"]')];
  const sync = () => boxes.forEach((b) => { b.disabled = all.checked; if (all.checked) b.checked = true; });
  all.onchange = sync;
  sync();

  const persist = async (list) => {
    state.settings = await guard(() => api.saveSettings({ unifiedInboxes: list })) || state.settings;
    dlg.close();
    renderSidebar();
  };
  $('#u-cancel', dlg).onclick = () => dlg.close();
  if (existing) {
    $('#u-delete', dlg).onclick = async () => {
      if (state.current?.type === 'unified' && state.current.id === u.id) {
        state.current = null; state.messages = []; state.selected = null; renderList(); renderMessage();
      }
      await persist(state.settings.unifiedInboxes.filter((x) => x.id !== u.id));
    };
  }
  $('#u-save', dlg).onclick = async () => {
    u.name = $('[name="uname"]', dlg).value.trim() || t('inbox');
    u.all = all.checked;
    u.accountIds = u.all ? [] : boxes.filter((b) => b.checked).map((b) => b.value);
    if (!u.all && !u.accountIds.length) { toast(t('selectAccounts'), true); return; }
    const list = (state.settings.unifiedInboxes || []).filter((x) => x.id !== u.id);
    const idx = (state.settings.unifiedInboxes || []).findIndex((x) => x.id === u.id);
    list.splice(idx < 0 ? list.length : idx, 0, u);
    await persist(list);
    openUnified(u);
  };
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
    renderSidebar();
    renderList();
    renderMessage();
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
    if (state.current.type === 'unified') {
      const u = state.settings.unifiedInboxes.find((x) => x.id === state.current.id);
      if (u) state.current.accountIds = unifiedAccountIds(u);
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
  // Start with the first unified inbox, otherwise the first account's inbox.
  const firstUnified = state.settings.unifiedInboxes?.[0];
  const first = state.accounts[0];
  if (firstUnified && first) openUnified(firstUnified);
  else if (first && inboxOf(first.id)) openFolder(first.id, inboxOf(first.id));
  else if (!first) openAccountDialog();
  scheduleChecks();
}

init();
