'use strict';

// Pure, Electron-free logic behind the account proxy (account-proxy.js, see
// .claude/memory/accounts.md). Unit-tested in test/account-proxy-lib.test.js.
//
// Every Claude session this app instance spawns talks to Anthropic through a
// local proxy that swaps the session's own login for the login of the account
// active in this instance. Switching accounts then just changes which login the
// proxy adds — the running CLI never restarts and a turn in flight carries on.

const UPSTREAM_HOST = 'api.anthropic.com';

// A login the proxy read is re-read this often even while it looks valid, so a
// token the CLI renewed (or a re-sign-in) is picked up without waiting for a 401.
const LOGIN_REREAD_MS = 60 * 1000;
// Renew a little before the stored expiry rather than racing it mid-request.
const LOGIN_EXPIRY_MARGIN_MS = 60 * 1000;

// Hop-by-hop headers belong to one connection and must not be forwarded; the body
// is buffered, so its length is re-stated rather than streamed in chunks.
const HOP_BY_HOP_HEADERS = [
  'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization',
  'transfer-encoding', 'upgrade', 'te', 'trailer',
];

// Env that makes the CLI talk to someone other than api.anthropic.com, or log in
// by other means than its stored claude.ai login. A session with any of these is
// left alone: the proxy only knows how to stand in for a claude.ai subscription.
const FOREIGN_ROUTE_ENV = [
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_UNIX_SOCKET',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_GATEWAY', 'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
];

// Whether a session can be routed through the proxy, given the env it will be
// spawned with and the `env` block of the user's Claude settings (which the CLI
// applies over the process env, so a base URL set there would bypass us).
function canRouteThroughProxy(spawnEnv, settingsEnv) {
  return FOREIGN_ROUTE_ENV.every((name) => !(spawnEnv && spawnEnv[name]) && !(settingsEnv && settingsEnv[name]));
}

// The env that points a spawned CLI at the proxy. A session of an API-key
// account (`meteredAccountId`) gets a path prefix naming the account, so the proxy
// knows whose spending limit its requests count against.
function proxyRouteEnv(port, meteredAccountId = '') {
  const prefix = meteredAccountId ? `${METERED_PREFIX}${encodeURIComponent(meteredAccountId)}` : '';
  return { ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}${prefix}` };
}

const METERED_PREFIX = '/k/';

// A request path → { accountId, path }: the API-key account it is metered for
// ('' for a login-swapping session) and the path to send upstream.
function splitMeteredPath(url) {
  const raw = String(url || '/');
  if (!raw.startsWith(METERED_PREFIX)) return { accountId: '', path: raw };
  const rest = raw.slice(METERED_PREFIX.length);
  const slash = rest.search(/[/?]/);
  const id = slash < 0 ? rest : rest.slice(0, slash);
  let accountId = '';
  try { accountId = decodeURIComponent(id); } catch { /* malformed: not metered */ }
  const path = slash < 0 ? '/' : rest.slice(slash);
  return { accountId, path: path.startsWith('/') ? path : `/${path}` };
}

// Whether a request can have come from a CLI this app spawned. The local proxies
// lend out the user's logins, and any web page can reach a loopback port: a page's
// own request carries an Origin, and one that rebinds its DNS name to 127.0.0.1
// carries that name as Host. The CLIs send neither.
function isLocalCliRequest(headers, port) {
  if (!headers || headers.origin !== undefined) return false;
  return headers.host === `127.0.0.1:${port}` || headers.host === `localhost:${port}`;
}

// Whether a request creates a message (the only billed call; count_tokens isn't).
function isBilledMessagesRequest(method, path) {
  return method === 'POST' && /^\/v1\/messages(\?|$)/.test(path);
}

// Whether an API-key session can still be routed through the proxy for metering:
// its own key is fine, any other foreign route (a custom base URL, a 3P provider) isn't.
function canMeterThroughProxy(spawnEnv, settingsEnv) {
  const withoutOwnKey = { ...spawnEnv };
  delete withoutOwnKey.ANTHROPIC_API_KEY;
  return canRouteThroughProxy(withoutOwnKey, settingsEnv);
}

// Whether a request carries a claude.ai login (an OAuth bearer) for the proxy to
// replace. Requests without one (the CLI's connectivity HEAD) pass through as-is.
function carriesClaudeLogin(headers) {
  return !!headers && /^Bearer\s+\S/i.test(headers.authorization || '') && !headers['x-api-key'];
}

// The headers to send upstream: the incoming ones minus hop-by-hop headers, with
// the upstream host, the buffered body's length, and — when `token` is given —
// that login in place of the session's own.
function upstreamHeaders(incoming, token, bodyLength) {
  const headers = { ...incoming };
  for (const name of HOP_BY_HOP_HEADERS) delete headers[name];
  headers.host = UPSTREAM_HOST;
  if (bodyLength > 0 || headers['content-length'] !== undefined) headers['content-length'] = String(bodyLength);
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

// Whether a cached login ({ token, expiresAt, readAt }) can be used without
// reading the credential store again.
function isCachedLoginFresh(entry, now) {
  if (!entry || !entry.token) return false;
  if (now - entry.readAt >= LOGIN_REREAD_MS) return false;
  return !entry.expiresAt || now < entry.expiresAt - LOGIN_EXPIRY_MARGIN_MS;
}

// What to do with a stored login (pickOauthCreds' shape) before using it:
// 'use' it, 'renew' it first (ran out, but a refresh token exists — the CLI renews
// it), or 'none' (no usable login: the request keeps the session's own).
function loginAction(creds) {
  if (!creds || !creds.accessToken) return 'none';
  if (!creds.expired) return 'use';
  return creds.hasRefreshToken ? 'renew' : 'none';
}

// Whether an upstream answer means the injected login was refused, so the proxy
// should renew it and try once more rather than hand the CLI a 401 for a login
// that isn't even its own.
function isLoginRefused(status) {
  return status === 401;
}

module.exports = {
  UPSTREAM_HOST, HOP_BY_HOP_HEADERS, LOGIN_REREAD_MS,
  canRouteThroughProxy, proxyRouteEnv, carriesClaudeLogin, upstreamHeaders,
  isLocalCliRequest, splitMeteredPath, isBilledMessagesRequest, canMeterThroughProxy,
  isCachedLoginFresh, loginAction, isLoginRefused,
};
