const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { startProxyServer, stopProxyServer } = require('../src/main/ollama-proxy');

function post(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('count_tokens is estimated, and a web page is turned away', async () => {
  const port = await startProxyServer();
  try {
    const request = { messages: [{ role: 'user', content: 'hello there' }] };
    const counted = await post(port, '/v1/messages/count_tokens?beta=true', request);
    assert.equal(counted.status, 200);
    assert.ok(counted.body.input_tokens > 0);
    const fromPage = await post(port, '/v1/messages/count_tokens', request, { origin: 'https://evil.test' });
    assert.equal(fromPage.status, 403);
  } finally { stopProxyServer(); }
});
