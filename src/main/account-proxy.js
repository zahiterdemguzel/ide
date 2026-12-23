// The account proxy: a loopback HTTP server every Claude session of this app
// instance sends its API traffic through (ANTHROPIC_BASE_URL), which forwards it
// to api.anthropic.com with the login of the account active *in this instance*
// in place of the session's own. Switching accounts therefore needs no restart:
// the next request a session makes simply goes out as the new account. The
// request body is forwarded byte for byte, so prompt caching keeps working — the
// only extra cost is the one cache write on the new account after a switch.
//
// One proxy per app instance (each is its own process with its own active
// account), started lazily on the first session spawn. The pure decisions live in
// account-proxy-lib.js; see .claude/memory/accounts.md.

const http = require('http');
const https = require('https');
const { pipeline } = require('stream');
const accounts = require('./accounts');
const { readOauthCredsAsync, runCli } = require('./claude');
const lib = require('./account-proxy-lib');
const { isApiKeyAccount } = require('./accounts-lib');
const spend = require('./api-spend-lib');
const providers = require('./provider-accounts');
const providerLib = require('./provider-accounts-lib');
const { handleChatgptRequest } = require('./chatgpt-route');

// account config dir ('' = default account) -> { token, expiresAt, readAt }
const loginCache = new Map();
// account config dir -> in-flight login read, so a burst of requests reads once
const pendingLogins = new Map();

// Every request of the account waits on its one renewal, so a hung CLI must not hold it.
const LOGIN_RENEW_TIMEOUT_MS = 2 * 60 * 1000;

const loginKey = (account) => account.configDir || '';

// The login to send as `account`, or null to leave the session's own in place.
// A login that ran out is handed to the CLI to renew (a one-line run as that
// account), exactly as the account menu's login check does — never refreshed
// here: refresh tokens rotate, and a renewal the CLI didn't store would sign the
// account out.
// `refusedToken` is a login the API just turned down: re-read, and renew only if
// the stored login is still that one.
function loginTokenFor(account, { refusedToken = null } = {}) {
  const key = loginKey(account);
  const cached = loginCache.get(key);
  if (!refusedToken && lib.isCachedLoginFresh(cached, Date.now())) return Promise.resolve(cached.token);
  if (pendingLogins.has(key)) return pendingLogins.get(key);
  const pending = readLogin(account, refusedToken).finally(() => pendingLogins.delete(key));
  pendingLogins.set(key, pending);
  return pending;
}

async function readLogin(account, refusedToken) {
  const key = loginKey(account);
  let creds = await readOauthCredsAsync(account.configDir);
  const stillRefused = !!refusedToken && !!creds && creds.accessToken === refusedToken;
  if (stillRefused || lib.loginAction(creds) === 'renew') {
    await runCli('.', { configDir: account.configDir, timeoutMs: LOGIN_RENEW_TIMEOUT_MS });
    creds = await readOauthCredsAsync(account.configDir);
  }
  if (lib.loginAction(creds) !== 'use') {
    loginCache.delete(key);
    return null;
  }
  loginCache.set(key, { token: creds.accessToken, expiresAt: creds.expiresAt, readAt: Date.now() });
  return creds.accessToken;
}

const RETRY_BUFFER_CAP = 4 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function canBufferForRetry(req) {
  const cl = Number(req.headers['content-length']);
  return !Number.isFinite(cl) || cl <= RETRY_BUFFER_CAP;
}

function streamingUpstreamHeaders(incoming, token) {
  const len = incoming['content-length'];
  const headers = lib.upstreamHeaders(incoming, token, 0);
  if (len !== undefined) headers['content-length'] = len;
  else delete headers['content-length'];
  return headers;
}

function streamingProviderHeaders(incoming, provider, credentials) {
  const len = incoming['content-length'];
  const headers = providerLib.providerUpstreamHeaders(incoming, provider, credentials, 0, lib.HOP_BY_HOP_HEADERS);
  if (len !== undefined) headers['content-length'] = len;
  else delete headers['content-length'];
  return headers;
}

// Send one request upstream. When `body` is a Buffer it is sent in one shot
// (allowing retry); when `body` is null `req` is streamed directly without buffering.
function sendUpstream(req, body, token, onRequest, { path = req.url, headers = req.headers } = {}) {
  return new Promise((resolve, reject) => {
    const reqHeaders = body !== null
      ? lib.upstreamHeaders(headers, token, body.length)
      : streamingUpstreamHeaders(headers, token);
    const upstream = https.request({
      host: lib.UPSTREAM_HOST,
      path,
      method: req.method,
      headers: reqHeaders,
    }, resolve);
    upstream.on('error', reject);
    onRequest(upstream);
    if (body !== null) upstream.end(body);
    else {
      req.on('error', (err) => { upstream.destroy(err); reject(err); });
      req.pipe(upstream);
    }
  });
}

function noAccountError(provider) {
  const menu = provider === providerLib.PROVIDER_AGY ? 'Antigravity' : provider === providerLib.PROVIDER_CODEX ? 'Codex' : 'Claude';
  return { type: 'error', error: { type: 'authentication_error', message: `No signed-in ${menu} account: add one or sign in again from the account menu.` } };
}

// Hands the upstream body to the CLI. pipeline, not pipe: an upstream that dies
// mid-answer must end the CLI's response too, or the CLI waits on it forever.
const relayBody = (upstreamRes, res) => pipeline(upstreamRes, res, () => {});

function sendJsonError(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

// A request from an API-key session (its base URL carries the account, see
// proxyRouteEnv): passed through with its own key, refused once the account's
// spending limit is used up, and its cost — read off the response's usage — added
// to the account's spend.
async function handleMeteredRequest(req, res, accountId, path, track) {
  const billed = lib.isBilledMessagesRequest(req.method, path);
  if (billed) {
    const budget = accounts.readBudget(accountId);
    if (spend.isOverBudget(budget, Date.now())) {
      req.resume();
      sendJsonError(res, 400, spend.overBudgetError(budget.limitUsd));
      return;
    }
  }
  // Ask for an uncompressed body so the usage events can be read as they pass.
  const headers = { ...req.headers };
  if (billed) delete headers['accept-encoding'];
  const upstreamRes = await sendUpstream(req, null, null, track, { path, headers });
  if (res.destroyed) { upstreamRes.resume(); return; }
  res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
  if (billed && upstreamRes.statusCode === 200) {
    const reader = spend.createUsageReader(upstreamRes.headers['content-type']);
    upstreamRes.on('data', (chunk) => reader.feed(chunk));
    // 'close' too: a stream the user interrupted was still billed for what it sent.
    let counted = false;
    const count = () => {
      if (counted) return;
      counted = true;
      const read = reader.result();
      if (read) accounts.recordApiSpend(accountId, spend.costOfUsage(read.model, read.usage));
    };
    upstreamRes.on('end', count);
    upstreamRes.on('close', count);
  }
  relayBody(upstreamRes, res);
}

// The credentials of the entry active in this instance for a provider route, or
// null when it has none (a login provider's request is then refused, see below).
async function providerCredentials(provider, options = {}) {
  if (provider === providerLib.PROVIDER_EVREN) return providers.activeEvrenCredentials();
  if (provider === providerLib.PROVIDER_DEEPSEEK) return providers.activeDeepseekCredentials();
  if (provider === providerLib.PROVIDER_AGY) return providers.activeAgyCredentials(options);
  return providers.activeCodexCredentials();
}

function providerRequestOptions(req, provider, path, credentials, bodyLength) {
  return {
    host: providerLib.UPSTREAM_HOST[provider],
    path: providerLib.upstreamPath(provider, path),
    method: req.method,
    headers: bodyLength !== null
      ? providerLib.providerUpstreamHeaders(req.headers, provider, credentials, bodyLength, lib.HOP_BY_HOP_HEADERS)
      : streamingProviderHeaders(req.headers, provider, credentials),
  };
}

function sendProviderUpstream(req, body, provider, path, credentials, track) {
  return new Promise((resolve, reject) => {
    const upstream = https.request(
      providerRequestOptions(req, provider, path, credentials, body !== null ? body.length : null),
      resolve,
    );
    upstream.on('error', reject);
    track(upstream);
    if (body !== null) upstream.end(body);
    else {
      req.on('error', (err) => { upstream.destroy(err); reject(err); });
      req.pipe(upstream);
    }
  });
}

// A request on a provider route (/e Evren, /c Codex, /d DeepSeek, /a Antigravity):
// forwarded byte for byte with the active entry's credentials in place of the
// session's own. An Antigravity token turned down (re-signed-in elsewhere) is
// re-read once (when the body fits within the retry buffer cap).
async function handleProviderRequest(req, res, provider, path, track) {
  const retryable = provider === providerLib.PROVIDER_AGY && canBufferForRetry(req);
  const body = retryable ? await readBody(req) : null;
  let credentials = await providerCredentials(provider);
  if (providerLib.refusesWithoutAccount(provider, credentials)) {
    req.resume();
    sendJsonError(res, 401, noAccountError(provider));
    return;
  }
  let upstreamRes = await sendProviderUpstream(req, body, provider, path, credentials, track);
  if (retryable && credentials && upstreamRes.statusCode === 401) {
    upstreamRes.resume();
    credentials = await providerCredentials(provider, { refused: true });
    upstreamRes = await sendProviderUpstream(req, body, provider, path, credentials, track);
  }
  if (res.destroyed) { upstreamRes.resume(); return; }
  res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
  relayBody(upstreamRes, res);
}

// Codex may open its streaming connection as a WebSocket: tunnel the upgrade to the
// provider with the active account's credentials, then pipe both sockets.
async function handleProviderUpgrade(req, socket, head) {
  if (!lib.isLocalCliRequest(req.headers, socket.localPort)) { socket.destroy(); return; }
  const { provider, path } = providerLib.splitProviderPath(req.url);
  if (provider !== providerLib.PROVIDER_CODEX) { socket.destroy(); return; }
  try {
    const credentials = await providerCredentials(provider);
    if (socket.destroyed) return;
    if (providerLib.refusesWithoutAccount(provider, credentials)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const tls = require('tls');
    const upstream = tls.connect({ host: providerLib.UPSTREAM_HOST[provider], port: 443, servername: providerLib.UPSTREAM_HOST[provider] }, () => {
      if (socket.destroyed) { upstream.destroy(); return; }
      const headers = providerLib.providerUpstreamHeaders(req.headers, provider, credentials, 0, ['proxy-connection', 'proxy-authorization']);
      const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}`);
      upstream.write(`${req.method} ${path} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    upstream.on('close', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
  } catch { socket.destroy(); }
}

async function handleRequest(req, res) {
  if (!lib.isLocalCliRequest(req.headers, req.socket.localPort)) {
    req.resume();
    sendJsonError(res, 403, { type: 'error', error: { type: 'permission_error', message: 'account proxy: only sessions of this app may use it' } });
    return;
  }
  let upstream = null;
  // The CLI dropping the request (Esc mid-stream) must cancel ours too.
  res.on('close', () => { if (upstream && !res.writableFinished) upstream.destroy(); });
  const track = (r) => { upstream = r; };
  try {
    const routed = providerLib.splitProviderPath(req.url);
    if (routed.provider === providerLib.ROUTE_CHATGPT) {
      const body = await readBody(req);
      await handleChatgptRequest(req, res, body, routed.path, { track, credentials: providers.activeCodexCredentials });
      return;
    }
    if (routed.provider) {
      await handleProviderRequest(req, res, routed.provider, routed.path, track);
      return;
    }
    const metered = lib.splitMeteredPath(req.url);
    if (metered.accountId) {
      await handleMeteredRequest(req, res, metered.accountId, metered.path, track);
      return;
    }
    const account = accounts.activeAccount();
    // Every account was removed: the session's own login would be one the user dropped.
    if (!account && lib.carriesClaudeLogin(req.headers)) {
      req.resume();
      sendJsonError(res, 401, noAccountError('claude'));
      return;
    }
    // An API-key account has no login to lend: sessions still on the proxy keep
    // their own until they restart onto the key (see planAccountMove).
    const swapsLogin = !isApiKeyAccount(account) && lib.carriesClaudeLogin(req.headers);
    const retryable = swapsLogin && canBufferForRetry(req);
    const body = retryable ? await readBody(req) : null;
    let token = swapsLogin ? await loginTokenFor(account) : null;
    let upstreamRes = await sendUpstream(req, body, token, track);
    if (retryable && token && lib.isLoginRefused(upstreamRes.statusCode)) {
      upstreamRes.resume();
      token = await loginTokenFor(account, { refusedToken: token });
      // Still no usable login: let the session's own go through rather than fail.
      upstreamRes = await sendUpstream(req, body, token, track);
    }
    if (res.destroyed) { upstreamRes.resume(); return; }
    res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
    relayBody(upstreamRes, res);
  } catch (err) {
    if (res.headersSent) { res.destroy(); return; }
    if (!res.destroyed) {
      sendJsonError(res, 502, { type: 'error', error: { type: 'api_error', message: `account proxy: ${err.message}` } });
    }
  }
}

let started = null;
let proxyServer = null;

// The proxy's port, starting it on first use; null when it can't listen, in which
// case sessions spawn talking to Anthropic directly and switching restarts them.
function ensureAccountProxy() {
  if (!started) {
    started = new Promise((resolve) => {
      const server = http.createServer((req, res) => { handleRequest(req, res); });
      proxyServer = server;
      // Streams can idle for minutes while the model thinks; never time them out.
      server.on('upgrade', (req, socket, head) => { handleProviderUpgrade(req, socket, head); });
      server.requestTimeout = 0;
      server.headersTimeout = 0;
      server.keepAliveTimeout = 60 * 1000;
      server.on('error', (err) => {
        console.warn('[account-proxy] could not start:', err.message);
        if (proxyServer === server) proxyServer = null;
        started = null;
        resolve(null);
      });
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
  }
  return started;
}

function stopAccountProxy() {
  started = null;
  if (!proxyServer) return;
  try { proxyServer.close(); } catch { /* already closing */ }
  proxyServer = null;
}

// A switch makes the next request read the new account's login fresh.
accounts.onActiveAccountChanged(() => loginCache.clear());

module.exports = { ensureAccountProxy, stopAccountProxy };
