const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isPagePermissionAllowed } = require('../src/main/browser-permissions-lib');

test('web pages get only fullscreen and sanitized clipboard writes', () => {
  for (const allowed of ['fullscreen', 'clipboard-sanitized-write']) assert.equal(isPagePermissionAllowed(allowed), true);
  for (const denied of ['media', 'geolocation', 'notifications', 'clipboard-read', 'display-capture', 'openExternal', 'something-new']) {
    assert.equal(isPagePermissionAllowed(denied), false, denied);
  }
});
