const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const https = require('https');
const { callMessages } = require('../src/main/claude');

// Points claude.js's fixed API address at a local server for the length of `run`.
async function withFakeApi(handler, run) {
  const server = http.createServer((req, res) => { req.resume(); req.on('end', () => handler(res)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const realRequest = https.request;
  https.request = (_url, options, cb) => http.request({
    ...options, host: '127.0.0.1', port: server.address().port, agent: false,
  }, cb);
  try { return await run(); } finally {
    https.request = realRequest;
    server.closeAllConnections();
    server.close();
  }
}

const ask = (extra) => callMessages({ token: 't', messages: [{ role: 'user', content: 'hi' }], ...extra });

for (const [name, status, stream] of [['buffered', 200, false], ['streamed', 200, true], ['error', 500, false]]) {
  test(`callMessages: a connection lost mid-${name} answer resolves as a network failure`, { timeout: 5000 }, async () => {
    const result = await withFakeApi((res) => {
      res.writeHead(status, { 'content-length': '5000' });
      res.write('{"content":');
      setTimeout(() => res.destroy(), 20);
    }, () => ask({ stream }));
    assert.equal(result.ok, false);
    assert.equal(result.errorType, 'network');
  });
}

test('callMessages: a stream needs its stop reason to count as an answer', { timeout: 5000 }, async () => {
  const text = 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}\n\n';
  const stop = 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n';
  const cut = await withFakeApi((res) => res.end(text), () => ask({ stream: true }));
  assert.equal(cut.ok, false);
  const whole = await withFakeApi((res) => res.end(text + stop), () => ask({ stream: true }));
  assert.deepEqual(whole, { ok: true, text: 'Hi', stopReason: 'end_turn' });
});
