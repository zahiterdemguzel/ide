// The remote-client state machine, with no socket under it. One hub owns the
// pairing state, the set of authed clients and the broadcast fan-out; a client
// is just a `send` function plus the frames it hands back. Phones reach the
// desktop over the cloud relay (relay-client.js), and one broadcast reaches
// every one of them.

const proto = require('./protocol');
const auth = require('./auth-lib');
const { debugFor } = require('./debug');

const debug = debugFor('hub');

let nextClientNo = 1;

// opts: { invoke, deviceStore, appVersion, forward, p2p, onDisconnect, onClientsChanged, pairing }
function createHub(opts) {
  const { invoke, deviceStore, appVersion = '' } = opts;
  const pairing = opts.pairing || auth.createPairingState();
  const clients = new Set(); // authed clients
  const notifyClients = () => { if (opts.onClientsChanged) { try { opts.onClientsChanged(clients.size); } catch {} } };

  // Connect a transport. `send` takes a message object; `onDropped` is called when the
  // hub itself ends the client (its device was revoked). Returns the client: feed it
  // raw frames, close it when the socket dies.
  function connect(send, { onDropped } = {}) {
    // `watches` stays null until the client's first `watch` frame: null means an app
    // that predates stream filtering, which must keep receiving every stream event.
    const client = { deviceId: null, send, open: true, no: nextClientNo++, watches: null };
    const trace = (msg, fields) => debug(msg, { c: client.no, ...fields });

    const reply = (msg, json) => { if (client.open) send(msg, json); };
    trace('connect → hello');
    reply(proto.hello());

    async function handle(raw) {
      if (!client.open) return;
      const isObj = !!raw && typeof raw === 'object' && !Buffer.isBuffer(raw);
      const msg = proto.parseMessage(isObj ? raw : String(raw));
      if (!msg) {
        trace('rx bad-message', { bytes: isObj ? 0 : String(raw).length });
        return reply(proto.authErr(proto.ERR.BAD_MESSAGE));
      }
      trace('rx', { t: msg.t, ch: msg.ch, id: msg.id, port: msg.port });

      if (msg.t === 'pair') {
        // One socket carries one identity for its whole life. An already-identified
        // client that re-pairs would swap `client.deviceId` to a fresh device, and
        // `close()` would then release only the new one — stranding whatever the old
        // identity held (session control, PTY claim) forever.
        if (client.deviceId) {
          trace('pair rejected', { reason: 'already-identified', device: client.deviceId });
          return reply(proto.authErr(proto.ERR.BAD_MESSAGE));
        }
        if (!pairing.consume(msg.pairToken)) {
          trace('pair rejected', { reason: proto.ERR.BAD_TOKEN });
          return reply(proto.authErr(proto.ERR.BAD_TOKEN));
        }
        const { device, token } = auth.createDevice(deviceStore, msg.deviceName);
        client.deviceId = device.id;
        clients.add(client);
        notifyClients();
        trace('paired', { device: device.id, name: device.name, clients: clients.size });
        return reply(proto.paired(token, device.id));
      }
      if (msg.t === 'auth') {
        const device = auth.verifyDevice(deviceStore, msg.deviceToken);
        if (!device) {
          trace('auth rejected', { reason: proto.ERR.BAD_TOKEN });
          return reply(proto.authErr(proto.ERR.BAD_TOKEN));
        }
        // Re-auth on the same socket is legitimate — a desktop restart re-announces its
        // phones with a fresh `hello` and they re-auth without reconnecting — but only
        // to the SAME identity. A token resolving to a different device on an already
        // identified socket is an identity swap; refuse it (see the pair note above).
        if (client.deviceId && client.deviceId !== device.id) {
          trace('auth rejected', { reason: 'identity-swap', from: client.deviceId, to: device.id });
          return reply(proto.authErr(proto.ERR.BAD_MESSAGE));
        }
        client.deviceId = device.id;
        clients.add(client);
        notifyClients();
        trace('authed', { device: device.id, name: device.name, clients: clients.size });
        return reply(proto.authOk(device.id, appVersion));
      }

      if (!client.deviceId) {
        trace('rejected', { t: msg.t, reason: proto.ERR.NOT_AUTHED });
        return reply(proto.authErr(proto.ERR.NOT_AUTHED));
      }
      const ctx = { deviceId: client.deviceId };

      if (msg.t === 'watch') {
        // Opt in/out of one high-volume stream (a session's transcript, a terminal's
        // bytes). The first watch frame flips this client to filtered mode: from then
        // on it receives stream events only for ids it watches, so a chat's small
        // pushes never queue behind another session's terminal output.
        if (!proto.isStreamEvent(msg.ch)) {
          trace('watch denied', { ch: msg.ch, reason: 'not-a-stream' });
          return;
        }
        if (!client.watches) client.watches = new Set();
        const key = `${msg.ch}\n${msg.id}`;
        if (msg.on) client.watches.add(key); else client.watches.delete(key);
        trace('watch', { ch: msg.ch, id: msg.id, on: msg.on, watches: client.watches.size });
        return;
      }

      if (msg.t === 'req') {
        if (!proto.canCall('req', msg.ch)) {
          trace('req denied', { ch: msg.ch, reason: proto.ERR.CHANNEL_DENIED });
          return reply(proto.resErr(msg.id, proto.ERR.CHANNEL_DENIED));
        }
        const started = Date.now();
        try {
          const result = await invoke('req', msg.ch, msg.args, ctx);
          trace('req ok', { ch: msg.ch, id: msg.id, ms: Date.now() - started });
          const frame = proto.resOk(msg.id, result);
          // A response above the relay's frame cap (a read-asset of a huge binary)
          // would be rejected by the relay's ws receiver — and an unpatched relay
          // *crashes* on it, taking every room down. Never let one leave the desktop;
          // the caller gets a real error telling it to fetch in ranges instead.
          const json = JSON.stringify(frame);
          const bytes = Buffer.byteLength(json);
          if (bytes > proto.MAX_RES_BYTES) {
            trace('req oversized', { ch: msg.ch, id: msg.id, bytes });
            return reply(proto.resErr(msg.id, `Response too large for the relay — fetch it in chunks (read-asset-chunk). Channel: ${msg.ch}`));
          }
          reply(frame, json);
        } catch (err) {
          const error = String((err && err.message) || err);
          trace('req failed', { ch: msg.ch, id: msg.id, ms: Date.now() - started, error });
          reply(proto.resErr(msg.id, error));
        }
        return;
      }
      if (msg.t === 'send') {
        if (!proto.canCall('send', msg.ch)) {
          trace('send denied', { ch: msg.ch, reason: proto.ERR.CHANNEL_DENIED });
          return;
        }
        // `invoke` may return a promise; a `send` channel is fire-and-forget so it's
        // not awaited, but an unhandled rejection can crash the process under strict
        // mode — catch both the synchronous throw and the async rejection.
        try {
          Promise.resolve(invoke('send', msg.ch, msg.args, ctx)).catch((err) => {
            trace('send failed', { ch: msg.ch, error: String((err && err.message) || err) });
          });
          trace('send', { ch: msg.ch });
        } catch (err) {
          trace('send failed', { ch: msg.ch, error: String((err && err.message) || err) });
        }
        return;
      }

      // Direct-link signaling: the embedder injects `p2p` (p2p-host.js). The phone
      // proved itself on this socket, so it may ask for a peer connection; the link
      // that results authenticates again on its own before it carries anything.
      if (msg.t === 'rtc-offer' || msg.t === 'rtc-ice') {
        if (!opts.p2p) {
          trace('rtc denied', { reason: 'p2p-unavailable' });
          return reply(proto.rtcUnavailable());
        }
        trace('rtc signal', { t: msg.t });
        opts.p2p.signal(client.no, msg, reply);
        return;
      }

      // Port forwarding: the embedder injects `forward`; without it the feature
      // is off. open() mints a relay entry URL the phone's browser can reach.
      if (msg.t === 'fwd-open') {
        if (!opts.forward) {
          trace('fwd-open denied', { port: msg.port, reason: 'forwarding-disabled' });
          return reply(proto.fwdErr(msg.port, 'forwarding-disabled'));
        }
        try {
          const url = await opts.forward.open(msg.port, ctx, msg.path);
          trace('fwd-open ok', { port: msg.port, path: msg.path });
          reply(proto.fwdOk(msg.port, url));
        } catch (err) {
          const error = String((err && err.message) || err);
          trace('fwd-open failed', { port: msg.port, error });
          reply(proto.fwdErr(msg.port, error));
        }
        return;
      }
      if (msg.t === 'fwd-close') {
        trace('fwd-close', { port: msg.port });
        if (opts.forward) { try { await opts.forward.close(msg.port, ctx); } catch {} }
      }
    }

    function close() {
      if (!client.open) return;
      client.open = false;
      if (clients.delete(client)) notifyClients();
      // A negotiation still in flight dies with the socket carrying its signaling; a
      // direct link that already opened lives on — it is a client of its own.
      if (opts.p2p) { try { opts.p2p.release(client.no); } catch {} }
      // A device that vanishes (locked phone, dropped Wi-Fi) can't release what it
      // was holding, so tell the embedder which one left — but only once it's
      // really gone: the same device may hold another live socket (a reconnect).
      if (client.deviceId && opts.onDisconnect) {
        const stillHere = [...clients].some((c) => c.deviceId === client.deviceId);
        trace('closed', { device: client.deviceId, clients: clients.size, stillHere });
        if (!stillHere) { try { opts.onDisconnect(client.deviceId); } catch {} }
        return;
      }
      trace('closed', { device: client.deviceId, clients: clients.size });
    }

    client.drop = () => {
      trace('dropped', { device: client.deviceId });
      // What a phone with a revoked token gets on its next auth: it forgets the pairing.
      try { reply(proto.authErr(proto.ERR.BAD_TOKEN)); } catch { /* transport already dead */ }
      close();
      if (onDropped) onDropped();
    };

    return { handle, close, get deviceId() { return client.deviceId; } };
  }

  function broadcast(ch, payload) {
    if (!proto.isRemoteEvent(ch) || clients.size === 0) {
      if (debug.on && !proto.isRemoteEvent(ch)) debug('broadcast dropped', { ch, reason: 'not-a-remote-event' });
      return;
    }
    debug('broadcast', { ch, clients: clients.size });
    const msg = proto.ev(ch, payload);
    // A stream event goes only to the clients watching its id; a client that has never
    // sent a `watch` frame (`watches` still null — an older app) gets everything.
    const streamKey = proto.isStreamEvent(ch) ? `${ch}\n${payload && payload.id}` : null;
    // The hub is transport-agnostic: one client's `send` throwing (a dead or
    // backpressured socket in some transport) must not skip every client after it in
    // the Set, nor propagate out of whatever emitted the event.
    let json;
    for (const c of clients) {
      if (streamKey && c.watches && !c.watches.has(streamKey)) continue;
      if (json === undefined) json = JSON.stringify(msg);
      try { c.send(msg, json); } catch (err) { debug('broadcast send failed', { ch, error: String((err && err.message) || err) }); }
    }
  }

  // End every live client whose device matches — a revoked phone must lose the
  // connection it already holds, not just its next one.
  function dropDevices(shouldDrop) {
    for (const c of [...clients]) if (shouldDrop(c.deviceId)) c.drop();
  }

  return {
    connect,
    broadcast,
    dropDevices,
    pairing,
    clientCount: () => clients.size,
  };
}

module.exports = { createHub };
