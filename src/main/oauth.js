'use strict';
/**
 * OAuth2 sign-in for Google (Gmail) and Microsoft (Outlook.com, Exchange
 * Online / Microsoft 365).
 *
 * Uses the "Authorization Code + PKCE" flow for native apps (RFC 8252):
 *  1. A temporary HTTP server is started on 127.0.0.1 with a random port.
 *  2. The provider's login page is opened in the user's default browser.
 *  3. The provider redirects back to the loopback server with a code.
 *  4. The code is exchanged for an access token and a refresh token.
 *
 * The refresh token is stored encrypted (see store.js); access tokens are only
 * held in memory. Client ids are NOT shipped in the code - they come from
 * the settings or environment variables.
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
    scope: 'https://mail.google.com/ openid email'
  },
  microsoft: {
    auth: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    scope: 'https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access openid email'
  }
};

/** Read the client registration of a provider from the settings. */
function clientFor(provider) {
  const o = store.getSettings().oauth;
  const client = provider === 'google'
    ? { id: o.googleClientId, secret: o.googleClientSecret }
    : { id: o.microsoftClientId, secret: '' };
  if (!client.id) {
    throw new Error(`No OAuth2 client id configured for ${provider}. ` +
      'Open Settings → OAuth2 and enter your own client id (see README).');
  }
  return client;
}

/** Base64url encoding without padding, as required by PKCE. */
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** POST a form to a token endpoint and return the parsed JSON. */
async function tokenRequest(provider, params) {
  const res = await fetch(ENDPOINTS[provider].token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params)
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error_description || json.error || 'Token request failed');
  return json;
}

/**
 * Run the interactive browser sign-in.
 * @param {'google'|'microsoft'} provider
 * @param {string} [loginHint] e-mail address to pre-fill
 * @returns {Promise<{refreshToken:string, accessToken:string, expires:number}>}
 */
function signIn(provider, loginHint) {
  const client = clientFor(provider);
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));

  return new Promise((resolve, reject) => {
    // Abort if the user does not finish within five minutes.
    const timer = setTimeout(() => { server.close(); reject(new Error('Sign-in timed out')); }, 5 * 60 * 1000);

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== '/callback') { res.writeHead(404).end(); return; }
      const finish = (msg) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          .end(`<html><body style="font-family:sans-serif;text-align:center;padding-top:4em">
            <h2>${msg}</h2><p>You can close this window and return to MailSpace.</p></body></html>`);
        clearTimeout(timer);
        server.close();
      };
      try {
        if (url.searchParams.get('state') !== state) throw new Error('Invalid OAuth state');
        if (url.searchParams.get('error')) throw new Error(url.searchParams.get('error_description') || url.searchParams.get('error'));
        const tokens = await tokenRequest(provider, {
          client_id: client.id,
          ...(client.secret ? { client_secret: client.secret } : {}),
          grant_type: 'authorization_code',
          code: url.searchParams.get('code'),
          redirect_uri: redirectUri,
          code_verifier: verifier
        });
        finish('Sign-in successful');
        resolve({
          refreshToken: tokens.refresh_token,
          accessToken: tokens.access_token,
          expires: Date.now() + (tokens.expires_in - 60) * 1000
        });
      } catch (err) {
        finish('Sign-in failed');
        reject(err);
      }
    });

    let redirectUri;
    server.listen(0, '127.0.0.1', () => {
      redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
      const params = new URLSearchParams({
        client_id: client.id,
        response_type: 'code',
        redirect_uri: redirectUri,
        scope: ENDPOINTS[provider].scope,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        ...(loginHint ? { login_hint: loginHint } : {}),
        ...(provider === 'google' ? { access_type: 'offline', prompt: 'consent' } : {})
      });
      shell.openExternal(`${ENDPOINTS[provider].auth}?${params}`);
    });
  });
}

/** In-memory cache of access tokens, keyed by account id. */
const accessTokens = new Map();

/**
 * Return a valid access token for an OAuth2 account, refreshing it with the
 * stored refresh token when necessary.
 * @param {object} account full account (with decrypted `secret`)
 */
async function getAccessToken(account) {
  const cached = accessTokens.get(account.id);
  if (cached && cached.expires > Date.now()) return cached.token;
  const { refreshToken } = JSON.parse(account.secret || '{}');
  if (!refreshToken) throw new Error('Account is not signed in - please sign in again.');
  const client = clientFor(account.oauthProvider);
  const tokens = await tokenRequest(account.oauthProvider, {
    client_id: client.id,
    ...(client.secret ? { client_secret: client.secret } : {}),
    grant_type: 'refresh_token',
    refresh_token: refreshToken
  });
  // Microsoft rotates refresh tokens; persist the new one.
  if (tokens.refresh_token && tokens.refresh_token !== refreshToken) {
    store.saveAccount({ id: account.id, secret: JSON.stringify({ refreshToken: tokens.refresh_token }) });
  }
  accessTokens.set(account.id, { token: tokens.access_token, expires: Date.now() + (tokens.expires_in - 60) * 1000 });
  return tokens.access_token;
}

module.exports = { signIn, getAccessToken };
