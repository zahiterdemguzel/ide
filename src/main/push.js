// Sends OS push notifications to paired phones through Expo's push service. This
// is how a phone hears about a session finishing while the app is closed — the
// mobile app deliberately holds no background socket (battery), so the platform
// push channel (FCM/APNs, via Expo) is the only path that reaches a sleeping phone.
//
// Thin by design: every decision lives in push-lib.js. remote.js injects the
// device store and mirrors the service's enabled flag; sessions.js just calls
// notifySessionCompleted and never learns about devices or tokens.

const { EXPO_PUSH_URL, isExpoPushToken, buildPushMessages, tokensToDrop, withPushToken } = require('./push-lib');

const PUSH_TIMEOUT_MS = 15000;
const DEVICES_CACHE_TTL_MS = 5000;

let deviceStore = null;
let enabled = false;
let cachedDevices = null;
let cachedDevicesAt = 0;

function loadDevices(fresh = false) {
  if (!deviceStore) return [];
  const now = Date.now();
  if (!fresh && cachedDevices && now - cachedDevicesAt < DEVICES_CACHE_TTL_MS) return cachedDevices;
  cachedDevices = deviceStore.load();
  cachedDevicesAt = now;
  return cachedDevices;
}

function saveDevices(list) {
  cachedDevices = list;
  cachedDevicesAt = Date.now();
  if (deviceStore) deviceStore.save(list);
}

function init(store) {
  deviceStore = store;
  cachedDevices = null;
  cachedDevicesAt = 0;
}
function setEnabled(v) { enabled = v; }

// register-push from a phone: remember (or clear, token === null) its Expo push
// token on its device record. Returns true when accepted.
function registerToken(deviceId, token) {
  if (!deviceStore || !deviceId) return false;
  if (token !== null && !isExpoPushToken(token)) return false;
  const next = withPushToken(loadDevices(true), deviceId, token);
  if (next) saveDevices(next);
  return true;
}

async function post(messages) {
  const res = await fetch(EXPO_PUSH_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(messages),
    signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
  });
  const body = await res.json().catch(() => null);
  // A token Expo says is permanently dead (app uninstalled) is dropped so later
  // notifications stop paying for it.
  const drop = tokensToDrop(messages, body && body.data);
  if (!drop.length) return;
  let devices = loadDevices(true);
  let changed = false;
  for (const token of drop) {
    const gone = devices.find((d) => d.pushToken === token);
    if (!gone) continue;
    const updated = withPushToken(devices, gone.id, null);
    if (updated) { devices = updated; changed = true; }
  }
  if (changed) saveDevices(devices);
}

// Fire-and-forget: a push failing (offline, Expo hiccup) must never affect the
// session it reports on.
function notifySessionCompleted({ id, title }) {
  if (!enabled || !deviceStore) return;
  const messages = buildPushMessages(loadDevices(), {
    title: title || 'Claude session',
    body: 'Session completed',
    data: { sessionId: id },
  });
  if (!messages.length) return;
  post(messages).catch((err) => console.error('[push]', err));
}

module.exports = { init, setEnabled, registerToken, notifySessionCompleted };
