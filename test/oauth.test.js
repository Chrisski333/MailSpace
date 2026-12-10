'use strict';
/**
 * Tests the OAuth2 flow against a simulated Microsoft login. These are the
 * details that broke Outlook sign-in before 1.1.1 and 2.0.1:
 *  - the redirect URI must be exactly "http://localhost" (no path) and is
 *    caught inside the sign-in window (2.0.0 used the default browser, where
 *    users ended on a "Bad Request" page),
 *  - every token request (code exchange and refresh) must carry the
 *    outlook.office.com scopes.
 * No network access: Electron, the settings store and fetch are replaced.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

const { EventEmitter } = require('node:events');

let opened = null;                      // URL the "browser" was asked to open
let windowUrl = null;                   // URL loaded in the sign-in window
let requestHook = null;                 // webRequest.onBeforeRequest listener
let completedHook = null;               // webRequest.onCompleted listener
let redirectHook = null;                // webRequest.onBeforeRedirect listener
let lastWindow = null;
/** Minimal stand-in for Electron's BrowserWindow and session. */
class FakeWindow extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = opts;
    this.destroyed = false;
    this.webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler() {},
      getURL: () => '',
      executeJavaScript: async () => 'Bad Request'
    });
    lastWindow = this;
  }
  loadURL(url) { windowUrl = url; return Promise.resolve(); }
  show() {}
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; this.emit('closed'); }
}
const fakeElectron = {
  shell: { openExternal: (url) => { opened = url; } },
  BrowserWindow: FakeWindow,
  session: { fromPartition: (name) => ({ name, webRequest: {
    onBeforeRequest: (fn) => { requestHook = fn; },
    onCompleted: (fn) => { completedHook = fn; },
    onBeforeRedirect: (fn) => { redirectHook = fn; }
  } }) }
};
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

test('Microsoft sign-in catches the redirect in its window and sends scopes', async (t) => {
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
  while (!windowUrl) await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(opened, null, 'Microsoft must not use the default browser');
  assert.ok(!lastWindow.opts.webPreferences.session.name.startsWith('persist:'), 'fresh in-memory session');
  assert.strictEqual(lastWindow.opts.webPreferences.sandbox, true);
  const auth = new URL(windowUrl);
  const redirect = auth.searchParams.get('redirect_uri');
  assert.strictEqual(redirect, 'http://localhost', 'redirect must be exactly the registered URI');
  assert.ok(auth.searchParams.get('scope').includes('https://outlook.office.com/IMAP.AccessAsUser.All'));
  assert.strictEqual(auth.searchParams.get('code_challenge_method'), 'S256');

  // Microsoft's pages pass, the redirect is cancelled and evaluated.
  let verdict;
  requestHook({ url: 'https://login.live.com/ppsecure/post.srf' }, (v) => { verdict = v; });
  assert.deepStrictEqual(verdict, {});
  requestHook({ url: `http://localhost/?code=CODE&state=${auth.searchParams.get('state')}` }, (v) => { verdict = v; });
  assert.deepStrictEqual(verdict, { cancel: true });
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

test('closing the Microsoft sign-in window cancels the sign-in', async () => {
  windowUrl = null;
  const pending = oauth.signIn('microsoft', '');
  while (!windowUrl) await new Promise((r) => setTimeout(r, 10));
  lastWindow.destroy();
  await assert.rejects(pending, (err) => err.code === 'SIGNIN_CANCELLED');
});

test('an error page stops the sign-in with a trail free of personal data', async () => {
  windowUrl = null;
  const pending = oauth.signIn('microsoft', 'someone@example.invalid');
  while (!windowUrl) await new Promise((r) => setTimeout(r, 10));
  redirectHook({ resourceType: 'mainFrame', method: 'GET', statusCode: 302,
    url: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?login_hint=someone%40example.invalid&state=S',
    redirectURL: 'https://login.live.com/oauth20_authorize.srf?code=SECRET&error=server_error&error_description=Oops' });
  completedHook({ resourceType: 'mainFrame', method: 'POST', statusCode: 400, url: 'https://login.live.com/ppsecure/post.srf?code=SECRET' });
  lastWindow.webContents.emit('did-stop-loading');
  await assert.rejects(pending, (err) => {
    assert.strictEqual(err.code, 'SIGNIN_PAGE_ERROR');
    assert.strictEqual(err.message, 'HTTP 400 – login.live.com/ppsecure/post.srf');
    assert.match(err.detail, /Page text: Bad Request/);
    assert.match(err.detail, /GET 302 login\.microsoftonline\.com\/common\/oauth2\/v2\.0\/authorize \?login_hint&state -> /);
    assert.match(err.detail, /error=server_error&error_description=Oops/);
    assert.match(err.detail, /POST 400 login\.live\.com\/ppsecure\/post\.srf \?code/);
    assert.ok(!/someone|SECRET|=S\b/.test(err.detail), 'no parameter values except errors');
    return true;
  });
  assert.ok(lastWindow.isDestroyed());
});

test('a redirect with an error or a wrong state is rejected', async () => {
  windowUrl = null;
  const pending = oauth.signIn('microsoft', '');
  while (!windowUrl) await new Promise((r) => setTimeout(r, 10));
  const state = new URL(windowUrl).searchParams.get('state');
  requestHook({ url: `http://localhost/?error=access_denied&error_description=Denied&state=${state}` }, () => {});
  await assert.rejects(pending, /Denied/);
  windowUrl = null;
  const pending2 = oauth.signIn('microsoft', '');
  while (!windowUrl) await new Promise((r) => setTimeout(r, 10));
  requestHook({ url: 'http://localhost/?code=X&state=forged' }, () => {});
  await assert.rejects(pending2, /Invalid OAuth state/);
});

test('Google signs in through the browser and a loopback server', async (t) => {
  process.env.MAILSPACE_GOOGLE_CLIENT_ID = '123-abc.apps.googleusercontent.com';
  t.after(() => { global.fetch = realFetch; delete process.env.MAILSPACE_GOOGLE_CLIENT_ID; });
  global.fetch = async (url, init) => {
    if (String(url).startsWith('https://oauth2.googleapis.com/')) {
      tokenRequests.push(Object.fromEntries(new URLSearchParams(init.body)));
      return new Response(JSON.stringify({ access_token: 'GA', refresh_token: 'GR', expires_in: 3600 }), { status: 200 });
    }
    return realFetch(url, init);
  };
  opened = null;
  const pending = oauth.signIn('google', 'someone@example.invalid');
  while (!opened) await new Promise((r) => setTimeout(r, 10));
  const auth = new URL(opened);
  const redirect = auth.searchParams.get('redirect_uri');
  assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+$/);
  const page = await realFetch(`${redirect}/?code=GCODE&state=${auth.searchParams.get('state')}`);
  assert.strictEqual(page.status, 200);
  assert.strictEqual((await pending).refreshToken, 'GR');
  assert.strictEqual(tokenRequests.at(-1).redirect_uri, redirect);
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
