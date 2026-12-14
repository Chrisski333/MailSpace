'use strict';
/**
 * OAuth2 sign-in for Google (Gmail) and Microsoft (Outlook.com, Exchange
 * Online / Microsoft 365).
 *
 * Uses the "Authorization Code + PKCE" flow for native apps (RFC 8252):
 *  1. The provider's login page is shown:
 *     - Microsoft: in a MailSpace window with a fresh session; the redirect
 *       to "http://localhost" is intercepted inside that window (see
 *       windowRedirect for why the default browser is no longer used).
 *     - Google: in the user's default browser (Google blocks embedded
 *       windows); a temporary HTTP server on the loopback interface with a
 *       random port (IPv4 and IPv6) receives the redirect.
 *  2. The provider redirects back with a code.
 *  3. The code is exchanged for an access token and a refresh token.
 *
 * The refresh token is stored encrypted (see store.js); access tokens are only
 * held in memory.
 *
 * Client ids are never part of the source code or the repository. They are
 * looked up in this order:
 *  1. the program settings (users may register their own application),
 *  2. environment variables (MAILSPACE_MS_CLIENT_ID, MAILSPACE_GOOGLE_CLIENT_ID,
 *     MAILSPACE_GOOGLE_CLIENT_SECRET),
 *  3. build-config.json next to this file. It is written only by the release
 *     workflow from GitHub repository variables/secrets and is listed in
 *     .gitignore, so official builds work without any setup while the
 *     public repository contains no ids.
 * Desktop applications are "public clients": their id can always be read
 * from the installed program, so it is not a secret. What protects the
 * sign-in is PKCE (a one-time secret per sign-in), the loopback redirect
 * and the user's consent in the provider's own login page. Microsoft needs
 * no client secret at all; Google's "secret" for desktop apps is documented
 * by Google as not confidential.
 *
 * Every id is checked for the provider's format before use, so a damaged or
 * manipulated configuration cannot redirect the sign-in.
 *
 * Microsoft specifics (these caused Outlook sign-ins to fail in 1.1.0):
 *  - The redirect URI registered in Entra ID is "http://localhost" without a
 *    path. Microsoft compares scheme, host and path (not the port), so the
 *    sign-in window uses exactly "http://localhost".
 *  - The `scope` parameter must be sent on every token request. Without it,
 *    a refresh returns a token for Microsoft Graph instead of Outlook, and the
 *    IMAP/SMTP servers reject it with "AUTHENTICATE failed".
 *  - The token must be requested for the outlook.office.com resource. Only the
 *    OpenID Connect scopes "openid email" are added (allowed alongside one
 *    resource); they return an ID token that names the account the user
 *    actually chose in the browser.
 *  - XOAUTH2 must use exactly that address as user name. If the user types
 *    one address but picks another account in the browser, Outlook.com
 *    answers "User is authenticated but not connected" - so the address from
 *    the ID token is returned and stored as the account's user name.
 */
const http = require('node:http');
const crypto = require('node:crypto');
// BrowserWindow and session are only used by the Microsoft sign-in window.
const { shell, BrowserWindow, session } = require('electron');
const store = require('./store');

/** Endpoint and scope definitions of the supported identity providers. */
const ENDPOINTS = {
  google: {
    auth: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    scope: 'https://mail.google.com/ openid email',
    redirectHost: '127.0.0.1'
  },
  microsoft: {
    // "common" accepts personal Microsoft accounts (Outlook.com, Hotmail,
    // Live) as well as work/school accounts (Microsoft 365 / Exchange Online).
    auth: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    scope: 'https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access openid email',
    // Microsoft Graph (account option "Microsoft Graph API" instead of IMAP).
    // A token is issued for one resource only, hence a separate scope set.
    graphScope: 'https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send offline_access openid email',
    redirectHost: 'localhost'
  }
};

/** Scopes for an account: Microsoft accounts using Graph need other ones. */
function scopeFor(provider, api) {
  return provider === 'microsoft' && api === 'graph' ? ENDPOINTS.microsoft.graphScope : ENDPOINTS[provider].scope;
}

/** Expected formats of client ids. */
const FORMATS = {
  microsoft: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  google: /^[\w-]+\.apps\.googleusercontent\.com$/
};

/** Client ids built into release builds (see file comment), or {}. */
function buildConfig() {
  try { return require('./build-config.json'); } catch { return {}; }
}

/**
 * Find the client registration of a provider and where it came from.
 * @returns {{id:string, secret:string, source:'settings'|'env'|'build'|''}}
 */
function resolveClient(provider) {
  const o = store.getSettings().oauth || {};
  const b = buildConfig();
  const candidates = provider === 'google'
    ? [['settings', o.googleClientId, o.googleClientSecret],
       ['env', process.env.MAILSPACE_GOOGLE_CLIENT_ID, process.env.MAILSPACE_GOOGLE_CLIENT_SECRET],
       ['build', b.googleClientId, b.googleClientSecret]]
    : [['settings', o.microsoftClientId, ''],
       ['env', process.env.MAILSPACE_MS_CLIENT_ID, ''],
       ['build', b.microsoftClientId, '']];
  for (const [source, id, secret] of candidates) {
    const clean = String(id || '').trim();
    if (clean && FORMATS[provider].test(clean)) return { id: clean, secret: String(secret || '').trim(), source };
  }
  return { id: '', secret: '', source: '' };
}

/** Which providers can be used without entering an own client id. */
function builtInClients() {
  const b = buildConfig();
  const valid = (p, id) => FORMATS[p].test(String(id || '').trim());
  return {
    microsoft: valid('microsoft', process.env.MAILSPACE_MS_CLIENT_ID) || valid('microsoft', b.microsoftClientId),
    google: valid('google', process.env.MAILSPACE_GOOGLE_CLIENT_ID) || valid('google', b.googleClientId)
  };
}

/** Client registration of a provider; throws NO_CLIENT_ID when none is usable. */
function clientFor(provider) {
  const client = resolveClient(provider);
  if (!client.id) {
    const name = provider === 'google' ? 'Google' : 'Microsoft';
    const err = new Error(`No OAuth2 client ID configured for ${name}.`);
    err.code = 'NO_CLIENT_ID';
    err.vars = { provider: name };
    throw err;
  }
  return client;
}

/** Base64url encoding without padding, as required by PKCE. */
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/**
 * POST a form to a token endpoint and return the parsed JSON.
 * Error responses are turned into readable messages; Microsoft's AADSTS
 * codes are kept because they identify the exact configuration problem.
 */
async function tokenRequest(provider, params) {
  const res = await fetch(ENDPOINTS[provider].token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params)
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(json.error_description?.split('\r\n')[0] || json.error || `Token request failed (${res.status})`);
    err.code = json.error === 'invalid_grant' ? 'REAUTH' : 'TOKEN';
    throw err;
  }
  return json;
}

/**
 * Read the signed-in address from an OpenID Connect ID token. The token comes
 * directly from the provider's token endpoint over HTTPS, so its payload is
 * only decoded, not verified. Returns '' when no address is contained.
 */
function emailFromIdToken(idToken) {
  try {
    const payload = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8'));
    return String(payload.email || payload.preferred_username || '').toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Start a loopback HTTP server on IPv4 and, if available, IPv6 with the same
 * port. Browsers resolve "localhost" to ::1 or 127.0.0.1 depending on the OS.
 */
async function startLoopback(handler) {
  const v4 = http.createServer(handler);
  await new Promise((res, rej) => { v4.once('error', rej); v4.listen(0, '127.0.0.1', res); });
  const port = v4.address().port;
  const servers = [v4];
  try {
    const v6 = http.createServer(handler);
    await new Promise((res, rej) => { v6.once('error', rej); v6.listen(port, '::1', res); });
    servers.push(v6);
  } catch { /* no IPv6 loopback on this system - IPv4 is enough */ }
  return { port, close: () => servers.forEach((s) => s.close()) };
}

/** Small HTML page shown in the browser after the redirect. */
const resultPage = (ok, detail = '') => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>MailSpace</title></head>
  <body style="font-family:system-ui,sans-serif;text-align:center;padding-top:4em;color:#14213d">
  <h2 style="color:${ok ? '#0066cc' : '#c62828'}">${ok ? 'Sign-in successful' : 'Sign-in failed'}</h2>
  <p>${detail.replace(/[<>&]/g, '')}</p><p>You can close this window and return to MailSpace.</p></body></html>`;

/** Error for a sign-in the user aborted (window closed, timeout). */
function cancelled(message) {
  const err = new Error(message);
  err.code = 'SIGNIN_CANCELLED';
  return err;
}

/** Parse the redirect URL and return the authorization code (or throw). */
function codeFromRedirect(url, state) {
  if (url.searchParams.get('state') !== state) throw new Error('Invalid OAuth state');
  if (url.searchParams.get('error')) {
    throw new Error(url.searchParams.get('error_description') || url.searchParams.get('error'));
  }
  const code = url.searchParams.get('code');
  if (!code) throw Object.assign(new Error('The provider returned no authorization code.'), { code: 'NO_AUTH_CODE' });
  return code;
}

/** True when `url` is the redirect URI (same origin and path, any query). */
function isRedirect(url, redirectUri) {
  try {
    const a = new URL(url);
    const b = new URL(redirectUri);
    return a.origin === b.origin && a.pathname === b.pathname;
  } catch {
    return false;
  }
}

/**
 * Microsoft: show the login page in a MailSpace window and catch the
 * redirect to "http://localhost" before it is loaded.
 *
 * Why not the default browser (as up to 2.0.0)? Users reported a blank page
 * reading only "Bad Request" at the end of the Outlook.com sign-in. Our
 * loopback server never answers like that; the page comes from outside:
 * typically Microsoft's own front end rejecting the request because the
 * browser sends too many accumulated login.live.com/login.microsoftonline.com
 * cookies, or a proxy / security software intercepting "localhost". An own
 * window with a fresh, in-memory session avoids both, needs no listening
 * port at all and is what Thunderbird does as well.
 *
 * The window has no preload, no Node.js and runs sandboxed; it only shows
 * Microsoft's pages. The redirect is intercepted three ways (whichever fires
 * first wins): the network request itself, a server redirect and a
 * navigation.
 *
 * @returns {Promise<URL>} the redirect URL containing code and state
 */
function windowRedirect(authUrl, redirectUri, parent, title) {
  return new Promise((resolve, reject) => {
    // A unique partition without "persist:" lives only in memory, so every
    // sign-in starts without old cookies and leaves nothing behind.
    const ses = session.fromPartition(`mailspace-oauth-${crypto.randomUUID()}`);
    const win = new BrowserWindow({
      width: 520,
      height: 720,
      title,
      parent: parent || undefined,
      modal: false,
      autoHideMenuBar: true,
      show: false,
      webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false }
    });
    let settled = false;
    const finish = (url) => {
      if (settled) return;
      settled = true;
      resolve(new URL(url));
      // Close after the current event has been handled.
      setImmediate(() => { if (!win.isDestroyed()) win.destroy(); });
    };

    // 1. The request to the redirect URI is cancelled and evaluated.
    ses.webRequest.onBeforeRequest((details, callback) => {
      if (isRedirect(details.url, redirectUri)) {
        callback({ cancel: true });
        finish(details.url);
      } else {
        callback({});
      }
    });
    // 2./3. Electron passes the URL as event property (current versions) or
    // as second argument (older ones).
    const check = (event, legacyUrl) => {
      const url = event?.url || legacyUrl;
      if (url && isRedirect(url, redirectUri)) {
        event.preventDefault();
        finish(url);
      }
    };
    win.webContents.on('will-redirect', check);
    win.webContents.on('will-navigate', check);
    // Help links ("Terms of use", "Privacy") open in the normal browser.
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https:\/\//.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    // Diagnostics. Every page and redirect of the sign-in is recorded as
    // "METHOD STATUS host/path ?parameter names". Parameter VALUES are
    // dropped (they contain codes, the e-mail address of login_hint, ...),
    // except Microsoft's error fields, which explain a failure. When a page
    // fails (HTTP status >= 400 or a network error), the sign-in stops at
    // once with an error that carries this trail and the page text, so the
    // user can pass it on (see main.js, "accounts:oauth").
    const trail = [];
    const KEEP = new Set(['error', 'error_description', 'error_codes', 'error_subcode', 'suberror']);
    const where = (url) => { try { const u = new URL(url); return `${u.host}${u.pathname}`; } catch { return ''; } };
    const describe = (url) => {
      try {
        const u = new URL(url);
        const params = [...u.searchParams.keys()].map((k) => (KEEP.has(k) ? `${k}=${u.searchParams.get(k)}` : k));
        return `${u.host}${u.pathname}${params.length ? ` ?${params.join('&')}` : ''}`;
      } catch { return ''; }
    };
    const note = (line) => { trail.push(line); if (trail.length > 40) trail.shift(); };
    let failure = null;
    const fail = async (summary) => {
      if (settled || failure) return;
      failure = summary;
      // Read the visible text of the error page (e.g. "Bad Request").
      let text = '';
      try {
        text = String(await win.webContents.executeJavaScript('document.body ? document.body.innerText : ""', true));
      } catch { /* page gone */ }
      if (settled) return;
      settled = true;
      const err = new Error(summary);
      err.code = 'SIGNIN_PAGE_ERROR';
      err.detail = [`Page: ${summary}`, `Page text: ${text.replace(/\s+/g, ' ').trim().slice(0, 300) || '-'}`,
        'Steps:', ...trail.map((l) => `  ${l}`)].join('\n');
      reject(err);
      if (!win.isDestroyed()) win.destroy();
    };
    ses.webRequest.onBeforeRedirect((details) => {
      if (details.resourceType !== 'mainFrame') return;
      note(`${details.method} ${details.statusCode} ${describe(details.url)} -> ${describe(details.redirectURL)}`);
    });
    ses.webRequest.onCompleted((details) => {
      if (details.resourceType !== 'mainFrame') return;
      note(`${details.method} ${details.statusCode} ${describe(details.url)}`);
      if (details.statusCode >= 400) {
        // Wait until the page is rendered, then read its text.
        const summary = `HTTP ${details.statusCode} – ${where(details.url)}`;
        win.webContents.once('did-stop-loading', () => fail(summary));
        setTimeout(() => fail(summary), 3000); // in case loading never stops
      }
    });
    win.webContents.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
      // -3 (ERR_ABORTED) is the cancelled redirect itself.
      if (!isMainFrame || code === -3) return;
      note(`FAILED ${description} ${describe(url)}`);
      fail(`${description} – ${where(url)}`);
    });
    // The title bar shows which server the page comes from, like the
    // address bar of a browser.
    win.webContents.on('page-title-updated', (event, pageTitle) => {
      event.preventDefault();
      const host = where(win.webContents.getURL()).split('/')[0];
      win.setTitle(`${pageTitle || title}${host ? ` – ${host}` : ''}`);
    });
    win.once('ready-to-show', () => win.show());
    win.on('closed', () => {
      if (settled) return;
      settled = true;
      reject(cancelled('The sign-in window was closed.'));
    });
    win.loadURL(authUrl).catch(() => { /* aborted by the redirect interception */ });
  });
}

/**
 * Google: open the login page in the default browser and receive the
 * redirect on a loopback server (RFC 8252). Google refuses sign-ins in
 * embedded browser windows ("disallowed_useragent"), so it needs this way.
 *
 * @param {(redirectUri:string) => string} makeAuthUrl builds the URL once
 *        the port is known
 * @param {(url:URL) => Promise<void>} onRedirect exchanges the code; the
 *        browser shows success or the error message afterwards
 */
async function loopbackRedirect(host, makeAuthUrl, onRedirect) {
  let finish;
  const done = new Promise((resolve, reject) => { finish = { resolve, reject }; });
  let handled = false;
  const loop = await startLoopback(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    // The redirect arrives at "/"; ignore other requests such as /favicon.ico.
    if (url.pathname !== '/' || handled || (!url.searchParams.has('code') && !url.searchParams.has('error'))) {
      res.writeHead(404).end();
      return;
    }
    handled = true;
    try {
      const result = await onRedirect(url);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(resultPage(true));
      finish.resolve(result);
    } catch (err) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(resultPage(false, err.message));
      finish.reject(err);
    }
  });
  shell.openExternal(makeAuthUrl(`http://${host}:${loop.port}`));
  // Abort if the user does not finish within five minutes.
  const timeout = setTimeout(() => finish.reject(cancelled('Sign-in timed out')), 5 * 60 * 1000);
  try {
    return await done;
  } finally {
    clearTimeout(timeout);
    loop.close();
  }
}

/**
 * Run the interactive sign-in.
 * @param {'google'|'microsoft'} provider
 * @param {string} [loginHint] e-mail address to pre-fill
 * @param {string} [api] 'graph' to request Microsoft Graph permissions
 * @param {object} [options]
 * @param {Electron.BrowserWindow} [options.parent] window that owns the
 *        Microsoft sign-in window
 * @param {string} [options.title] title of that window
 * @param {string} [options.scope] other permissions than the mail access:
 *        a one-time sign-in that only needs an access token (e.g. reading
 *        the account's contacts, see contacts-sources.js); no refresh
 *        token is required or kept
 * @param {boolean} [options.keep] with `scope`: a lasting sign-in that does
 *        return a refresh token (e.g. OneDrive or Google Drive for large
 *        attachments, see filelink.js)
 * @returns {Promise<{refreshToken:string, accessToken:string, expires:number, email:string}>}
 *          `email` is the address of the account chosen in the browser.
 */
async function signIn(provider, loginHint, api = '', options = {}) {
  const client = clientFor(provider);
  const ep = ENDPOINTS[provider];
  const scope = options.scope || scopeFor(provider, api);
  const oneTime = !!options.scope && !options.keep;
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));

  const authUrl = (redirectUri) => `${ep.auth}?${new URLSearchParams({
    client_id: client.id,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    ...(loginHint ? { login_hint: loginHint } : {}),
    ...(provider === 'google'
      ? (oneTime ? { prompt: 'consent' } : { access_type: 'offline', prompt: 'consent' })
      : { prompt: 'select_account' })
  })}`;

  const exchange = async (url, redirectUri) => {
    const tokens = await tokenRequest(provider, {
      client_id: client.id,
      ...(client.secret ? { client_secret: client.secret } : {}),
      grant_type: 'authorization_code',
      code: codeFromRedirect(url, state),
      redirect_uri: redirectUri,
      code_verifier: verifier,
      scope
    });
    if (!tokens.refresh_token && !oneTime) throw Object.assign(new Error('The provider did not return a refresh token.'), { code: 'NO_REFRESH_TOKEN' });
    return {
      refreshToken: oneTime ? '' : tokens.refresh_token,
      accessToken: tokens.access_token,
      expires: Date.now() + (tokens.expires_in - 60) * 1000,
      email: emailFromIdToken(tokens.id_token)
    };
  };

  if (provider === 'microsoft') {
    // Exactly the URI registered in Entra ID; nothing listens on it, the
    // window catches the redirect before it is sent.
    const redirectUri = 'http://localhost';
    const url = await windowRedirect(authUrl(redirectUri), redirectUri, options.parent, options.title || 'Microsoft');
    return exchange(url, redirectUri);
  }
  let redirectUri = '';
  return loopbackRedirect(ep.redirectHost,
    (uri) => { redirectUri = uri; return authUrl(uri); },
    (url) => exchange(url, redirectUri));
}

/**
 * New access token from a refresh token for other permissions than the
 * mail access (filelink.js keeps such tokens of its own).
 * @returns {Promise<{accessToken: string, refreshToken: string, expires: number}>}
 *          refreshToken is the new one when the provider rotated it, else the old one
 */
async function refreshWith(provider, refreshToken, scope) {
  const client = clientFor(provider);
  const tokens = await tokenRequest(provider, {
    client_id: client.id,
    ...(client.secret ? { client_secret: client.secret } : {}),
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    scope
  });
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || refreshToken,
    expires: Date.now() + (tokens.expires_in - 60) * 1000
  };
}

/** In-memory cache of access tokens, keyed by account id. */
const accessTokens = new Map();

/** Forget a cached access token (e.g. after the server rejected it). */
function invalidate(accountId) { accessTokens.delete(accountId); }

/** Token refreshes in progress, so that parallel requests share one. */
const refreshing = new Map();

/**
 * Return a valid access token for an OAuth2 account, refreshing it with the
 * stored refresh token when necessary.
 * @param {object} account full account (with decrypted `secret`)
 */
async function getAccessToken(account) {
  const cached = accessTokens.get(account.id);
  if (cached && cached.expires > Date.now()) return cached.token;
  if (!refreshing.has(account.id)) {
    refreshing.set(account.id, refreshAccessToken(account).finally(() => refreshing.delete(account.id)));
  }
  return refreshing.get(account.id);
}

/** Get a new access token with the stored refresh token. */
async function refreshAccessToken(account) {
  let refreshToken;
  try { ({ refreshToken } = JSON.parse(account.secret || '{}')); } catch { /* stored value is not JSON */ }
  if (!refreshToken) {
    const err = new Error('This account is not signed in. Please sign in again.');
    err.code = 'REAUTH';
    err.vars = { email: account.email || '', detail: '' };
    throw err;
  }
  const client = clientFor(account.oauthProvider);
  const tokens = await tokenRequest(account.oauthProvider, {
    client_id: client.id,
    ...(client.secret ? { client_secret: client.secret } : {}),
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    // Required for Microsoft: otherwise the token is issued for Graph.
    scope: scopeFor(account.oauthProvider, account.api)
  });
  // Microsoft rotates refresh tokens; persist the new one.
  if (tokens.refresh_token && tokens.refresh_token !== refreshToken) {
    store.saveAccount({ id: account.id, secret: JSON.stringify({ refreshToken: tokens.refresh_token }) });
  }
  accessTokens.set(account.id, { token: tokens.access_token, expires: Date.now() + (tokens.expires_in - 60) * 1000 });
  return tokens.access_token;
}

module.exports = { signIn, refreshWith, getAccessToken, invalidate, resolveClient, builtInClients, scopeFor, ENDPOINTS, FORMATS };
