const { parentPort } = require('worker_threads');
const path = require('path');
const fs = require('fs');
const {
  isSqliteBuffer, engineForFile, quoteIdent, quoteLiteral, rowIdentity, rowidAliasFor,
  buildSelect, buildCount, buildUpdate, buildInsert, buildDelete,
  coerceInput, isReadOnlySql,
} = require('./db-sql');
const { writeFileAtomic } = require('./atomic-write');

// --- database viewer/editor (worker side) ---
// All sql.js work runs here, on a worker thread, so a slow query or a
// multi-megabyte database load never blocks the main process (which must stay
// responsive to relay PTY output and every other IPC). db.js is the thin
// main-side proxy: it forwards each renderer call as a { id, method, args }
// message and resolves the matching { id, result } reply.
//
// The worker is stateful on purpose: `open` keeps each database (and its
// unsaved edits) in memory across calls, exactly as db.js did in-process.
// `repo` rides along on every request rather than being queried from here —
// the worker has no access to main's repo module.

const PAGE_SIZE = 200; // rows fetched per page (offset paging in the renderer)
const MAX_DB_FILE_BYTES = 100 * 1024 * 1024; // 100 MB cap before loading into sql.js WASM
const PENDING_LOG_ERROR = 'Another program has this database open with unmerged changes (-wal or -journal file). Close it there, then reopen the file here.';
const MAX_QUERY_ROWS = 2000; // cap arbitrary SQL query output to prevent IPC/renderer OOM

let SQL = null;          // the sql.js namespace, initialized once on first open
const open = new Map();  // absPath -> { db, dirty, readOnly, stamp, meta: Map<table, tableMeta> }
let repoPath = null;     // set from the incoming message before dispatch

async function ensureSql() {
  if (SQL) return SQL;
  const initSqlJs = require('sql.js');
  const dir = path.dirname(require.resolve('sql.js'));
  SQL = await initSqlJs({ locateFile: (f) => path.join(dir, f) });
  return SQL;
}

function resolveInRepo(file) {
  if (!repoPath) return null;
  const abs = path.join(repoPath, file);
  const inside = path.relative(repoPath, abs);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return null;
  return abs;
}

function closeDb(file) {
  const abs = resolveInRepo(file);
  if (!abs) return { ok: true };
  const st = open.get(abs);
  if (st && !st.dirty) { // unsaved edits stay in memory for when the file is reopened
    try { st.db.close(); } catch { /* already freed */ }
    open.delete(abs);
  }
  return { ok: true };
}

// Free every database without unsaved edits. Runs on each folder or worktree switch,
// and merely selecting a session must not throw work away.
function closeClean() {
  for (const [abs, st] of open) {
    if (st.dirty) continue;
    try { st.db.close(); } catch { /* already freed */ }
    open.delete(abs);
  }
  return { ok: true };
}

// A BLOB comes back from sql.js as a Uint8Array; it can't be edited inline and
// shouldn't be shoved through IPC as raw bytes, so collapse it to a labeled
// placeholder the renderer renders read-only. An integer a Number can't hold exactly
// travels as its digits, so it survives the trip back as a row identity.
function cellOut(v) {
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : { __int: String(v) };
  if (v instanceof Uint8Array) return { __blob: v.length };
  return v; // number | string | null
}

function cellIn(v) {
  return v && typeof v === 'object' && '__int' in v ? BigInt(v.__int) : v;
}

const execBig = (st, sql) => st.db.exec(sql, undefined, { useBigInt: true });

// SQLite keeps committed rows in a side file while a WAL database is in use, and the
// undo data of an interrupted write in a journal. This in-memory copy sees neither,
// and replacing the main file under them loses or corrupts data.
function hasPendingLog(abs) {
  return ['-wal', '-journal'].some((suffix) => {
    try { return fs.statSync(abs + suffix).size > 0; } catch { return false; }
  });
}

function fileStamp(abs) {
  try { const { size, mtimeMs } = fs.statSync(abs); return `${size}:${mtimeMs}`; } catch { return ''; }
}

// Tables/views in the database, tables first then views, user objects only.
function readSchema(st) {
  const res = st.db.exec(
    "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY type='view', name"
  );
  const items = [];
  if (res[0]) for (const [name, type] of res[0].values) items.push({ name, type });
  return items;
}

// Columns + the chosen row-identity for one table, cached per open database. A
// view (or a table with no usable identity) is flagged non-editable so the
// renderer shows it read-only instead of offering edits that can't target a row.
function tableMeta(st, table) {
  if (st.meta.has(table)) return st.meta.get(table);
  const info = st.db.exec(`PRAGMA table_xinfo(${quoteIdent(table)})`);
  const columns = [];
  if (info[0]) for (const row of info[0].values) {
    // PRAGMA table_xinfo columns: cid, name, type, notnull, dflt_value, pk, hidden
    // (1 = a virtual table's hidden column, 2/3 = generated).
    if (row[6] === 1) continue;
    columns.push({ name: row[1], type: row[2] || '', notnull: !!row[3], hasDefault: row[4] != null, pk: !!row[5], generated: row[6] > 1 });
  }
  let rowidName = rowidAliasFor(columns);
  try { if (rowidName) st.db.exec(`SELECT ${rowidName} FROM ${quoteIdent(table)} LIMIT 1`); }
  catch { rowidName = ''; } // WITHOUT ROWID table, or a view
  const typeRes = st.db.exec(`SELECT type FROM sqlite_master WHERE name = ${quoteLiteral(table)}`);
  const objType = typeRes[0] ? typeRes[0].values[0][0] : 'table';
  const identity = rowIdentity(columns, rowidName);
  const editable = !st.readOnly && objType === 'table' && identity.kind !== 'all';
  const meta = { columns, identity, rowidName, editable, objType };
  st.meta.set(table, meta);
  return meta;
}

function getState(file) {
  const abs = resolveInRepo(file);
  if (!abs) return { error: 'Invalid path' };
  const st = open.get(abs);
  if (!st) return { error: 'Database is not open' };
  return { abs, st };
}

// Open (or reuse) a database file. A file with unsaved edits is reused as-is; an
// unmodified one is re-read from disk so external changes show. Non-SQLite files
// never open — a recognized engine is reported so the renderer can explain it.
async function openDb(file) {
  const abs = resolveInRepo(file);
  if (!abs) return { ok: false, error: 'Invalid path' };
  const engine = engineForFile(file);

  let st = open.get(abs);
  if (st && !st.dirty) { try { st.db.close(); } catch { /* freed */ } open.delete(abs); st = null; }

  if (!st) {
    let bytes, stamp, readOnly;
    try {
      const stat = fs.statSync(abs);
      if (stat.size > MAX_DB_FILE_BYTES) {
        return { ok: false, error: `Database file is too large (${Math.round(stat.size / (1024 * 1024))} MB; limit is ${MAX_DB_FILE_BYTES / (1024 * 1024)} MB)` };
      }
      stamp = fileStamp(abs);
      readOnly = hasPendingLog(abs);
      bytes = fs.readFileSync(abs);
    } catch (e) { return { ok: false, error: e.message }; }
    if (!isSqliteBuffer(bytes)) {
      // Recognized non-SQLite engine → name it; otherwise a generic rejection.
      if (engine && !engine.editable) return { ok: false, editable: false, engine: { id: engine.id, label: engine.label } };
      return { ok: false, error: 'Not a SQLite database (unrecognized file header)' };
    }
    try {
      await ensureSql();
      st = { db: new SQL.Database(bytes), dirty: false, readOnly, stamp, meta: new Map() };
      open.set(abs, st);
    } catch (e) { return { ok: false, error: e.message }; }
  }

  const label = engine ? engine.label : 'SQLite';
  return { ok: true, editable: true, engine: { id: engine ? engine.id : 'sqlite', label }, dirty: st.dirty, readOnly: st.readOnly, path: abs, schema: readSchema(st) };
}

// One page of a table/view: column metadata, the rows (each with its rowid when
// available, for later edits), the total row count, and whether it's editable.
function loadTable(file, table, page = 0) {
  const { st, error } = getState(file);
  if (error) return { ok: false, error };
  try {
    const meta = tableMeta(st, table);
    const total = st.db.exec(buildCount(table))[0].values[0][0];
    const offset = Math.max(0, page | 0) * PAGE_SIZE;
    const res = execBig(st, buildSelect(table, {
      columns: meta.columns.map((c) => c.name), limit: PAGE_SIZE, offset, rowidName: meta.rowidName,
    }));
    const rows = [];
    if (res[0]) for (const v of res[0].values) {
      const rowid = meta.rowidName ? cellOut(v[0]) : null;
      const cells = (meta.rowidName ? v.slice(1) : v).map(cellOut);
      rows.push({ rowid, cells });
    }
    return {
      ok: true, table, page, pageSize: PAGE_SIZE, total,
      columns: meta.columns, editable: meta.editable, readOnly: st.readOnly, objType: meta.objType,
      identity: meta.identity, rows,
    };
  } catch (e) { return { ok: false, error: e.message }; }
}

// WHERE-clause bind values for one row, from the identity kind chosen at load.
function identityParams(meta, rowid, originalRow) {
  if (meta.identity.kind === 'rowid') return [cellIn(rowid)];
  return meta.identity.cols.map((c) => (originalRow ? cellIn(originalRow[c]) : null));
}

// Run a statement meant for exactly one row, undoing it when it touched none (the row
// is gone or changed) or several.
function runOnOneRow(st, sql, params) {
  st.db.run('SAVEPOINT one_row');
  try {
    st.db.run(sql, params);
    const n = st.db.getRowsModified();
    if (n !== 1) throw new Error(n ? `This would change ${n} rows` : 'The row was not found; reload the table');
    st.db.run('RELEASE one_row');
  } catch (e) {
    try { st.db.run('ROLLBACK TO one_row'); st.db.run('RELEASE one_row'); } catch { /* the failure already ended the transaction */ }
    throw e;
  }
}

function updateCell(file, table, rowid, originalRow, column, value) {
  const { st, error } = getState(file);
  if (error) return { ok: false, error };
  try {
    const meta = tableMeta(st, table);
    if (!meta.editable) return { ok: false, error: 'This object is read-only' };
    const col = meta.columns.find((c) => c.name === column);
    const coerced = coerceInput(value, col ? col.type : '');
    const sql = buildUpdate(table, column, meta.identity.cols, meta.identity.kind);
    runOnOneRow(st, sql, [coerced, ...identityParams(meta, rowid, originalRow)]);
    st.dirty = true;
    return { ok: true, value: cellOut(coerced) };
  } catch (e) { return { ok: false, error: e.message }; }
}

function insertRow(file, table, values) {
  const { st, error } = getState(file);
  if (error) return { ok: false, error };
  try {
    const meta = tableMeta(st, table);
    if (!meta.editable) return { ok: false, error: 'This object is read-only' };
    // Only what was supplied: binding NULL to the rest would bypass their defaults.
    const cols = meta.columns.filter((c) => values && values[c.name] != null);
    st.db.run(buildInsert(table, cols.map((c) => c.name)), cols.map((c) => coerceInput(values[c.name], c.type)));
    st.dirty = true;
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
}

function deleteRow(file, table, rowid, originalRow) {
  const { st, error } = getState(file);
  if (error) return { ok: false, error };
  try {
    const meta = tableMeta(st, table);
    if (!meta.editable) return { ok: false, error: 'This object is read-only' };
    runOnOneRow(st, buildDelete(table, meta.identity.cols, meta.identity.kind), identityParams(meta, rowid, originalRow));
    st.dirty = true;
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
}

// What a statement can move without isReadOnlySql noticing: a write before a later
// statement's error, or a PRAGMA that sets a header field.
function changeMark(st) {
  const one = (sql) => { const r = st.db.exec(sql); return r[0] ? r[0].values[0][0] : ''; };
  return [one('SELECT total_changes()'), ...['schema_version', 'user_version', 'application_id'].map((p) => one(`PRAGMA ${p}`))].join('|');
}

// Run arbitrary SQL from the console. A write query dirties the database and
// invalidates the cached table metadata (the schema may have changed); the last
// result set (if any) is returned for display. A script that fails part-way reports
// `changed` too: the statements before the error did run.
function runQuery(file, sql) {
  const { st, error } = getState(file);
  if (error) return { ok: false, error };
  if (st.readOnly && !isReadOnlySql(sql)) return { ok: false, error: PENDING_LOG_ERROR };
  let before = '';
  const noteChanges = (assumed) => {
    const changed = assumed || changeMark(st) !== before;
    if (changed && !st.readOnly) { st.dirty = true; st.meta.clear(); }
    return changed;
  };
  try {
    before = changeMark(st);
    const res = execBig(st, sql);
    const rowsModified = st.db.getRowsModified();
    const readonly = st.readOnly || !noteChanges(!isReadOnlySql(sql));
    let truncated = false;
    const results = res.map((r) => {
      const slice = r.values.length > MAX_QUERY_ROWS ? (truncated = true, r.values.slice(0, MAX_QUERY_ROWS)) : r.values;
      return { columns: r.columns, rows: slice.map((row) => row.map(cellOut)) };
    });
    return { ok: true, results, truncated, rowsModified, readonly, schema: readSchema(st) };
  } catch (e) {
    const failed = { ok: false, error: e.message };
    try { return !st.readOnly && noteChanges(false) ? { ...failed, changed: true, schema: readSchema(st) } : failed; }
    catch { return failed; }
  }
}

// `force` overwrites a file that changed on disk since it was opened; a pending log
// is never overridden.
function saveDb(file, force) {
  const { abs, st, error } = getState(file);
  if (error) return { ok: false, error };
  if (st.readOnly || hasPendingLog(abs)) return { ok: false, error: PENDING_LOG_ERROR };
  if (!force && fileStamp(abs) !== st.stamp) return { ok: false, conflict: true, error: 'The file changed on disk' };
  try {
    const u8 = st.db.export();
    writeFileAtomic(abs, Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength));
    st.stamp = fileStamp(abs);
    st.dirty = false;
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
}

const methods = {
  'db-open': ({ file }) => openDb(file),
  'db-close': ({ file }) => closeDb(file),
  'db-table': ({ file, table, page }) => loadTable(file, table, page),
  'db-update-cell': ({ file, table, rowid, originalRow, column, value }) =>
    updateCell(file, table, rowid, originalRow, column, value),
  'db-insert-row': ({ file, table, values }) => insertRow(file, table, values),
  'db-delete-row': ({ file, table, rowid, originalRow }) => deleteRow(file, table, rowid, originalRow),
  'db-query': ({ file, sql }) => runQuery(file, sql),
  'db-save': ({ file, force }) => saveDb(file, force),
  'close-clean': () => closeClean(),
};

parentPort.on('message', async ({ id, method, repo, args }) => {
  repoPath = repo || null;
  let result;
  try { result = await methods[method](args || {}); }
  catch (e) { result = { ok: false, error: e && e.message ? e.message : String(e) }; }
  parentPort.postMessage({ id, result, openCount: open.size });
});
