const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SOURCE_DIR = path.join(__dirname, '..', 'src', 'main');

// Staged into a temp dir the way statusline.js does it, so the cache lands there.
function stage(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-statusline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['statusline-script.js', 'statusline-lib.js']) fs.copyFileSync(path.join(SOURCE_DIR, name), path.join(dir, name));
  const transcript = path.join(dir, 'session.jsonl');
  const run = () => {
    const result = spawnSync(process.execPath, [path.join(dir, 'statusline-script.js')], {
      input: JSON.stringify({ transcript_path: transcript }), encoding: 'utf8',
    });
    return /([\d.]+k?) tokens/.exec(result.stdout)[1];
  };
  return { dir, transcript, run };
}

const entry = (id, tokens) => JSON.stringify({ message: { id, usage: { input_tokens: tokens } } }) + '\n';

test('statusline script: later refreshes add only what was appended', (t) => {
  const { dir, transcript, run } = stage(t);
  fs.writeFileSync(transcript, entry('m1', 100) + entry('m2', 10));
  assert.equal(run(), '110');
  const [cacheName] = fs.readdirSync(path.join(dir, 'cache'));
  const cached = JSON.parse(fs.readFileSync(path.join(dir, 'cache', cacheName), 'utf8'));
  assert.equal(cached.offset, fs.statSync(transcript).size);

  // A repeat of m2 replaces it; the half-written line waits for its end.
  const next = entry('m3', 5);
  fs.appendFileSync(transcript, entry('m2', 20) + next.slice(0, 12));
  assert.equal(run(), '120');
  fs.appendFileSync(transcript, next.slice(12));
  assert.equal(run(), '125');
});

test('statusline script: a rewritten transcript or a broken cache starts over', (t) => {
  const { dir, transcript, run } = stage(t);
  fs.writeFileSync(transcript, entry('m1', 100) + entry('m2', 10));
  run();
  fs.writeFileSync(transcript, entry('m9', 7));
  assert.equal(run(), '7');
  const cacheDir = path.join(dir, 'cache');
  for (const name of fs.readdirSync(cacheDir)) fs.writeFileSync(path.join(cacheDir, name), 'garbage');
  assert.equal(run(), '7');
});
