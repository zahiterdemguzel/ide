const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { quoteArg, quoteExpandable, quoteProgram, commandLine } = require('../src/main/shell-quote');

test('plain words stay bare, words the shell would split or read are quoted', () => {
  for (const shell of ['powershell', 'posix', 'cmd']) {
    assert.equal(quoteArg('src/a.js', shell), 'src/a.js');
    assert.equal(quoteArg('a b', shell), '"a b"');
    assert.equal(quoteArg('http://x/?a=1&b=2', shell), '"http://x/?a=1&b=2"');
    assert.equal(quoteArg('"done already"', shell), '"done already"');
  }
  assert.equal(quoteArg('$HOME x', 'posix'), "'$HOME x'");
  assert.equal(quoteArg('$HOME x', 'powershell'), "'$HOME x'");
  assert.equal(quoteArg('dir', 'posix', { force: true }), '"dir"');
});

test('quoteProgram: PowerShell needs the call operator before a quoted program', () => {
  assert.equal(quoteProgram('C:\\my proj/app.exe', 'powershell'), '& "C:\\my proj/app.exe"');
  assert.equal(quoteProgram('node', 'powershell'), 'node');
  assert.equal(quoteProgram('/my proj/app', 'posix'), '"/my proj/app"');
});

test('quoteExpandable leaves variables to the shell', () => {
  assert.equal(quoteExpandable('$HOME/a b', 'posix'), '"$HOME/a b"');
});

const PRINT_ARGS = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
const TRICKY = [
  'plain', 'a b', 'a&b;c|d', '$HOME $x', '`tick`', "it's", "it’s here", 'print("hi there")', 'say "a b" and c',
  '"quoted" x', 'a"b', 'C:\\my dir\\', 'C:\\dir\\', 'ends\\" q\\', '-Dfoo.bar=1', 'a,b', '@x', '*.js', '(1)', '{a}', '#no', '', '--', '!x', 'é ü',
];

test('a real PowerShell passes every argument through intact', { skip: process.platform !== 'win32' }, () => {
  const line = commandLine([process.execPath, '-e', PRINT_ARGS, '--', ...TRICKY], 'powershell');
  const encoded = Buffer.from(`[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${line}`, 'utf16le').toString('base64');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  assert.deepEqual(JSON.parse(out.replace(/^\uFEFF/, '')), TRICKY);
});

test('a real sh passes every argument through intact', { skip: process.platform === 'win32' }, () => {
  const line = commandLine([process.execPath, '-e', PRINT_ARGS, '--', ...TRICKY], 'posix');
  assert.deepEqual(JSON.parse(execFileSync('/bin/sh', ['-c', line], { encoding: 'utf8' })), TRICKY);
});
