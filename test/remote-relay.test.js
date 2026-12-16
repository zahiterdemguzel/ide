const { test } = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');
const { startRelay } = require('../server/relay');

function open(url) {
  const ws = new WebSocket(url);
  const queue = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    const w = waiters.shift();
    if (w) w(msg); else queue.push(msg);
  });
  return new Promise((resolve, reject) => {
    ws.on('error', reject);
    ws.on('open', () => resolve({
      ws,
      send: (m) => ws.send(JSON.stringify(m)),
      next: () => queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r)),
    }));
  });
}

function closeCode(url) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    ws.on('error', () => {}); // a rejected upgrade also emits error; the close code is what we want
    ws.on('close', (code) => resolve(code));
  });
}

// The ws accept path must validate the room the same way the HTTP-routing path does,
// or it becomes an unbounded room-creation hole the routing path thinks it closed.
test('a malformed room id is rejected, not vivified into a room', async () => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  try {
    assert.equal(await closeCode(`ws://127.0.0.1:${relay.port}/?room=r2&role=mobile`), 4000); // too short
    assert.equal(await closeCode(`ws://127.0.0.1:${relay.port}/?room=has%20space&role=mobile`), 4000);
    assert.equal(await closeCode(`ws://127.0.0.1:${relay.port}/?room=abcdefgh&role=bogus`), 4000);
  } finally { await relay.close(); }
});

// A room admits only so many phones; past the cap a new client is refused, not buffered.
test('a room refuses clients past its cap', async () => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1', maxClientsPerRoom: 2 });
  try {
    const base = `ws://127.0.0.1:${relay.port}/?room=capsroom&role=mobile`;
    const a = await open(base);
    const b = await open(base);
    assert.equal(await closeCode(base), 4003); // third is turned away
    a.ws.close();
    b.ws.close();
  } finally { await relay.close(); }
});

test('relay forwards frames both ways without inspecting them', async () => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  try {
    const base = `ws://127.0.0.1:${relay.port}/?room=abcdefgh`;
    const desktop = await open(`${base}&role=desktop`);
    const mobile = await open(`${base}&role=mobile`);

    // The desktop speaks first in the IDE protocol, so it must be told a phone is
    // there before that phone sends anything — otherwise both wait forever.
    const joined = await desktop.next();
    assert.ok(joined.c); // clientId assigned by relay
    assert.equal(joined.joined, true);

    mobile.send({ t: 'auth', deviceToken: 'x' });
    const env = await desktop.next();
    assert.equal(env.c, joined.c);
    assert.deepEqual(env.d, { t: 'auth', deviceToken: 'x' });

    desktop.send({ c: env.c, d: { t: 'auth-ok', deviceId: 'd1' } });
    assert.deepEqual(await mobile.next(), { t: 'auth-ok', deviceId: 'd1' });

    // client disconnect notifies the desktop
    mobile.ws.close();
    const gone = await desktop.next();
    assert.equal(gone.c, env.c);
    assert.equal(gone.gone, true);
  } finally { await relay.close(); }
});

// A desktop reconnecting (its socket dropped) inherits phones that are already
// connected. They are blocked waiting on a `hello` only a desktop sends, so the
// returning window has to learn they are there — otherwise they hang against a desktop
// that has never heard of them. It is the *same* window, so it replaces its own stale
// socket; a sibling window would carry a different instance id and be left alone.
// (A desktop that *leaves* is the other test below: its phones are dropped outright,
// and greet the next desktop by reconnecting.)
test('a desktop that replaces its own stale socket is told about the phones already in the room', async () => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  try {
    const base = `ws://127.0.0.1:${relay.port}/?room=rejoin-room`;
    const desktop = await open(`${base}&role=desktop&instance=win-1`);
    const mobile = await open(`${base}&role=mobile&instance=win-1`);
    const joined = await desktop.next();

    const replaced = new Promise((r) => desktop.ws.on('close', (code) => r(code)));
    const desktop2 = await open(`${base}&role=desktop&instance=win-1`);
    assert.equal(await replaced, 4001);

    const rejoined = await desktop2.next();
    assert.equal(rejoined.joined, true);
    assert.equal(rejoined.c, joined.c);

    // and it can reach that phone over the socket the phone never lost
    desktop2.send({ c: rejoined.c, d: { t: 'hello' } });
    assert.deepEqual(await mobile.next(), { t: 'hello' });
  } finally { await relay.close(); }
});

// The reason a room holds many desktops at all: the IDE runs several windows side by
// side, a phone pairs with the machine once, and each window has to stay reachable.
// Before instance ids, the second window to dial in evicted the first.
test('sibling windows share a room without evicting each other', async () => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  try {
    const base = `ws://127.0.0.1:${relay.port}/?room=many-windows`;
    const one = await open(`${base}&role=desktop&instance=win-1`);
    const gone = new Promise((r) => one.ws.on('close', () => r('closed')));
    const two = await open(`${base}&role=desktop&instance=win-2`);

    // A phone names the window it wants, and only that window hears it.
    const mobile = await open(`${base}&role=mobile&instance=win-2`);
    const joined = await two.next();
    mobile.send({ t: 'auth', deviceToken: 'x' });
    const env = await two.next();
    assert.equal(env.c, joined.c);
    assert.deepEqual(env.d, { t: 'auth', deviceToken: 'x' });

    two.send({ c: env.c, d: { t: 'auth-ok', deviceId: 'd1' } });
    assert.deepEqual(await mobile.next(), { t: 'auth-ok', deviceId: 'd1' });

    // The first window was never touched — no join, no frame, no eviction.
    assert.equal(await Promise.race([gone, Promise.resolve('alive')]), 'alive');
    assert.equal(one.ws.readyState, one.ws.OPEN);
  } finally { await relay.close(); }
});

// A phone's very first dial cannot name a window: the roster is fetched *over* the
// connection, so before it has one there is nothing to name. It gets the newest window
// and lists from there.
test('a phone that names no window gets the newest one', async () => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  try {
    const base = `ws://127.0.0.1:${relay.port}/?room=bootstrap`;
    await open(`${base}&role=desktop&instance=win-1`);
    const newest = await open(`${base}&role=desktop&instance=win-2`);

    const mobile = await open(`${base}&role=mobile`);
    const joined = await newest.next();
    assert.equal(joined.joined, true);

    newest.send({ c: joined.c, d: { t: 'hello' } });
    assert.deepEqual(await mobile.next(), { t: 'hello' });
  } finally { await relay.close(); }
});

// A phone that reconnects while the machine's app is closed dials an empty room and
// can name no window (DEFAULT_INSTANCE fallback). A restarted desktop mints a fresh
// instance id, so without adoption that waiter would match nothing and hang forever.
test('a phone waiting in an empty room is adopted by the first desktop to arrive', async () => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  try {
    const base = `ws://127.0.0.1:${relay.port}/?room=lonewait`;
    const mobile = await open(`${base}&role=mobile`); // empty room: falls back to DEFAULT_INSTANCE
    const desktop = await open(`${base}&role=desktop&instance=fresh-uuid`);

    const joined = await desktop.next();
    assert.equal(joined.joined, true);

    desktop.send({ c: joined.c, d: { t: 'hello' } });
    assert.deepEqual(await mobile.next(), { t: 'hello' });
  } finally { await relay.close(); }
});

// But a phone that *named* a window keeps waiting for that exact one — a sibling
// arriving must not steal it.
test('a phone waiting on a named window is not adopted by a different one', async () => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  try {
    const base = `ws://127.0.0.1:${relay.port}/?room=namedwait`;
    const mobile = await open(`${base}&role=mobile&instance=win-a`);
    const other = await open(`${base}&role=desktop&instance=win-b`);
    const wanted = await open(`${base}&role=desktop&instance=win-a`);

    const joined = await wanted.next();
    assert.equal(joined.joined, true);
    wanted.send({ c: joined.c, d: { t: 'hello' } });
    assert.deepEqual(await mobile.next(), { t: 'hello' });
    other.ws.close();
  } finally { await relay.close(); }
});

// Closing one window must not knock the phones off its siblings — the room outlives
// any one of them.
test('mobile sockets are closed when their own desktop leaves, and only theirs', async () => {
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  try {
    const base = `ws://127.0.0.1:${relay.port}/?room=siblings`;
    const one = await open(`${base}&role=desktop&instance=win-1`);
    await open(`${base}&role=desktop&instance=win-2`);
    const onOne = await open(`${base}&role=mobile&instance=win-1`);
    const onTwo = await open(`${base}&role=mobile&instance=win-2`);

    const closed = new Promise((r) => onOne.ws.on('close', (code) => r(code)));
    const survivor = new Promise((r) => onTwo.ws.on('close', () => r('closed')));
    one.ws.close();

    assert.equal(await closed, 4002);
    assert.equal(await Promise.race([survivor, Promise.resolve('alive')]), 'alive');
  } finally { await relay.close(); }
});

test('mobile disconnecting from an empty room cleans up the room entry', async () => {
  const http = require('http');
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  const health = () => new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${relay.port}/healthz`, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve(body));
    }).on('error', reject);
  });
  try {
    const mobile = await open(`ws://127.0.0.1:${relay.port}/?room=emptyroom1&role=mobile`);
    assert.match(await health(), /rooms=1/);
    const closed = new Promise((r) => mobile.ws.on('close', r));
    mobile.ws.close();
    await closed;
    // Give the relay's server-side close handler a tick to clean up.
    await new Promise((r) => setTimeout(r, 20));
    assert.match(await health(), /rooms=0/);
  } finally { await relay.close(); }
});

test('demuxer handles HTTP request head split across CRLFCRLF boundary', async () => {
  const net = require('net');
  const relay = await startRelay({ port: 0, host: '127.0.0.1' });
  try {
    const response = await new Promise((resolve, reject) => {
      const sock = net.connect(relay.port, '127.0.0.1', () => {
        sock.write('GET /healthz HTTP/1.1\r\nHost: relay\r');
        setTimeout(() => sock.write('\n\r\n'), 10);
      });
      let out = '';
      sock.on('data', (c) => { out += c; });
      sock.on('end', () => resolve(out));
      sock.on('error', reject);
    });
    assert.match(response, /ide-relay ok rooms=0/);
  } finally { await relay.close(); }
});

test('tunnel aborts slow browser download when socket buffer exceeds cap', async () => {
  const net = require('net');
  const relay = await startRelay({ port: 0, host: '127.0.0.1', maxTunnelSocketBuffer: 1024 });
  try {
    const desktop = await open(`ws://127.0.0.1:${relay.port}/?room=slowroom&role=desktop&instance=win-1`);
    const sock = net.connect(relay.port, '127.0.0.1', () => {
      sock.pause(); // stop reading so writes pile up in the relay's socket buffer
      sock.write('GET / HTTP/1.1\r\nHost: relay\r\nCookie: _idetunnel=slowroom.win-1.3000\r\n\r\n');
    });
    sock.on('error', () => {});

    const opened = await desktop.next();
    assert.equal(opened.t, 'open');
    await desktop.next(); // request head data frame

    // Flood 256KB chunks until the relay's socket writableLength exceeds 1024 bytes and aborts.
    const big = Buffer.alloc(256 * 1024, 65).toString('base64');
    let closedFrame = null;
    const waitClose = (async () => {
      while (!closedFrame) {
        const msg = await desktop.next();
        if (msg.t === 'close') closedFrame = msg;
      }
    })();
    for (let i = 0; i < 64 && !closedFrame; i++) {
      desktop.send({ h: opened.h, t: 'data', b: big });
      await new Promise((r) => setTimeout(r, 5));
    }
    await waitClose;
    assert.equal(closedFrame.h, opened.h);
    assert.equal(closedFrame.t, 'close');
    sock.destroy();
  } finally { await relay.close(); }
});
