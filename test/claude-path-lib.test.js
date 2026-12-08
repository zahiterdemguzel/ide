const test = require('node:test');
const assert = require('node:assert');
const { pickClaudePath } = require('../src/main/claude-path-lib');

const NPM = 'C:\\Users\\a\\AppData\\Roaming\\npm';
const NPM_EXE = `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
const NATIVE = 'C:\\Users\\a\\.local\\bin\\claude.exe';
const npmLines = `${NPM}\\claude\r\n${NPM}\\claude.cmd\r\n`;

test('npm install on Windows resolves to the wrapped claude.exe, not the sh shim', () => {
  assert.strictEqual(pickClaudePath(npmLines, 'win32', (p) => p === NPM_EXE), NPM_EXE);
});

test('falls back to the .cmd shim when the wrapped exe is missing', () => {
  assert.strictEqual(pickClaudePath(npmLines, 'win32', () => false), `${NPM}\\claude.cmd`);
});

test('keeps PATH order between a native and an npm install', () => {
  const exists = (p) => p === NPM_EXE;
  assert.strictEqual(pickClaudePath(`${NATIVE}\r\n${npmLines}`, 'win32', exists), NATIVE);
  assert.strictEqual(pickClaudePath(`${npmLines}${NATIVE}\r\n`, 'win32', exists), NPM_EXE);
});

test('takes the first match elsewhere, and the bare name when nothing is found', () => {
  assert.strictEqual(pickClaudePath('/usr/local/bin/claude\n', 'linux', () => false), '/usr/local/bin/claude');
  assert.strictEqual(pickClaudePath('', 'win32', () => false), 'claude');
});
