'use strict';
/** Checks that every language provides every text of the English base. */
const test = require('node:test');
const assert = require('node:assert');
const { STRINGS, LANGUAGES, resolveLanguage, translator } = require('../src/shared/i18n');

test('all fifteen languages are complete', () => {
  assert.deepStrictEqual(Object.keys(LANGUAGES).sort(), ['cs', 'cy', 'da', 'de', 'en', 'es', 'fr', 'ga', 'it', 'nb', 'nl', 'pl', 'pt', 'sk', 'sv']);
  const keys = Object.keys(STRINGS.en);
  for (const lang of Object.keys(LANGUAGES)) {
    const missing = keys.filter((k) => !STRINGS[lang][k]);
    assert.deepStrictEqual(missing, [], `missing in ${lang}`);
  }
});
test('language resolution and placeholders', () => {
  assert.strictEqual(resolveLanguage('auto', 'de-AT'), 'de');
  assert.strictEqual(resolveLanguage('auto', 'nn-NO'), 'nb');
  assert.strictEqual(resolveLanguage('auto', 'ja-JP'), 'en');
  assert.strictEqual(resolveLanguage('cy', 'en-US'), 'cy');
  assert.strictEqual(resolveLanguage('auto', 'pl-PL'), 'pl');
  assert.strictEqual(resolveLanguage('auto', 'cs-CZ'), 'cs');
  assert.strictEqual(resolveLanguage('auto', 'sk-SK'), 'sk');
  assert.strictEqual(translator('de')('newMail', { n: 3 }), '3 neue E-Mail(s)');
});
