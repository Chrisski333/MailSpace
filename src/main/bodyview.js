'use strict';
/**
 * Message bodies for the reading pane, served through an own protocol.
 *
 * Why not `srcdoc`? An iframe whose document comes from `srcdoc` (and
 * also from a `data:` or `blob:` URL) inherits the Content-Security-Policy
 * of the page that contains it. MailSpace's pages allow images only from
 * the app itself (`img-src 'self' data:`), so "Load images" could never
 * load an image from the web: the browser blocked every remote image
 * whatever the message's own policy said.
 *
 * A document loaded from a real URL gets its own policy instead. The
 * renderer therefore hands the finished, sanitised document to the main
 * process (IPC "view:body"), receives a one-off address
 * `mailspace-view://body/<random id>` and points the (still sandboxed,
 * script-free) iframe at it. The response carries a Content-Security-Policy
 * header that allows remote images only when the user asked for them; the
 * document's own <meta> policy (render.js) applies on top of it.
 *
 * Addresses are random UUIDs, kept for the few latest messages of each
 * window only, and forgotten when the window closes.
 */
const crypto = require('node:crypto');

const SCHEME = 'mailspace-view';
/** Documents kept per window (the iframe may be reloaded by Chromium, e.g. on zoom). */
const KEEP_PER_WINDOW = 6;

/** id -> { html, remote, owner } in insertion order. */
const docs = new Map();
/** webContents id -> ids of its documents, oldest first. */
const byOwner = new Map();

/**
 * Policy for a message body: no scripts, no plugins, no forms, no
 * connections; images and style sheets from the web only when allowed.
 */
function policy(remote) {
  return [
    "default-src 'none'",
    `img-src data: ${remote ? 'https: http:' : ''}`.trim(),
    `style-src 'unsafe-inline'${remote ? ' https:' : ''}`,
    'font-src data:',
    "form-action 'none'",
    "base-uri 'none'"
  ].join('; ');
}

/**
 * Must be called before the app is ready: the scheme behaves like https
 * (standard URL syntax, secure context), so Chromium handles it like a web page.
 */
function registerScheme(protocol) {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true } }]);
}

/** Answer requests for mailspace-view:// addresses (after app ready). */
function install(protocol) {
  protocol.handle(SCHEME, (request) => {
    let id = '';
    try { id = new URL(request.url).pathname.replace(/^\/+/, ''); } catch { /* bad URL */ }
    const doc = docs.get(id);
    if (!doc) return new Response('', { status: 404 });
    return new Response(doc.html, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': policy(doc.remote),
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'cache-control': 'no-store'
      }
    });
  });
}

/** Forget every document of a window. */
function forget(ownerId) {
  for (const id of byOwner.get(ownerId) || []) docs.delete(id);
  byOwner.delete(ownerId);
}

/**
 * Store a document for a window and return its address.
 * @param {Electron.WebContents} owner the window's webContents
 * @param {string} html complete document (render.js → MailRender.body)
 * @param {boolean} remote load remote images and style sheets
 */
function add(owner, html, remote) {
  const id = crypto.randomUUID();
  docs.set(id, { html: String(html), remote: !!remote });
  let list = byOwner.get(owner.id);
  if (!list) {
    list = [];
    byOwner.set(owner.id, list);
    const ownerId = owner.id;
    owner.once('destroyed', () => forget(ownerId));
  }
  list.push(id);
  while (list.length > KEEP_PER_WINDOW) docs.delete(list.shift());
  return `${SCHEME}://body/${id}`;
}

module.exports = { SCHEME, registerScheme, install, add, policy, forget, _docs: docs };
