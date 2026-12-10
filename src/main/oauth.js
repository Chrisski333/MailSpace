'use strict';
/**
 * OAuth2 sign-in for Google (Gmail) and Microsoft (Outlook.com, Exchange
 * Online / Microsoft 365).
 *
 * Uses the "Authorization Code + PKCE" flow for native apps (RFC 8252):
 *  1. A temporary HTTP server is started on the loopback interface with a
 *     random port (IPv4 and IPv6, because "localhost" may resolve to either).
 *  2. The provider's login page is opened in the user's default browser.
 *  3. The provider redirects back to the loopback server with a code.
 *  4. The code is exchanged for an access token and a refresh token.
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
 *    path. Microsoft ignores the port for loopback URIs but compares the
 *    path, so the redirect must be exactly "http://localhost:<port>".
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
const { shell } = require('electron');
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
    const err = new Error(`No OAuth2 client ID configured for ${provider === 'google' ? 'Google' : 'Microsoft'}.`);
    err.code = 'NO_CLIENT_ID';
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

/**
 * Run the interactive browser sign-in.
 * @param {'google'|'microsoft'} provider
 * @param {string} [loginHint] e-mail address to pre-fill
 * @param {string} [api] 'graph' to request Microsoft Graph permissions
 * @returns {Promise<{refreshToken:string, accessToken:string, expires:number, email:string}>}
 *          `email` is the address of the account chosen in the browser.
 */
async function signIn(provider, loginHint, api = '') {
  const client = clientFor(provider);
  const ep = ENDPOINTS[provider];
  const scope = scopeFor(provider, api);
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));

  let finish;
  const done = new Promise((resolve, reject) => { finish = { resolve, reject }; });
  let redirectUri = '';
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
      if (url.searchParams.get('state') !== state) throw new Error('Invalid OAuth state');
      if (url.searchParams.get('error')) {
        throw new Error(url.searchParams.get('error_description') || url.searchParams.get('error'));
      }
      const tokens = await tokenRequest(provider, {
        client_id: client.id,
        ...(client.secret ? { client_secret: client.secret } : {}),
        grant_type: 'authorization_code',
        code: url.searchParams.get('code'),
        redirect_uri: redirectUri,
        code_verifier: verifier,
        scope
      });
      if (!tokens.refresh_token) throw new Error('The provider did not return a refresh token.');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(resultPage(true));
      finish.resolve({
        refreshToken: tokens.refresh_token,
        accessToken: tokens.access_token,
        expires: Date.now() + (tokens.expires_in - 60) * 1000,
        email: emailFromIdToken(tokens.id_token)
      });
    } catch (err) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(resultPage(false, err.message));
      finish.reject(err);
    }
  });

  redirectUri = `http://${ep.redirectHost}:${loop.port}`;
  const params = new URLSearchParams({
    client_id: client.id,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    ...(loginHint ? { login_hint: loginHint } : {}),
    ...(provider === 'google' ? { access_type: 'offline', prompt: 'consent' } : { prompt: 'select_account' })
  });
  shell.openExternal(`${ep.auth}?${params}`);

  // Abort if the user does not finish within five minutes.
  const timeout = setTimeout(() => finish.reject(new Error('Sign-in timed out')), 5 * 60 * 1000);
  try {
    return await done;
  } finally {
    clearTimeout(timeout);
    loop.close();
  }
}

/** In-memory cache of access tokens, keyed by account id. */
const accessTokens = new Map();

/** Forget a cached access token (e.g. after the server rejected it). */
function invalidate(accountId) { accessTokens.delete(accountId); }

/**
 * Return a valid access token for an OAuth2 account, refreshing it with the
 * stored refresh token when necessary.
 * @param {object} account full account (with decrypted `secret`)
 */
async function getAccessToken(account) {
  const cached = accessTokens.get(account.id);
  if (cached && cached.expires > Date.now()) return cached.token;
  let refreshToken;
  try { ({ refreshToken } = JSON.parse(account.secret || '{}')); } catch { /* stored value is not JSON */ }
  if (!refreshToken) {
    const err = new Error('This account is not signed in. Please sign in again.');
    err.code = 'REAUTH';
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

module.exports = { signIn, getAccessToken, invalidate, emailFromIdToken, resolveClient, builtInClients, scopeFor, ENDPOINTS, FORMATS };
