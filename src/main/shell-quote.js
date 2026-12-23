// Pure quoting of argv words for the shell a command line is typed into: Windows
// PowerShell 5.1 on win32, the user's login shell elsewhere, or the shell a task
// names in `options.shell`. No electron, no IO.

const shellFor = (platform) => (platform === 'win32' ? 'powershell' : 'posix');

const RULES = {
  // `bare`: passes through any argument position unquoted. `active`: still special
  // inside double quotes, so the word needs single quotes instead.
  powershell: { bare: /^[\w./:\\=+~%-]+$/, active: /["$`“”„]|\\$/ },
  posix: { bare: /^[\w./:=@%+,~-]+$/, active: /["$`\\!]/ },
  cmd: { bare: /^[\w./:\\=+~-]+$/, active: /(?!)/ },
};

// PowerShell accepts typographic quotes as string delimiters too.
const psLiteral = (s) => `'${s.replace(/['‘’‚‛]/g, '$&$&')}'`;

const doubleTrailingBackslashes = (s) => s.replace(/\\+$/, '$&$&');

// PowerShell 5.1 hands a native program its arguments without escaping: embedded
// quotes and a trailing backslash must already be in C-runtime form, and it wraps
// an argument in quotes only when it sees whitespace after an EVEN number of
// quote characters (escaped ones count too).
function psNativeArgument(s) {
  if (s === '') return '""';
  const escaped = s.replace(/(\\*)"/g, '$1$1\\"');
  if (!/\s/.test(s)) return escaped;
  let quotes = 0;
  for (const c of s) {
    if (c === '"') quotes++;
    else if (/\s/.test(c) && quotes % 2 === 0) return doubleTrailingBackslashes(escaped);
  }
  // PowerShell won't wrap this one, so wrap it here; `""` keeps the count odd
  // throughout, which stops it from ever adding quotes of its own.
  return `"${doubleTrailingBackslashes(s.replace(/(\\*)"/g, '$1$1""'))}"`;
}

// Quote one argument. `force` quotes even a word that is safe bare.
function quoteArg(value, shell, { force = false } = {}) {
  const s = String(value);
  if (/^"[^"]+"$/.test(s)) return s; // the config's author already quoted it
  const { bare, active } = RULES[shell];
  // PowerShell splits a bare `-Dname.key=v` at the dot.
  const splitsAtDot = shell === 'powershell' && s.startsWith('-') && s.includes('.');
  if (!force && bare.test(s) && !splitsAtDot) return s;
  if (shell === 'cmd') return `"${s.replace(/"/g, '\\"')}"`;
  if (s !== '' && !active.test(s)) return `"${s}"`;
  return shell === 'powershell' ? psLiteral(psNativeArgument(s)) : `'${s.replace(/'/g, "'\\''")}'`;
}

// Double quotes around a word whose variables the shell should still expand.
function quoteExpandable(value, shell) {
  const s = String(value);
  if (/^"[^"]+"$/.test(s)) return s;
  return `"${s.replace(/"/g, shell === 'powershell' ? '\\`"' : '\\"')}"`;
}

// The word in command position. PowerShell reads a quoted first word as a string
// to print, not a program to run, unless `&` precedes it.
function quoteProgram(value, shell) {
  const s = String(value);
  if (shell !== 'powershell') return quoteArg(s, shell);
  if (RULES.powershell.bare.test(s)) return s;
  if (/^"[^"]+"$/.test(s)) return `& ${s}`;
  return `& ${RULES.powershell.active.test(s) ? psLiteral(s) : `"${s}"`}`;
}

function commandLine(argv, shell) {
  const [program, ...args] = argv;
  return [quoteProgram(program, shell), ...args.map((a) => quoteArg(a, shell))].join(' ');
}

module.exports = { shellFor, psLiteral, quoteArg, quoteExpandable, quoteProgram, commandLine };
