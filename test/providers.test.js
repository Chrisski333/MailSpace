'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { PROVIDERS, guessProvider } = require('../src/main/providers');

test('all required account types exist', () => {
  for (const k of ['gmail', 'outlook', 'exchange', 'exchangeServer', 'icloud', 'imap', 'pop3']) assert.ok(PROVIDERS[k], k);
});
test('provider guessing', () => {
  assert.strictEqual(guessProvider('a@gmail.com'), 'gmail');
  assert.strictEqual(guessProvider('a@hotmail.de'), 'outlook');
  assert.strictEqual(guessProvider('a@icloud.com'), 'icloud');
  assert.strictEqual(guessProvider('a@example.org'), null);
});
