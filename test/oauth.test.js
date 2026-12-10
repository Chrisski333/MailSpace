'use strict';
/**
 * Tests the OAuth2 flow against a simulated Microsoft login. These are the
 * details that broke Outlook sign-in before 1.1.1:
 *  - the redirect URI must be exactly "http://localhost:<port>" (no path),
 *  - every token request (code exchange and refresh) must carry the
 *    outlook.office.com scopes.
 * No network access: Electron, the settings store and fetch are replaced.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

let opened = null;                      // URL the "browser" was asked to open
const fakeElectron = { shell: { openExternal: (url) => { opened = url; } } };
const fakeStore = {
  getSettings: () => ({ oauth: { microsoftClientId: '00000000-0000-4000-8000-000000000000', googleClientId: '', googleClientSecret: '' } }),
  saveAccount: () => {}
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron;
  if (request === './store' && parent?.filename?.endsWith('oauth.js')) return fakeStore;
  return origLoad.call(this, request, parent, isMain);
};
const oauth = require('../src/main/oauth');
Module._load = origLoad;

const tokenRequests = [];
const realFetch = global.fetch;

test('Microsoft sign-in uses exact loopback redirect and sends scopes', async (t) => {
  t.after(() => { global.fetch = realFetch; });
  // Fake token endpoint; real fetch for the loopback redirect below.
  global.fetch = async (url, init) => {
    if (String(url).startsWith('https://login.microsoftonline.com/')) {
      tokenRequests.push(Object.fromEntries(new URLSearchParams(init.body)));
      // ID token of the account "chosen in the browser" (differs from the hint)
      const idToken = ['e30', Buffer.from(JSON.stringify({ preferred_username: 'Chosen@Example.invalid' })).toString('base64url'), 'sig'].join('.');
      return new Response(JSON.stringify({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600, id_token: idToken }), { status: 200 });
    }
    return realFetch(url, init);
  };

  const pending = oauth.signIn('microsoft', 'someone@example.invalid');
  while (!opened) await new Promise((r) => setTimeout(r, 10));
  const auth = new URL(opened);
  const redirect = auth.searchParams.get('redirect_uri');
  assert.match(redirect, /^http:\/\/localhost:\d+$/, 'redirect must be http://localhost:<port> without a path');
  assert.ok(auth.searchParams.get('scope').includes('https://outlook.office.com/IMAP.AccessAsUser.All'));
  assert.strictEqual(auth.searchParams.get('code_challenge_method'), 'S256');

  // Simulate the browser following the redirect (via IPv4).
  const back = redirect.replace('localhost', '127.0.0.1') + `/?code=CODE&state=${auth.searchParams.get('state')}`;
  const page = await realFetch(back);
  assert.strictEqual(page.status, 200);
  const result = await pending;
  assert.strictEqual(result.refreshToken, 'RT');
  // The address of the account actually chosen is reported (lower-case).
  assert.strictEqual(result.email, 'chosen@example.invalid');

  const exchange = tokenRequests[0];
  assert.strictEqual(exchange.grant_type, 'authorization_code');
  assert.strictEqual(exchange.redirect_uri, redirect);
  assert.ok(exchange.scope.includes('SMTP.Send'));

  // Refresh: the scope must be sent, otherwise Microsoft issues a Graph token.
  const token = await oauth.getAccessToken({ id: 'a', oauthProvider: 'microsoft', secret: JSON.stringify({ refreshToken: 'RT' }) });
  assert.strictEqual(token, 'AT');
  const refresh = tokenRequests[1];
  assert.strictEqual(refresh.grant_type, 'refresh_token');
  assert.ok(refresh.scope.includes('https://outlook.office.com/IMAP.AccessAsUser.All'));
});

test('missing client ID gives a clear error code', async () => {
  await assert.rejects(oauth.signIn('google'), (err) => err.code === 'NO_CLIENT_ID');
});

test('client ids are validated and looked up in settings, environment, build config', () => {
  // Invalid formats are ignored (a damaged configuration cannot be used).
  process.env.MAILSPACE_GOOGLE_CLIENT_ID = 'not-a-google-id';
  assert.strictEqual(oauth.resolveClient('google').id, '');
  process.env.MAILSPACE_GOOGLE_CLIENT_ID = '123-abc.apps.googleusercontent.com';
  assert.deepStrictEqual(oauth.resolveClient('google'), { id: '123-abc.apps.googleusercontent.com', secret: '', source: 'env' });
  assert.strictEqual(oauth.builtInClients().google, true);
  delete process.env.MAILSPACE_GOOGLE_CLIENT_ID;
  // The id from the settings wins.
  assert.strictEqual(oauth.resolveClient('microsoft').source, 'settings');
  assert.ok(!oauth.FORMATS.microsoft.test('00000000-0000-4000-8000-00000000000'), 'GUID must be complete');
});

test('Microsoft Graph accounts request Graph scopes', () => {
  assert.match(oauth.scopeFor('microsoft', 'graph'), /graph\.microsoft\.com\/Mail\.ReadWrite/);
  assert.match(oauth.scopeFor('microsoft', ''), /outlook\.office\.com\/IMAP/);
  assert.strictEqual(oauth.scopeFor('google', 'gmail'), oauth.ENDPOINTS.google.scope);
});
