const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');

let worker, repo, SQL, nextId = 1;
const call = (method, args) => new Promise((resolve) => {
  const id = nextId++;
  const onMessage = (msg) => { if (msg.id === id) { worker.off('message', onMessage); resolve(msg.result); } };
  worker.on('message', onMessage);
  worker.postMessage({ id, method, repo, args });
});
const createDb = (file, sql) => {
  const db = new SQL.Database();
  db.exec(sql);
  fs.writeFileSync(path.join(repo, file), db.export());
  db.close();
};
const readDb = (file, sql) => {
  const db = new SQL.Database(fs.readFileSync(path.join(repo, file)));
  try { return db.exec(sql)[0]?.values ?? []; } finally { db.close(); }
};

before(async () => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-db-'));
  SQL = await require('sql.js')();
  worker = new Worker(path.join(__dirname, '../src/main/db-worker.js'));
});
after(async () => {
  await worker.terminate();
  fs.rmSync(repo, { recursive: true, force: true });
});

test('a real column named rowid does not widen an edit to several rows', async () => {
  const file = 'shadow.db';
  createDb(file, "CREATE TABLE t(rowid TEXT, v INTEGER); INSERT INTO t VALUES('k',1),('k',2)");
  await call('db-open', { file });
  const page = await call('db-table', { file, table: 't' });
  await call('db-update-cell', { file, table: 't', rowid: page.rows[0].rowid, column: 'v', value: '9' });
  assert.deepEqual((await call('db-table', { file, table: 't' })).rows.map((r) => r.cells[1]), [9, 2]);
});

test('64-bit integers identify and store exactly', async () => {
  const file = 'big.db';
  createDb(file, 'CREATE TABLE t(id INTEGER PRIMARY KEY, v BIGINT); INSERT INTO t VALUES(1234567890123456789, 1)');
  await call('db-open', { file });
  const { rowid } = (await call('db-table', { file, table: 't' })).rows[0];
  assert.deepEqual(rowid, { __int: '1234567890123456789' });
  const res = await call('db-update-cell', { file, table: 't', rowid, column: 'v', value: '9007199254740995' });
  assert.deepEqual(res, { ok: true, value: { __int: '9007199254740995' } });
  assert.equal((await call('db-save', { file })).ok, true);
  assert.deepEqual(readDb(file, 'SELECT CAST(id AS TEXT), CAST(v AS TEXT) FROM t'), [['1234567890123456789', '9007199254740995']]);
});

test('an edit whose row is gone fails instead of reporting success', async () => {
  const file = 'gone.db';
  createDb(file, 'CREATE TABLE t(v); INSERT INTO t VALUES(1)');
  await call('db-open', { file });
  assert.equal((await call('db-update-cell', { file, table: 't', rowid: 99, column: 'v', value: '2' })).ok, false);
  assert.equal((await call('db-open', { file })).dirty, false);
});

test('generated columns line up with their values and are flagged', async () => {
  const file = 'gen.db';
  createDb(file, "CREATE TABLE t(a, g GENERATED ALWAYS AS (a * 2), b); INSERT INTO t(a, b) VALUES(1, 'bee')");
  await call('db-open', { file });
  const page = await call('db-table', { file, table: 't' });
  assert.deepEqual(page.columns.map((c) => [c.name, c.generated]), [['a', false], ['g', true], ['b', false]]);
  assert.deepEqual(page.rows[0].cells, [1, 2, 'bee']);
});

test('insert leaves omitted columns to their defaults', async () => {
  const file = 'ins.db';
  createDb(file, "CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT 'n', req TEXT NOT NULL); CREATE TABLE d(a DEFAULT 5)");
  await call('db-open', { file });
  assert.equal((await call('db-insert-row', { file, table: 't', values: { req: 'x' } })).ok, true);
  assert.equal((await call('db-insert-row', { file, table: 'd', values: {} })).ok, true);
  assert.deepEqual((await call('db-table', { file, table: 't' })).rows[0].cells, [1, 'n', 'x']);
  assert.deepEqual((await call('db-table', { file, table: 'd' })).rows[0].cells, [5]);
});

test('a script that fails part-way, or a header PRAGMA, still marks the file unsaved', async () => {
  const file = 'sql.db';
  createDb(file, 'CREATE TABLE t(v)');
  await call('db-open', { file });
  assert.equal((await call('db-query', { file, sql: 'SELECT * FROM t' })).readonly, true);
  assert.equal((await call('db-open', { file })).dirty, false);
  const failed = await call('db-query', { file, sql: 'INSERT INTO t VALUES(2); selec x' });
  assert.equal(failed.ok, false);
  assert.equal(failed.changed, true);
  assert.equal((await call('db-open', { file })).dirty, true);
  await call('db-save', { file });
  assert.equal((await call('db-query', { file, sql: 'PRAGMA user_version=7' })).readonly, false);
  await call('db-save', { file });
  assert.deepEqual(readDb(file, 'PRAGMA user_version'), [[7]]);
});

test('unsaved edits survive closing the view and switching folder', async () => {
  const file = 'keep.db';
  createDb(file, 'CREATE TABLE t(v)');
  await call('db-open', { file });
  await call('db-insert-row', { file, table: 't', values: { v: 'kept' } });
  await call('db-close', { file });
  await call('close-clean', {});
  assert.equal((await call('db-open', { file })).dirty, true);
  assert.deepEqual((await call('db-table', { file, table: 't' })).rows[0].cells, ['kept']);
});

test('a database with a pending write-ahead log is read-only', async () => {
  const file = 'wal.db';
  createDb(file, 'CREATE TABLE t(v)');
  fs.writeFileSync(path.join(repo, file + '-wal'), 'pending');
  assert.equal((await call('db-open', { file })).readOnly, true);
  assert.equal((await call('db-table', { file, table: 't' })).editable, false);
  assert.equal((await call('db-insert-row', { file, table: 't', values: {} })).ok, false);
  assert.equal((await call('db-query', { file, sql: 'INSERT INTO t VALUES(1)' })).ok, false);
  assert.equal((await call('db-query', { file, sql: 'SELECT * FROM t' })).ok, true);
});

test('save refuses to replace a file that changed on disk unless forced', async () => {
  const file = 'conflict.db';
  createDb(file, 'CREATE TABLE t(v)');
  await call('db-open', { file });
  await call('db-insert-row', { file, table: 't', values: { v: 'mine' } });
  createDb(file, 'CREATE TABLE t(v); CREATE TABLE other(x); CREATE TABLE more(x)');
  assert.equal((await call('db-save', { file })).conflict, true);
  assert.equal((await call('db-save', { file, force: true })).ok, true);
  assert.deepEqual(readDb(file, 'SELECT v FROM t'), [['mine']]);
});
