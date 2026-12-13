'use strict';
/**
 * Composer: rich-text editor, automatic drafts, attachments by drag and
 * drop, "send later" - plus the small picker dialogs used by app.js.
 *
 * Loaded before app.js; shares its globals (state, api, t, esc, $, guard,
 * toast, ...). Nothing here runs before app.js has started, so the order of
 * the scripts does not matter for these references.
 *
 * Security: the editor is a contenteditable element inside the app window.
 * Quoted HTML of other people's messages is sanitised with DOMPurify before
 * it is inserted, and the app's CSP blocks scripts and remote images there.
 * The HTML that is sent is sanitised once more.
 */

/* ------------------------------------------------------------------ */
/* Small dialogs: text input and date/time choice                      */
/* ------------------------------------------------------------------ */

/**
 * Ask for a line of text in a small dialog (window.prompt does not exist
 * in Electron). Resolves to the text or null when cancelled.
 */
function askText(title, value = '', okLabel = t('ok')) {
  return new Promise((resolve) => {
    const dlg = $('#picker');
    dlg.innerHTML = `<form method="dialog">
      <div class="modal-head">${esc(title)}</div>
      <div class="modal-body"><input name="value" value="${esc(value)}" autocomplete="off"></div>
      <div class="modal-foot"><button value="cancel" type="button" id="p-cancel">${esc(t('cancel'))}</button>
        <button value="ok" class="primary">${esc(okLabel)}</button></div></form>`;
    const input = $('[name="value"]', dlg);
    let result = null;
    $('form', dlg).onsubmit = () => { result = input.value.trim() || null; };
    $('#p-cancel', dlg).onclick = () => dlg.close();
    dlg.onclose = () => resolve(result);
    dlg.showModal();
    input.select();
  });
}

/* ------------------------------------------------------------------ */
/* Forgotten attachment                                                */
/* ------------------------------------------------------------------ */

/**
 * Words that announce an attachment, in all languages of the program
 * (beginning of a word, case-insensitive): "attached", "Anhang", "anbei",
 * "pièce jointe", "allegato", "bijlage", "vedlagt", "anexo", "bifogad", ...
 */
const ATTACHMENT_WORDS = new RegExp('(?<!\\p{L})(' + [
  'attach', 'enclos',                                  // en
  'anhang', 'anhänge', 'angehängt', 'anbei', 'beigefügt', 'beiliegend', // de
  'vedhæft', 'bilag',                                  // da
  'pièce jointe', 'pièces jointes', 'ci-joint', 'en pj', // fr
  'ceangaltán', 'ceangailte',                           // ga
  'allegat', 'in allegato',                            // it
  'bijlage', 'bijgevoegd',                             // nl
  'vedlegg', 'vedlagt',                                // nb
  'anexo', 'anexa', 'em anexo',                        // pt
  'bifoga',                                            // sv (bifogad, bifogat, bifogar)
  'adjunt',                                            // es (adjunto, adjunta)
  'atodiad', 'ynghlwm'                                 // cy
].join('|') + ')', 'iu');

/**
 * Does the text the user wrote mention an attachment? Quoted text of a
 * reply (blockquote) and the forwarded message are ignored: they may talk
 * about attachments of the original message.
 */
function mentionsAttachment(editor, subject) {
  const own = editor.cloneNode(true);
  own.querySelectorAll('blockquote, [data-ms-quote], [data-ms-signature]').forEach((n) => n.remove());
  return ATTACHMENT_WORDS.test(`${subject || ''}\n${own.textContent}`);
}

/**
 * Ask what to do when an attachment is mentioned but none is attached.
 * @returns {Promise<'attach'|'send'|null>} null = back to the message
 */
function askForgottenAttachment() {
  return new Promise((resolve) => {
    const dlg = $('#picker');
    dlg.innerHTML = `<div class="modal-head">${icon('attach')} ${esc(t('attachmentForgottenTitle'))}</div>
      <div class="modal-body"><p>${esc(t('attachmentForgotten'))}</p></div>
      <div class="modal-foot"><button id="fa-cancel">${esc(t('cancel'))}</button><span class="spacer"></span>
        <button id="fa-send">${esc(t('sendAnyway'))}</button>
        <button id="fa-attach" class="primary">${icon('attach')}<span>${esc(t('attach'))}</span></button></div>`;
    let result = null;
    const pick = (r) => () => { result = r; dlg.close(); };
    $('#fa-cancel', dlg).onclick = pick(null);
    $('#fa-send', dlg).onclick = pick('send');
    $('#fa-attach', dlg).onclick = pick('attach');
    dlg.onclose = () => { dlg.onclose = null; resolve(result); };
    dlg.showModal();
    $('#fa-attach', dlg).focus();
  });
}

/** Value for <input type="datetime-local"> in local time. */
const toLocalInput = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

/**
 * Let the user choose a point in time: later today, tomorrow morning, next
 * Monday or any date. Resolves to a timestamp (ms) or null.
 */
function chooseTime(title) {
  const now = new Date();
  const at = (days, hour) => { const d = new Date(now); d.setDate(d.getDate() + days); d.setHours(hour, 0, 0, 0); return d; };
  const inHours = new Date(now.getTime() + 3 * 3600 * 1000);
  const tomorrow = at(1, 8);
  const monday = at(((8 - now.getDay()) % 7) || 7, 8);
  const presets = [[t('laterToday'), inHours], [t('tomorrowMorning'), tomorrow], [t('nextWeek'), monday]];
  return new Promise((resolve) => {
    const dlg = $('#picker');
    dlg.innerHTML = `
      <div class="modal-head">${esc(title)}</div>
      <div class="modal-body">
        ${presets.map(([label, d], i) => `<button class="preset" data-i="${i}">${icon('clock')}<span>${esc(label)}</span>
          <span class="muted">${esc(d.toLocaleString(document.documentElement.lang, { weekday: 'short', hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' }))}</span></button>`).join('')}
        <label class="field">${esc(t('chooseDate'))} <input type="datetime-local" name="custom" value="${toLocalInput(tomorrow)}" min="${toLocalInput(now)}"></label>
      </div>
      <div class="modal-foot"><button id="p-cancel">${esc(t('cancel'))}</button><button id="p-ok" class="primary">${esc(t('ok'))}</button></div>`;
    let result = null;
    dlg.querySelectorAll('.preset').forEach((b) => { b.onclick = () => { result = presets[+b.dataset.i][1].getTime(); dlg.close(); }; });
    $('#p-ok', dlg).onclick = () => {
      const v = new Date($('[name="custom"]', dlg).value).getTime();
      if (!(v > Date.now())) { toast(t('pickFuture'), true); return; }
      result = v;
      dlg.close();
    };
    $('#p-cancel', dlg).onclick = () => dlg.close();
    dlg.onclose = () => resolve(result);
    dlg.showModal();
  });
}

/* ------------------------------------------------------------------ */
/* Text helpers                                                        */
/* ------------------------------------------------------------------ */

/** Plain text as HTML paragraphs (for drafts and messages without HTML). */
const textToHtml = (text) => esc(text || '').replace(/\r?\n/g, '<br>');

/** Sanitised HTML of a received message, safe to quote in the editor. */
function safeQuoteHtml(m) {
  if (!m.html) return textToHtml(m.text);
  const doc = new DOMParser().parseFromString(DOMPurify.sanitize(m.html, {
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'img', 'video', 'audio'], FORBID_ATTR: ['style', 'class', 'id']
  }), 'text/html');
  return doc.body.innerHTML;
}

/**
 * Plain-text alternative of the editor content: quoted parts get "> "
 * prefixes, links keep their address, list items a bullet.
 */
function htmlToText(rootEl) {
  const lines = [];
  let line = '';
  const flush = () => { lines.push(line); line = ''; };
  const walk = (node, depth) => {
    for (const n of node.childNodes) {
      if (n.nodeType === Node.TEXT_NODE) { line += n.textContent.replace(/\s+/g, ' '); continue; }
      if (n.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = n.tagName;
      if (tag === 'BR') { flush(); continue; }
      const block = /^(P|DIV|BLOCKQUOTE|LI|UL|OL|H\d|PRE|TABLE|TR)$/.test(tag);
      if (block && line) flush();
      if (tag === 'LI') line += '• ';
      if (tag === 'BLOCKQUOTE') {
        const start = lines.length;
        walk(n, depth + 1);
        if (line) flush();
        for (let i = start; i < lines.length; i++) lines[i] = '> ' + lines[i];
        continue;
      }
      walk(n, depth);
      if (tag === 'A' && n.href && !n.textContent.includes(n.getAttribute('href'))) line += ` <${n.getAttribute('href')}>`;
      if (block && line) flush();
    }
  };
  walk(rootEl, 0);
  if (line) flush();
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

/* ------------------------------------------------------------------ */
/* Reply / forward drafts                                              */
/* ------------------------------------------------------------------ */

/**
 * Sender identities of an account: its own address first, then the aliases
 * from the account dialog. Each: { id, name, email, signature }.
 */
function identitiesOf(acc) {
  if (!acc) return [];
  return [
    { id: '', name: acc.name || '', email: acc.email, signature: acc.signature || '' },
    ...(acc.identities || []).map((i) => ({ id: i.id, name: i.name || acc.name || '', email: i.email, signature: i.signature || '' }))
  ];
}

/** The signature as HTML block (marked, so it can be swapped when the sender changes). */
function signatureHtml(text) {
  return text ? `<div data-ms-signature="1">-- <br>${textToHtml(text)}</div>` : '<div data-ms-signature="1"></div>';
}

function replyDraft(m, all) {
  const accountId = m.summary.accountId;
  const acc = accountById(accountId);
  const own = new Set(identitiesOf(acc).map((i) => i.email.toLowerCase()));
  // Reply from the address (alias) the message was sent to.
  const addressed = [...m.to, ...m.cc].map((a) => String(a.address || '').toLowerCase());
  const identity = identitiesOf(acc).find((i) => i.id && addressed.includes(i.email.toLowerCase()))?.id || '';
  const to = (m.replyTo.length ? m.replyTo : m.from).map(fmtAddr);
  const cc = all ? [...m.to, ...m.cc].filter((a) => !own.has(String(a.address || '').toLowerCase())).map(fmtAddr) : [];
  return {
    accountId,
    identity,
    to: to.join(', '),
    cc: cc.join(', '),
    subject: /^(re|aw|sv|vs|r|antw|ynt):/i.test(m.subject) ? m.subject : `Re: ${m.subject}`,
    html: `<p><br></p><p>${esc(t('wrote', { date: fmtLong(m.date), from: fmtAddrs(m.from) }))}</p>` +
      `<blockquote type="cite">${safeQuoteHtml(m)}</blockquote>`,
    inReplyTo: m.messageId,
    references: [...m.references, m.messageId].filter(Boolean),
    replyTo: { folder: m.summary.folder, uid: m.uid }
  };
}

function forwardDraft(m) {
  const head = [[t('subject'), m.subject], [t('date'), fmtLong(m.date)], [t('from'), fmtAddrs(m.from)], [t('to'), fmtAddrs(m.to)]]
    .map(([k, v]) => `${esc(k)}: ${esc(v)}`).join('<br>');
  return {
    accountId: m.summary.accountId,
    subject: /^(fwd?|wg|tr|vs|i):/i.test(m.subject) ? m.subject : `Fwd: ${m.subject}`,
    // data-ms-quote marks the forwarded part (see mentionsAttachment).
    html: `<p><br></p><div data-ms-quote="1"><p>-------- ${esc(t('fwdHeader'))} --------<br>${head}</p>${safeQuoteHtml(m)}</div>`
  };
}

/** Open a saved draft for editing (from the Drafts folder). */
async function editDraft(m) {
  const { accountId, folder } = m.summary;
  const attachments = m.attachments.length ? await guard(() => api.draftAttachments(accountId, folder, m.uid)) || [] : [];
  openCompose({
    accountId,
    to: fmtAddrs(m.to), cc: fmtAddrs(m.cc), bcc: fmtAddrs(m.bcc),
    subject: m.subject,
    html: m.html ? DOMPurify.sanitize(m.html, { FORBID_TAGS: ['style', 'form', 'input', 'button'] }) : textToHtml(m.text),
    inReplyTo: m.inReplyTo || undefined,
    references: m.references,
    attachments,
    draftRef: { folder, uid: m.uid }
  });
}

/* ------------------------------------------------------------------ */
/* The composer                                                        */
/* ------------------------------------------------------------------ */

/** Formatting buttons: [icon, execCommand, argument, title key] */
const FORMAT_TOOLS = [
  ['bold', 'bold', null, 'fmtBold'], ['italic', 'italic', null, 'fmtItalic'],
  ['underline', 'underline', null, 'fmtUnderline'], ['strike', 'strikeThrough', null, 'fmtStrike'], '|',
  ['listUl', 'insertUnorderedList', null, 'fmtBullets'], ['listOl', 'insertOrderedList', null, 'fmtNumbers'],
  ['quote', 'formatBlock', 'blockquote', 'fmtQuote'], '|',
  ['link', 'createLink', null, 'fmtLink'], ['clearFormat', 'removeFormat', null, 'fmtClear']
];

/**
 * Open the compose window.
 * @param {object} draft prefilled fields: accountId, to, cc, bcc, subject,
 *        html or text, inReplyTo, references, attachments, draftRef (a saved
 *        draft that is being edited), replyTo (marked as answered after sending)
 */
function openCompose(draft = {}) {
  if (!state.accounts.length) { toast(t('addAccountFirst'), true); return; }
  const dlg = $('#modal');
  if (dlg.open && dlg.dataset.kind === 'compose') { toast(t('composerOpen'), true); return; }
  const accountId = draft.accountId || state.current?.accountId || state.current?.accountIds?.[0] || state.accounts[0].id;
  const attachments = [...(draft.attachments || [])];
  dlg.dataset.kind = 'compose';
  dlg.classList.add('compose');
  dlg.innerHTML = `
    <div class="modal-head">${esc(draft.draftRef ? t('editDraft') : t('newMessage'))}</div>
    <div class="modal-body">
      <label class="field">${esc(t('from'))} <select name="from">${state.accounts.map((a) => identitiesOf(a).map((i) => {
        // value "accountId|identityId": the account sends, the identity is the sender address.
        const value = `${a.id}|${i.id}`;
        const selected = a.id === accountId && i.id === (draft.identity || '');
        return `<option value="${esc(value)}" ${selected ? 'selected' : ''}>${esc(accountLabel(a))} – ${esc(fmtAddr({ name: i.name, address: i.email }))}</option>`;
      }).join('')).join('')}</select></label>
      <label class="field">${esc(t('to'))} <input name="to" value="${esc(draft.to)}" placeholder="name@example.com, …"></label>
      <label class="field">${esc(t('cc'))} <input name="cc" value="${esc(draft.cc)}"></label>
      <label class="field">${esc(t('bcc'))} <input name="bcc" value="${esc(draft.bcc)}"></label>
      <label class="field">${esc(t('subject'))} <input name="subject" value="${esc(draft.subject)}"></label>
      <div class="compose-opts">
        <label>${icon('priorityHigh')}<select name="priority" title="${esc(t('priority'))}">
          <option value="">${esc(t('priorityNormal'))}</option>
          <option value="high" ${draft.priority === 'high' ? 'selected' : ''}>${esc(t('priorityHigh'))}</option>
          <option value="low" ${draft.priority === 'low' ? 'selected' : ''}>${esc(t('priorityLow'))}</option></select></label>
        <label class="check"><input type="checkbox" name="receipt" ${draft.receipt ? 'checked' : ''}> ${icon('receipt')}<span>${esc(t('requestReceipt'))}</span></label>
      </div>
      <div class="editor-tools">${FORMAT_TOOLS.map((x) => (x === '|' ? '<span class="sep"></span>'
        : `<button type="button" class="icon-btn" data-cmd="${x[1]}" ${x[2] ? `data-arg="${x[2]}"` : ''} title="${esc(t(x[3]))}">${icon(x[0])}</button>`)).join('')}</div>
      <div class="editor" contenteditable="true" spellcheck="true" role="textbox" aria-multiline="true"></div>
      <div class="chips" id="att-list"></div>
      <div class="drop-hint hidden">${icon('attach')}<span>${esc(t('dropToAttach'))}</span></div>
    </div>
    <div class="modal-foot">
      <button id="c-attach">${icon('attach')}<span>${esc(t('attach'))}</span></button>
      <span id="c-status" class="hint"></span><span class="spacer"></span>
      <button id="c-cancel">${esc(t('close'))}</button>
      <button id="c-later" title="${esc(t('sendLater'))}">${icon('clock')}<span>${esc(t('sendLater'))}</span></button>
      <button id="c-send" class="primary" title="Ctrl+Enter">${icon('sent')}<span>${esc(t('send'))}</span></button>
    </div>`;
  const field = (n) => $(`[name="${n}"]`, dlg);
  // The account that sends and the chosen identity (see the From list).
  const fromAcc = () => field('from').value.split('|')[0];
  const fromIdentity = () => field('from').value.split('|')[1] || '';
  const identity = () => identitiesOf(accountById(fromAcc())).find((i) => i.id === fromIdentity());
  if (!field('from').value.startsWith(`${accountId}|`)) field('from').value = `${accountId}|`;
  const editor = $('.editor', dlg);
  editor.innerHTML = draft.html || (draft.text ? textToHtml(draft.text) : '<p><br></p>');
  // Signature of the sender: below the own text, above a quote. A draft
  // that is edited again already contains it.
  if (!draft.draftRef && !editor.querySelector('[data-ms-signature]')) {
    const sig = document.createElement('div');
    sig.innerHTML = signatureHtml(identity()?.signature || '');
    const first = editor.firstElementChild;
    if (first && first.tagName === 'P' && !first.textContent.trim()) first.after(sig.firstElementChild);
    else editor.append(sig.firstElementChild);
  }
  // Another sender: swap the signature.
  field('from').addEventListener('change', () => {
    const box = editor.querySelector('[data-ms-signature]');
    if (box) box.outerHTML = signatureHtml(identity()?.signature || '');
  });
  // Completion of addresses from the address book (contacts.js).
  for (const n of ['to', 'cc', 'bcc']) attachAddressCompletion(field(n));

  /* --- Formatting toolbar --- */
  document.execCommand('defaultParagraphSeparator', false, 'p');
  dlg.querySelectorAll('[data-cmd]').forEach((b) => {
    b.onmousedown = (e) => e.preventDefault(); // keep the selection in the editor
    b.onclick = async () => {
      let arg = b.dataset.arg || null;
      if (b.dataset.cmd === 'createLink') {
        const sel = window.getSelection();
        const range = sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
        arg = await askText(t('fmtLink'), 'https://');
        if (!arg || !/^(https?:|mailto:)/i.test(arg)) return;
        editor.focus();
        if (range) { sel.removeAllRanges(); sel.addRange(range); }
      }
      editor.focus();
      document.execCommand(b.dataset.cmd, false, arg);
      changed();
    };
  });
  // Pasted content: keep simple formatting, drop scripts, styles and images.
  editor.addEventListener('paste', (e) => {
    const html = e.clipboardData.getData('text/html');
    if (!html) return;
    e.preventDefault();
    document.execCommand('insertHTML', false, DOMPurify.sanitize(html, {
      FORBID_TAGS: ['style', 'img', 'form', 'input', 'button', 'meta'], FORBID_ATTR: ['style', 'class', 'id']
    }));
  });

  /* --- Attachments: button and drag & drop --- */
  const renderAtt = () => {
    $('#att-list', dlg).innerHTML = attachments.map((a, i) =>
      `<span class="chip">${icon('attach')}${esc(a.name)} (${esc(fmtSize(a.size))})
        <button class="chip-remove" data-i="${i}" title="${esc(t('remove'))}">${icon('close')}</button></span>`).join('');
    dlg.querySelectorAll('.chip-remove').forEach((x) => { x.onclick = () => { attachments.splice(+x.dataset.i, 1); renderAtt(); changed(); }; });
  };
  const addFiles = (files) => { if (files?.length) { attachments.push(...files); renderAtt(); changed(); } };
  $('#c-attach', dlg).onclick = async () => addFiles(await guard(api.pickFiles));
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  let dragDepth = 0;
  dlg.addEventListener('dragenter', (e) => { if (hasFiles(e)) { dragDepth++; $('.drop-hint', dlg).classList.remove('hidden'); } });
  dlg.addEventListener('dragleave', (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; $('.drop-hint', dlg).classList.add('hidden'); } });
  dlg.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  // Capture phase: files must not be inserted into the editor as images.
  dlg.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepth = 0;
    $('.drop-hint', dlg).classList.add('hidden');
    addFiles(await guard(() => api.droppedFiles(e.dataTransfer.files)));
  }, true);
  renderAtt();

  /* --- Collect the message --- */
  const collect = () => {
    const html = DOMPurify.sanitize(editor.innerHTML, { FORBID_TAGS: ['style', 'form', 'input', 'button'] });
    return {
      to: field('to').value.trim(), cc: field('cc').value.trim(), bcc: field('bcc').value.trim(),
      subject: field('subject').value,
      html: `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>${html}</body></html>`,
      text: htmlToText(editor),
      inReplyTo: draft.inReplyTo, references: draft.references,
      replyTo: draft.replyTo,
      identity: fromIdentity(),
      priority: field('priority').value,
      receipt: field('receipt').checked,
      attachments: attachments.map((a) => ({ path: a.path, name: a.name }))
    };
  };
  // Empty: nothing typed (the inserted signature does not count).
  const ownText = () => { const c = editor.cloneNode(true); c.querySelectorAll('[data-ms-signature]').forEach((n) => n.remove()); return c.textContent.trim(); };
  const isEmpty = () => !field('to').value.trim() && !field('subject').value.trim() && !ownText() && !attachments.length;

  /* --- Automatic drafts --- */
  // The draft is saved a few seconds after the last change. Saves run one
  // after the other; each new version replaces the previous one.
  let saved = draft.draftRef ? { accountId, ...draft.draftRef } : null;
  let dirty = false;
  let autosave = true;
  let saveTimer = null;
  let chain = Promise.resolve();
  const status = (text) => { $('#c-status', dlg).textContent = text; };
  const saveDraftNow = () => {
    clearTimeout(saveTimer);
    if (!dirty || !autosave) return chain;
    dirty = false;
    chain = chain.then(async () => {
      const acc = fromAcc();
      const previous = saved && saved.accountId === acc ? saved : null;
      if (saved && saved.accountId !== acc) await api.deleteDraft(saved.accountId, saved).catch(() => {});
      try {
        const ref = await api.saveDraft(acc, collect(), previous);
        saved = { accountId: acc, ...ref };
        status(t('draftSaved', { time: new Date().toLocaleTimeString(document.documentElement.lang, { hour: '2-digit', minute: '2-digit' }) }));
      } catch (err) {
        if (err.code === 'NO_DRAFTS') { autosave = false; return; }
        dirty = true;
        status(t('draftFailed'));
      }
    });
    return chain;
  };
  const changed = () => {
    dirty = true;
    clearTimeout(saveTimer);
    if (autosave) saveTimer = setTimeout(saveDraftNow, 4000);
  };
  dlg.querySelectorAll('input, select').forEach((el) => el.addEventListener('input', changed));
  field('from').addEventListener('change', changed);
  editor.addEventListener('input', changed);

  /** Close the window; `discard` deletes the saved draft. */
  const finish = async (discard) => {
    clearTimeout(saveTimer);
    autosave = false;
    await chain;
    if (discard && saved) await api.deleteDraft(saved.accountId, saved).catch(() => {});
    dlg.close();
    if (saved || discard) refreshCurrentDraftsView();
  };

  /* --- Buttons --- */
  $('#c-cancel', dlg).onclick = async () => {
    if (isEmpty()) return finish(true);
    if (!dirty && saved) return finish(false);
    // OK = keep as draft, Cancel = discard
    if (confirm(t('keepDraft'))) { autosave = true; dirty = true; await saveDraftNow(); return finish(false); }
    return finish(true);
  };
  dlg.oncancel = (e) => { e.preventDefault(); $('#c-cancel', dlg).click(); }; // Esc key

  /** Recipients present and - if an attachment is mentioned - attached? */
  const validate = async () => {
    if (!field('to').value.trim() && !field('cc').value.trim() && !field('bcc').value.trim()) { toast(t('needRecipient'), true); return false; }
    if (!attachments.length && mentionsAttachment(editor, field('subject').value)) {
      const choice = await askForgottenAttachment();
      if (choice === 'attach') $('#c-attach', dlg).click();
      return choice === 'send';
    }
    return true;
  };
  let sending = false;
  const send = async () => {
    if (sending) return;
    sending = true;
    const go = await validate().finally(() => { sending = false; });
    if (!go) return;
    const btn = $('#c-send', dlg);
    btn.disabled = true;
    $('span', btn).textContent = t('sending');
    clearTimeout(saveTimer);
    autosave = false;
    await chain;
    const acc = fromAcc();
    const message = collect();
    if (saved) {
      if (saved.accountId === acc) message.draft = { folder: saved.folder, uid: saved.uid };
      else await api.deleteDraft(saved.accountId, saved).catch(() => {});
    }
    const ok = await guard(() => api.send(acc, message).then(() => true));
    if (ok) {
      saved = null;
      dlg.close();
      toast(t('messageSent'));
      refreshCurrentDraftsView();
    } else {
      autosave = true;
      btn.disabled = false;
      $('span', btn).textContent = t('send');
    }
  };
  $('#c-send', dlg).onclick = send;
  $('#c-later', dlg).onclick = async () => {
    if (!(await validate())) return;
    const at = await chooseTime(t('sendLater'));
    if (!at) return;
    const acc = fromAcc();
    const ok = await guard(() => api.scheduleSend(acc, collect(), at).then(() => true));
    if (!ok) return;
    // The scheduled copy is kept by MailSpace; the draft is no longer needed.
    await finish(true);
    toast(t('scheduledFor', { time: fmtLong(new Date(at).toISOString()) }));
    loadScheduled();
  };
  dlg.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); }
  });
  // #modal is shared with other dialogs: remove everything set up here.
  dlg.onclose = () => { delete dlg.dataset.kind; dlg.classList.remove('compose'); dlg.oncancel = null; dlg.onclose = null; };

  dlg.showModal();
  if (draft.to || draft.draftRef) {
    editor.focus();
    // Cursor at the very beginning (above the quote).
    const range = document.createRange();
    range.setStart(editor, 0);
    range.collapse(true);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
  } else {
    field('to').focus();
  }
}

/** Reload the list when it shows a Drafts folder (a draft was added or removed). */
function refreshCurrentDraftsView() {
  if (state.current?.role === 'drafts') loadMessages();
}
