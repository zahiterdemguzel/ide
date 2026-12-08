const path = require('path');

// An npm install lists an extension-less sh shim first in `where claude`, which
// CreateProcess (so node-pty) can't run: exit 193. The .cmd shim would run, but
// cmd.exe mangles the quoted JSON we pass as --settings, so go to the .exe it wraps.
const NPM_EXE = ['node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'];

function pickClaudePath(found, platform, exists) {
  const lines = found.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (platform !== 'win32') return lines[0] || 'claude';
  // PATH order decides between several installs, so take the first usable one.
  for (const line of lines) {
    if (/\.exe$/i.test(line)) return line;
    const wrapped = path.win32.join(path.win32.dirname(line), ...NPM_EXE);
    if (exists(wrapped)) return wrapped;
  }
  return lines.find((l) => /\.(cmd|bat)$/i.test(l)) || lines[0] || 'claude';
}

module.exports = { pickClaudePath };
