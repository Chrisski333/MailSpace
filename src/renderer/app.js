'use strict';
/**
 * MailSpace renderer (user interface).
 *
 * Runs in a sandboxed browser context without Node.js. All mail operations go
 * through `window.mailspace`, the API exposed by the preload script.
 *
 * Security notes:
 *  - Every piece of text coming from a mail server is inserted with
 *    `textContent` or escaped with `esc()` - never as raw HTML.
 *  - HTML message bodies are sanitised with DOMPurify and rendered in an
 *    iframe without script permission and with a restrictive CSP that blocks
 *    remote content (tracking pixels) unless the user allows it.
 */

const api = window.mailspace;

/** Central UI state. */
const state = {
  info: null,          // app info incl. provider presets
  settings: null,
  accounts: [],
  folders: {},         // accountId -> folder list
  current: null,       // { accountId, folder, role }
  messages: [],
  total: 0,
  page: 0,
  query: '',
  selected: null,      // full message currently displayed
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
  const now = new Date();
  return d.toDateString() === now.toDateString()
    ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString();
}

const fmtSize = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Show a short notification at the bottom of the window. */
let toastTimer;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = isError ? 'error' : '';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), isError ? 6000 : 3000);
}

/** Run an async action and report errors as toast. */
async function guard(fn) {
  try { return await fn(); } catch (err) { toast(err.message, true); return undefined; }
}

/* ------------------------------------------------------------------ */
/* Sidebar: accounts and folders                                       */
/* ------------------------------------------------------------------ */

const ROLE_ICONS = { inbox: '📥', sent: '📤', drafts: '📝', trash: '🗑', junk: '⚠', archive: '🗄', flagged: '⚑', all: '✉', folder: '📁' };
const ROLE_ORDER = ['inbox', 'drafts', 'sent', 'flagged', 'archive', 'junk', 'trash', 'all', 'folder'];

/** Load folders for all accounts and redraw the sidebar. */
async function loadSidebar() {
  state.accounts = await api.listAccounts();
  await Promise.all(state.accounts.map(async (a) => {
    state.folders[a.id] = await api.folders(a.id).catch((e) => { toast(`${a.email}: ${e.message}`, true); return []; });
  }));
  renderSidebar();
}

function renderSidebar() {
  const nav = $('#accounts');
  nav.innerHTML = '';
  if (!state.accounts.length) {
    nav.innerHTML = '<p class="muted" style="padding:12px">No accounts yet.</p>';
    return;
  }
  for (const acc of state.accounts) {
    const head = document.createElement('div');
    head.className = 'account-name';
    head.innerHTML = `<span>${esc(acc.name || acc.email)}</span><span class="edit" title="Edit account">✎</span>`;
    $('.edit', head).onclick = () => openAccountDialog(acc);
    nav.append(head);

    const folders = [...(state.folders[acc.id] || [])]
      .sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || a.path.localeCompare(b.path));
    for (const f of folders) {
      const el = document.createElement('div');
      const nested = f.delimiter && f.path.includes(f.delimiter) && f.role === 'folder';
      el.className = 'folder' + (nested ? ' nested' : '');
      if (state.current?.accountId === acc.id && state.current.folder === f.path) el.classList.add('active');
      el.innerHTML = `<span>${ROLE_ICONS[f.role] || '📁'} ${esc(f.name)}</span>${f.unseen ? `<span class="badge">${f.unseen}</span>` : ''}`;
      el.onclick = () => openFolder(acc.id, f);
      nav.append(el);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Message list                                                        */
/* ------------------------------------------------------------------ */

async function openFolder(accountId, folder) {
  state.current = { accountId, folder: folder.path, role: folder.role, name: folder.name };
  state.page = 0;
  state.query = $('#search').value = '';
  renderSidebar();
  await loadMessages();
}

/** (Re-)load the current folder; `append` loads the next page. */
async function loadMessages(append = false) {
  if (!state.current) return;
  const { accountId, folder, name } = state.current;
  $('#folder-title').textContent = name;
  if (!append) { state.page = 0; $('#message-list').innerHTML = '<li class="muted">Loading…</li>'; }
  const res = await guard(() => api.list(accountId, folder, state.page, state.query));
  if (!res) { $('#message-list').innerHTML = ''; return; }
  state.messages = append ? state.messages.concat(res.messages) : res.messages;
  state.total = res.total;
  renderList();
}

function renderList() {
  const ul = $('#message-list');
  ul.innerHTML = '';
  const showRecipient = ['sent', 'drafts'].includes(state.current?.role);
  for (const m of state.messages) {
    const li = document.createElement('li');
    li.className = (m.seen ? '' : 'unread') + (m.flagged ? ' flagged' : '');
    if (state.selected?.uid === m.uid) li.classList.add('selected');
    const who = showRecipient ? fmtAddrs(m.to) : (m.from.name || m.from.address);
    li.innerHTML = `<div class="row1"><span class="sender">${esc(who)}</span><span class="date">${esc(fmtDate(m.date))}</span></div>
      <div class="subject">${esc(m.subject || '(no subject)')}</div>`;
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
  const { accountId, folder } = state.current;
  const msg = await guard(() => api.get(accountId, folder, summary.uid));
  if (!msg) return;
  if (!summary.seen) { summary.seen = true; refreshUnread(accountId, folder, -1); }
  state.selected = { ...msg, summary };
  state.remoteAllowed = state.settings.loadRemoteImages;
  renderList();
  renderMessage();
}

/** Adjust an unread badge locally without reloading all folders. */
function refreshUnread(accountId, folderPath, delta) {
  const f = state.folders[accountId]?.find((x) => x.path === folderPath);
  if (f) { f.unseen = Math.max(0, (f.unseen || 0) + delta); renderSidebar(); }
}

function renderMessage() {
  const m = state.selected;
  $('#reader-empty').classList.toggle('hidden', !!m);
  $('#reader-content').classList.toggle('hidden', !m);
  if (!m) return;
  $('#msg-subject').textContent = m.subject || '(no subject)';
  $('#msg-from').textContent = fmtAddrs(m.from);
  $('#msg-to').textContent = 'To: ' + fmtAddrs(m.to) + (m.cc.length ? '   Cc: ' + fmtAddrs(m.cc) : '');
  $('#msg-date').textContent = new Date(m.date).toLocaleString();

  // Move-to-folder selector
  const sel = $('#move-target');
  sel.innerHTML = '<option value="">Move to…</option>';
  for (const f of state.folders[state.current.accountId] || []) {
    if (f.path === state.current.folder) continue;
    const o = document.createElement('option');
    o.value = f.path; o.textContent = f.name;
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
    <style>body{font-family:system-ui,sans-serif;font-size:14px;color:#111;margin:16px;word-wrap:break-word}img{max-width:100%;height:auto}</style>
    </head><body>${html}</body></html>`;
  $('#remote-banner').classList.toggle('hidden', !hasRemote || state.remoteAllowed);

  // Attachments
  const box = $('#msg-attachments');
  box.innerHTML = '';
  for (const a of m.attachments) {
    const b = document.createElement('button');
    b.textContent = `📎 ${a.filename} (${fmtSize(a.size)})`;
    b.onclick = () => guard(async () => {
      if (await api.saveAttachment(state.current.accountId, state.current.folder, m.uid, a.index)) toast('Attachment saved');
    });
    box.append(b);
  }
}

/** Handle toolbar / menu actions on the selected message. */
async function messageAction(act) {
  const m = state.selected;
  if (act === 'compose') return openCompose();
  if (act === 'refresh') return refreshAll();
  if (act === 'settings') return openSettings();
  if (act === 'addAccount') return openAccountDialog();
  if (!m) return;
  const { accountId, folder } = state.current;
  const s = m.summary;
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
      refreshUnread(accountId, folder, 1);
      return renderList();
    case 'delete':
      await guard(async () => {
        await api.remove(accountId, folder, m.uid);
        removeFromList(m.uid);
      });
      return undefined;
    default: return undefined;
  }
}

/** Remove a message from the list and select the next one. */
function removeFromList(uid) {
  const i = state.messages.findIndex((x) => x.uid === uid);
  state.messages.splice(i, 1);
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
  const own = state.accounts.find((a) => a.id === state.current.accountId)?.email?.toLowerCase();
  const to = (m.replyTo.length ? m.replyTo : m.from).map(fmtAddr);
  const cc = all ? [...m.to, ...m.cc].filter((a) => a.address?.toLowerCase() !== own).map(fmtAddr) : [];
  return {
    accountId: state.current.accountId,
    to: to.join(', '),
    cc: cc.join(', '),
    subject: /^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject}`,
    text: `\n\nOn ${new Date(m.date).toLocaleString()}, ${fmtAddrs(m.from)} wrote:\n${quoteText(m)}`,
    inReplyTo: m.messageId,
    references: [...m.references, m.messageId].filter(Boolean)
  };
}

function forwardDraft(m) {
  return {
    accountId: state.current.accountId,
    subject: /^fwd?:/i.test(m.subject) ? m.subject : `Fwd: ${m.subject}`,
    text: `\n\n-------- Forwarded Message --------\nSubject: ${m.subject}\nDate: ${new Date(m.date).toLocaleString()}\nFrom: ${fmtAddrs(m.from)}\nTo: ${fmtAddrs(m.to)}\n\n${m.text || ''}`
  };
}

/** Open the compose window as a modal dialog. */
function openCompose(draft = {}) {
  if (!state.accounts.length) { toast('Please add an account first.', true); return; }
  const accountId = draft.accountId || state.current?.accountId || state.accounts[0].id;
  const attachments = [];
  const dlg = $('#modal');
  dlg.innerHTML = `
    <div class="modal-head">New Message</div>
    <div class="modal-body">
      <label class="field">From <select name="from">${state.accounts.map((a) =>
        `<option value="${esc(a.id)}" ${a.id === accountId ? 'selected' : ''}>${esc(fmtAddr({ name: a.name, address: a.email }))}</option>`).join('')}</select></label>
      <label class="field">To <input name="to" value="${esc(draft.to)}" placeholder="name@example.com, …"></label>
      <label class="field">Cc <input name="cc" value="${esc(draft.cc)}"></label>
      <label class="field">Bcc <input name="bcc"></label>
      <label class="field">Subject <input name="subject" value="${esc(draft.subject)}"></label>
      <textarea class="body" name="text" spellcheck="true"></textarea>
      <div class="chips" id="att-list"></div>
    </div>
    <div class="modal-foot">
      <button id="c-attach">📎 Attach</button><span class="spacer"></span>
      <button id="c-cancel">Cancel</button><button id="c-send" class="primary">Send</button>
    </div>`;
  const field = (n) => $(`[name="${n}"]`, dlg);
  field('text').value = draft.text || '';
  const renderAtt = () => {
    $('#att-list', dlg).innerHTML = attachments.map((a, i) =>
      `<span class="chip">${esc(a.name)} (${fmtSize(a.size)}) <a href="#" data-i="${i}">✕</a></span>`).join('');
    dlg.querySelectorAll('#att-list a').forEach((x) => { x.onclick = (e) => { e.preventDefault(); attachments.splice(+x.dataset.i, 1); renderAtt(); }; });
  };
  $('#c-attach', dlg).onclick = async () => { attachments.push(...(await guard(api.pickFiles) || [])); renderAtt(); };
  $('#c-cancel', dlg).onclick = () => dlg.close();
  $('#c-send', dlg).onclick = async () => {
    if (!field('to').value.trim()) { toast('Please enter at least one recipient.', true); return; }
    const btn = $('#c-send', dlg);
    btn.disabled = true; btn.textContent = 'Sending…';
    const ok = await guard(() => api.send(field('from').value, {
      to: field('to').value, cc: field('cc').value, bcc: field('bcc').value,
      subject: field('subject').value, text: field('text').value,
      inReplyTo: draft.inReplyTo, references: draft.references,
      attachments: attachments.map((a) => ({ path: a.path }))
    }).then(() => true));
    if (ok) { dlg.close(); toast('Message sent'); } else { btn.disabled = false; btn.textContent = 'Send'; }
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
    <div class="modal-head">${existing ? 'Edit Account' : 'Add Account'}</div>
    <div class="modal-body">
      <label class="field">Account type <select name="provider" ${existing ? 'disabled' : ''}>
        ${Object.entries(P).map(([k, p]) => `<option value="${k}">${esc(p.label)}</option>`).join('')}</select></label>
      <label class="field">Your name <input name="name" placeholder="Display name"></label>
      <label class="field">E-mail address <input name="email" type="email" placeholder="name@example.com"></label>
      <label class="field">Sign-in method <select name="authType"></select></label>
      <label class="field" id="pw-row">Password <input name="password" type="password" placeholder="${existing ? '(unchanged)' : ''}"></label>
      <p class="hint" id="auth-hint"></p>
      <details id="advanced">
        <summary>Server settings</summary>
        <fieldset><legend>Incoming (<span id="proto"></span>)</legend>
          <div class="grid3"><input name="inHost" placeholder="Host"><input name="inPort" type="number" placeholder="Port">
          <select name="inSecure"><option value="1">SSL/TLS</option><option value="0">STARTTLS</option></select></div>
          <label class="field">User name <input name="username" placeholder="(same as e-mail address)"></label>
          <label id="pop-del" class="hint"><input type="checkbox" name="deleteFromServer"> Delete messages from the server after download</label>
        </fieldset>
        <fieldset><legend>Outgoing (SMTP)</legend>
          <div class="grid3"><input name="smtpHost" placeholder="Host"><input name="smtpPort" type="number" placeholder="Port">
          <select name="smtpSecure"><option value="1">SSL/TLS</option><option value="0">STARTTLS</option></select></div>
        </fieldset>
      </details>
    </div>
    <div class="modal-foot">
      ${existing ? '<button id="a-delete" class="danger">Remove account</button>' : ''}<span class="spacer"></span>
      <button id="a-cancel">Cancel</button><button id="a-save" class="primary">${existing ? 'Save' : 'Add'}</button>
    </div>`;

  const f = (n) => $(`[name="${n}"]`, dlg);
  const fill = (key, keepServers) => {
    const p = P[key];
    f('authType').innerHTML = p.auth.map((t) => `<option value="${t}">${t === 'oauth2' ? 'Sign in with browser (OAuth2)' : 'Password / app password'}</option>`).join('');
    $('#proto', dlg).textContent = p.protocol.toUpperCase();
    $('#pop-del', dlg).classList.toggle('hidden', p.protocol !== 'pop3');
    if (!keepServers) {
      f('inHost').value = p.incoming.host; f('inPort').value = p.incoming.port; f('inSecure').value = p.incoming.secure ? '1' : '0';
      f('smtpHost').value = p.smtp.host; f('smtpPort').value = p.smtp.port; f('smtpSecure').value = p.smtp.secure ? '1' : '0';
    }
    $('#advanced', dlg).open = !!p.custom;
    updateAuth();
  };
  const updateAuth = () => {
    const p = P[f('provider').value];
    const oauthSel = f('authType').value === 'oauth2';
    $('#pw-row', dlg).classList.toggle('hidden', oauthSel);
    $('#auth-hint', dlg).textContent = oauthSel
      ? 'Your browser opens for the sign-in. MailSpace never sees your password.'
      : (f('provider').value === 'icloud' || f('provider').value === 'gmail'
        ? 'Use an app-specific password generated in your account security settings.'
        : (p.custom ? 'Enter the server settings provided by your mail provider below.' : ''));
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
      if (!confirm(`Remove the account ${acc.email}? Locally stored messages will be deleted.`)) return;
      await guard(() => api.deleteAccount(acc.id));
      if (state.current?.accountId === acc.id) { state.current = null; state.messages = []; state.selected = null; renderList(); renderMessage(); }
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
      name: f('name').value.trim(),
      email: f('email').value.trim(),
      username: f('username').value.trim(),
      authType: f('authType').value,
      deleteFromServer: f('deleteFromServer').checked,
      incoming: { host: f('inHost').value.trim(), port: Number(f('inPort').value), secure: f('inSecure').value === '1' },
      smtp: { host: f('smtpHost').value.trim(), port: Number(f('smtpPort').value), secure: f('smtpSecure').value === '1' }
    };
    if (!/^[^@\s]+@[^@\s]+$/.test(record.email)) { toast('Please enter a valid e-mail address.', true); return; }
    if (!record.incoming.host || !record.smtp.host) { toast('Please enter the server host names.', true); $('#advanced', dlg).open = true; return; }

    const btn = $('#a-save', dlg);
    btn.disabled = true; btn.textContent = 'Checking…';
    const ok = await guard(async () => {
      if (record.authType === 'oauth2') {
        // Re-run the browser sign-in for new accounts or when switching method.
        if (!existing || existing.authType !== 'oauth2' || !existing.hasSecret) {
          toast('Complete the sign-in in your browser…');
          record.secret = await api.oauthSignIn(record.oauthProvider, record.email);
        }
      } else if (f('password').value || !existing) {
        record.secret = f('password').value;
      }
      record.id = await api.saveAccount(record);
      await api.testAccount(record.id);
      return true;
    });
    btn.disabled = false; btn.textContent = existing ? 'Save' : 'Add';
    if (ok) { dlg.close(); toast('Account ready'); await loadSidebar(); }
    else if (record.id && !existing) {
      // Keep the account so the user can fix the settings, but tell them.
      acc.id = record.id;
      toast('Account saved, but the connection test failed. Please check the settings.', true);
      await loadSidebar();
    }
  };
  dlg.showModal();
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

function openSettings() {
  const s = state.settings;
  const dlg = $('#modal');
  dlg.innerHTML = `
    <div class="modal-head">Settings</div>
    <div class="modal-body">
      <label class="field">Appearance <select name="theme">
        <option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
      <label class="field">Check mail every <span><input name="checkInterval" type="number" min="1" style="width:80px"> minutes</span></label>
      <label class="hint"><input type="checkbox" name="loadRemoteImages"> Load remote images in messages automatically (not recommended - allows tracking)</label>
      <fieldset><legend>OAuth2 applications</legend>
        <p class="hint">Sign-in via browser for Gmail and Microsoft requires an application registration
          (Google Cloud Console / Microsoft Entra ID). See the README for instructions.</p>
        <label class="field">Google client ID <input name="googleClientId"></label>
        <label class="field">Google client secret <input name="googleClientSecret" type="password"></label>
        <label class="field">Microsoft client ID <input name="microsoftClientId"></label>
      </fieldset>
      ${state.info.encryption ? '' : '<p class="banner">No system keyring found - passwords are stored obfuscated, not encrypted. Install and unlock a keyring (e.g. GNOME Keyring or KWallet).</p>'}
      <p class="hint">MailSpace ${esc(state.info.version)}</p>
    </div>
    <div class="modal-foot"><button id="s-cancel">Cancel</button><button id="s-save" class="primary">Save</button></div>`;
  const f = (n) => $(`[name="${n}"]`, dlg);
  f('theme').value = s.theme;
  f('checkInterval').value = s.checkInterval;
  f('loadRemoteImages').checked = s.loadRemoteImages;
  f('googleClientId').value = s.oauth.googleClientId;
  f('googleClientSecret').value = s.oauth.googleClientSecret;
  f('microsoftClientId').value = s.oauth.microsoftClientId;
  $('#s-cancel', dlg).onclick = () => dlg.close();
  $('#s-save', dlg).onclick = async () => {
    state.settings = await guard(() => api.saveSettings({
      theme: f('theme').value,
      checkInterval: Math.max(1, Number(f('checkInterval').value) || 5),
      loadRemoteImages: f('loadRemoteImages').checked,
      oauth: {
        googleClientId: f('googleClientId').value.trim(),
        googleClientSecret: f('googleClientSecret').value.trim(),
        microsoftClientId: f('microsoftClientId').value.trim()
      }
    })) || state.settings;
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
  if (state.current) await loadMessages();
  const after = totalUnread();
  if (after > before) api.notify('MailSpace', `${after - before} new message(s)`);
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
    const uid = state.selected.uid;
    if (await guard(() => api.move(state.current.accountId, state.current.folder, uid, target).then(() => true))) removeFromList(uid);
  };
  let searchTimer;
  $('#search').oninput = (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.query = e.target.value.trim(); loadMessages(); }, 400);
  };
  api.onMenu(messageAction);

  // Keyboard: Delete key removes the selected message (outside of inputs).
  document.addEventListener('keydown', (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName) || $('#modal').open) return;
    if (e.key === 'Delete' || (e.key === 'Backspace' && e.metaKey)) messageAction('delete');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const i = state.messages.findIndex((m) => m.uid === state.selected?.uid);
      const next = state.messages[i + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) { e.preventDefault(); openMessage(next); }
    }
  });

  await loadSidebar();
  // Open the first inbox automatically.
  const first = state.accounts[0];
  const inbox = first && state.folders[first.id]?.find((f) => f.role === 'inbox');
  if (inbox) openFolder(first.id, inbox);
  else if (!first) openAccountDialog();
  scheduleChecks();
}

init();
