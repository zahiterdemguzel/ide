// Which permissions a web page in one of the app's browser views gets. Electron grants
// every request when no handler is set, so without this any site could silently use
// the microphone, camera or location. There is no prompt to show, so only what a page
// needs for ordinary viewing passes.
const ALLOWED = new Set(['fullscreen', 'clipboard-sanitized-write']);

const isPagePermissionAllowed = (permission) => ALLOWED.has(permission);

module.exports = { isPagePermissionAllowed };
