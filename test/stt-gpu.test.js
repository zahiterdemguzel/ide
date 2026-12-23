const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createGpuEngine } = require('../src/main/stt-gpu');

test('gpu engine: a stop while the port is still being picked prevents the launch', async () => {
  const engine = createGpuEngine({ binary: 'no-such-whisper-server', model: 'none' });
  const starting = engine.start();
  engine.stop();
  await assert.rejects(starting, /was stopped/);
});
