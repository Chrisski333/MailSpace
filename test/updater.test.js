'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { compareVersions } = require('../src/main/updater');

test('version comparison', () => {
  assert.ok(compareVersions('1.1.1', '1.1.0') > 0);
  assert.ok(compareVersions('v1.2.0', '1.1.9') > 0);
  assert.ok(compareVersions('1.1.1', '1.1.1') === 0);
  assert.ok(compareVersions('1.0.9', '1.1.0') < 0);
});
