const { session } = require('electron');
const { isPagePermissionAllowed } = require('./browser-permissions-lib');

// Deny web pages in `partition` everything the lib doesn't allow. Per partition, so
// the app window's own microphone access (voice input) is untouched. Call after ready.
function restrictBrowserPermissions(partition) {
  const target = session.fromPartition(partition);
  target.setPermissionRequestHandler((_wc, permission, callback) => callback(isPagePermissionAllowed(permission)));
  target.setPermissionCheckHandler((_wc, permission) => isPagePermissionAllowed(permission));
  return target;
}

module.exports = { restrictBrowserPermissions };
