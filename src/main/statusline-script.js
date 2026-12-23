// Runnable Claude Code statusLine command. Claude pipes the session's status JSON
// to this script's stdin on each refresh; whatever it prints becomes the line at
// the bottom of that session's terminal. It shows the live context-window fill,
// sums the session's cumulative tokens from the transcript and pairs them with
// Claude Code's own cumulative cost.
//
// main/statusline.js stages a copy of this file (and statusline-lib.js) on real
// disk and wires `node <thisfile>` into each session's `claude --settings`
// statusLine config — so it never touches the user's global settings.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  createSummary, addTranscriptText, serializeSummary, parseSummary, resolveContextUsage, formatStatusLine,
} = require('./statusline-lib');

const NEWLINE = 0x0a;

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  let data = {};
  // Strip a leading BOM some shells prepend, then parse; bad/empty stdin -> defaults.
  if (input.charCodeAt(0) === 0xFEFF) input = input.slice(1);
  try { data = JSON.parse(input); } catch {}

  // Tokens are cumulative-per-session, which Claude only exposes in the transcript
  // (the stdin `context_window` counts are *current context*, not the session
  // total). Cost is already cumulative on stdin, so take it verbatim.
  let tokens = 0;
  let lastContextTokens = null;
  if (data.transcript_path) {
    try {
      ({ totalTokens: tokens, lastContextTokens } = readTranscriptSummary(data.transcript_path));
    } catch {}
  }
  // The live context-window fill: Claude's stdin `context_window` when present,
  // else the transcript's latest call.
  const context = resolveContextUsage(data.context_window, lastContextTokens);
  const cost = data.cost && data.cost.total_cost_usd;
  const model = data.model && data.model.display_name;
  // Claude Code sets $COLUMNS to the terminal width before running this (stdout
  // is piped, so process.stdout.columns is unset); used to right-align the metrics.
  const width = parseInt(process.env.COLUMNS, 10);

  // Reserve a column at the right so the metrics aren't clipped flush against the
  // edge (the cost sits left of the token count, so the count takes any clipping).
  process.stdout.write(formatStatusLine({ model, tokens, cost, context, width, margin: 1 }));
  reportContext(process.argv[2], context);
});

// A long transcript is many megabytes and this runs on every refresh, so the summary
// so far is cached beside the script and only the lines appended since are read.
function readTranscriptSummary(transcriptPath) {
  const cacheDir = path.join(__dirname, 'cache');
  const cacheFile = path.join(cacheDir, crypto.createHash('sha1').update(transcriptPath).digest('hex') + '.json');
  let summary = null;
  try { summary = parseSummary(fs.readFileSync(cacheFile, 'utf8')); } catch {}
  const fd = fs.openSync(transcriptPath, 'r');
  try {
    // Read again from the last newline consumed: if it isn't there any more the file
    // was rewritten rather than appended to, and the cache is about something else.
    let fresh = summary && summary.offset > 0 ? readFrom(fd, summary.offset - 1) : null;
    if (fresh && fresh[0] === NEWLINE) fresh = fresh.subarray(1);
    else { summary = createSummary(); fresh = readFrom(fd, 0); }
    // Only whole lines; one still being written is picked up by the next refresh.
    const end = fresh.lastIndexOf(NEWLINE) + 1;
    if (end > 0) {
      addTranscriptText(summary, fresh.toString('utf8', 0, end));
      summary.offset += end;
      saveSummary(cacheDir, cacheFile, summary);
    }
  } finally { fs.closeSync(fd); }
  return summary;
}

function readFrom(fd, start) {
  const buffer = Buffer.alloc(Math.max(0, fs.fstatSync(fd).size - start));
  let filled = 0;
  while (filled < buffer.length) {
    const count = fs.readSync(fd, buffer, filled, buffer.length - filled, start + filled);
    if (!count) break;
    filled += count;
  }
  return buffer.subarray(0, filled);
}

// Renamed into place because refreshes can overlap. Best effort: without a cache the
// next refresh just reads the whole file.
function saveSummary(cacheDir, cacheFile, summary) {
  const tmp = `${cacheFile}.${process.pid}`;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(tmp, serializeSummary(summary));
    fs.renameSync(tmp, cacheFile);
  } catch { try { fs.rmSync(tmp, { force: true }); } catch {} }
}

// Hand the context gauge to the IDE (the session bar's badge) when the spawn
// gave a report URL. Fire-and-forget with a short timeout: the line above is
// already printed, and a slow or absent IDE must never stall Claude's refresh.
function reportContext(url, context) {
  if (!url || !/^http:\/\/127\.0\.0\.1:\d+\//.test(url) || !context) return;
  const req = require('http').request(url, { method: 'POST', timeout: 1000 });
  req.on('timeout', () => req.destroy());
  req.on('error', () => {});
  req.end(JSON.stringify(context));
}
