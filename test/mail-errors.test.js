'use strict';
/**
 * Error explanations for Outlook.com (src/main/mail.js → explain()).
 * Electron and the mail libraries' network access are not needed: the module
 * is loaded with a stub for 'electron'.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => '/nonexistent' }, safeStorage: {}, shell: {} };
  return origLoad.call(this, request, parent, isMain);
};
const { explain } = require('../src/main/mail');
Module._load = origLoad;

const outlook = (authType) => ({ email: 'user@example.invalid', provider: 'outlook', authType });

test('"authenticated but not connected" is recognised', () => {
  const err = Object.assign(new Error('Command failed'), { responseText: 'User is authenticated but not connected.' });
  assert.strictEqual(explain(err, outlook('oauth2')).code, 'NOT_CONNECTED');
});

test('rejected Outlook.com app password gets its own explanation', () => {
  const err = Object.assign(new Error('Authentication failed'), { authenticationFailed: true, responseText: 'LOGIN failed.' });
  assert.strictEqual(explain(err, outlook('password')).code, 'OUTLOOK_PASSWORD');
  assert.strictEqual(explain(err, { ...outlook('password'), provider: 'imap' }).code, 'AUTH');
  assert.strictEqual(explain(err, outlook('oauth2')).code, 'REAUTH');
});
