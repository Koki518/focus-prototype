/* Connection of a group session: sends and receives room messages, encrypted with js/room-crypto.js.
   Two ways to carry them:
   - mqtt:  a free public MQTT server (works between phones);
   - local: a BroadcastChannel (only between tabs of one browser; for tests, or when the server is unreachable).
   The page loads it as window.GroupNet; Node loads it with require('./js/group-net') for the tests. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./room-crypto'));
  else root.GroupNet = factory(root.RoomCrypto);
})(typeof self !== 'undefined' ? self : this, function (RoomCrypto) {
  'use strict';

  // Encrypts what is sent and checks what is received. Messages keep their order in both directions.
  // onMessage(sub, data) gets only messages made with this room's key; it may return a promise.
  function secureChannel(key, goneSub, gone, onMessage, onError) {
    const report = onError || (() => {});
    let transport = null, closed = false, out = Promise.resolve(), inq = Promise.resolve();
    // Every message is encrypted with a fresh random IV, so the same text twice is the same message
    // (it came through two brokers, or a broker replayed it on reconnect).
    const seen = new Set(), seenOrder = [];
    const api = {
      get connected() { return !!transport && !closed && transport.connected; },
      attach(t) { transport = t; },
      pub(sub, data, retain) {
        out = out.then(async () => {
          const txt = await RoomCrypto.seal(key, sub, data == null ? { gone: true } : data);
          if (transport && !closed) transport.pub(sub, txt, retain);
        }).catch(report);
        return out;
      },
      // Encrypts a message now, to be sent later with sendNow (when there will be no time to encrypt).
      prepare(sub, data) { return RoomCrypto.seal(key, sub, data); },
      // Sends an already encrypted message at once (e.g. while the page is being hidden or closed).
      sendNow(sub, txt, retain) { if (transport && !closed) transport.pub(sub, txt, retain); },
      // "I left": sent at once, without waiting for encryption (used when the page closes).
      sayGone() { if (transport && !closed) transport.pub(goneSub, gone, true); },
      close() {
        out = out.then(() => { closed = true; if (transport) transport.close(); transport = null; });
        return out;
      },
      receive(sub, txt) {
        if (!txt || closed) return inq;   // empty messages cannot be checked, so they are ignored
        const id = sub + ' ' + txt;
        if (seen.has(id)) return inq;
        seen.add(id); seenOrder.push(id);
        if (seenOrder.length > 1000) seen.delete(seenOrder.shift());
        inq = inq.then(async () => {
          let data;
          try { data = await RoomCrypto.open(key, sub, txt); } catch (e) { return; }   // not from this room
          if (!closed) await onMessage(sub, data);
        }).catch(report);
        return inq;
      },
    };
    return api;
  }

  // MQTT transport. Connects to every broker at the same time and sends each message to all of them.
  // Two phones then meet as long as there is one broker both can reach, even if one network blocks or
  // slows down the other broker. (Before, a slow broker made a phone switch to the next one, and two
  // phones could end up on different brokers, both "Live", never seeing each other.)
  // The same message arriving from two brokers is delivered once (see secureChannel.receive).
  function mqttTransport(o) {
    const clients = [];
    let giveUp = null, everConnected = false;
    const anyConnected = () => clients.some((c) => c.connected);
    const api = {
      get connected() { return anyConnected(); },
      pub(sub, txt, retain) {
        for (const c of clients) {
          // while a broker is unreachable, its messages wait in the library and go out when it is back
          try { c.publish(o.base + '/' + sub, txt, { qos: 0, retain: !!retain }); } catch (e) { /* presence is re-sent every 5 s */ }
        }
      },
      close() {
        clearTimeout(giveUp);
        for (const c of clients.splice(0)) { try { c.end(false); } catch (e) { /* already closed */ } }
      },
    };
    const status = () => o.onStatus(anyConnected() ? 'Live' : everConnected ? 'Reconnecting…' : 'Connecting…');
    for (const url of o.brokers) {
      const c = o.mqtt.connect(url, {
        clientId: 'stpd_' + o.memberId + '_' + o.randomId(4), clean: true, keepalive: 30, reconnectPeriod: 3000, connectTimeout: 8000,
        will: { topic: o.base + '/' + o.goneSub, payload: o.gone, qos: 0, retain: true },   // sent by the server if this phone drops off
      });
      clients.push(c);
      c.on('connect', () => {
        everConnected = true;
        c.subscribe(o.base + '/#', { qos: 0 });
        o.onStatus('Live');
        o.onConnect();   // the app re-sends its presence (and the host its settings), so this broker has them too
      });
      c.on('offline', status);
      c.on('close', status);
      c.on('message', (topic, payload) => {
        if (topic.startsWith(o.base + '/')) o.onRaw(topic.slice(o.base.length + 1), payload.toString());
      });
    }
    // no broker at all after 20 s: say so (the library keeps trying in the background)
    giveUp = setTimeout(() => { if (!anyConnected() && clients.length) o.onStatus('Could not connect'); }, 20000);
    return api;
  }

  // Same as MQTT, but only between tabs of this browser. Retained messages are replayed to tabs that join later.
  function localTransport(o) {
    const bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(o.channel || 'stpd-local') : null;
    const retained = new Map();
    const deliver = (m) => {
      if (m && typeof m.topic === 'string' && m.topic.startsWith(o.base + '/') && typeof m.data === 'string') o.onRaw(m.topic.slice(o.base.length + 1), m.data);
    };
    const api = {
      connected: true,
      pub(sub, txt, retain) {
        const m = { topic: o.base + '/' + sub, data: txt, retain: !!retain };
        if (m.retain) retained.set(m.topic, m.data);
        if (bc) bc.postMessage(m);
        deliver(m);
      },
      close() { if (bc) bc.close(); api.connected = false; },
    };
    if (bc) bc.onmessage = (ev) => {
      const m = ev.data; if (!m || typeof m !== 'object') return;
      if (m.type === 'sync') { if (m.base === o.base) for (const [t, d] of retained) bc.postMessage({ topic: t, data: d, retain: true }); return; }
      if (m.retain && typeof m.topic === 'string' && m.topic.startsWith(o.base + '/')) retained.set(m.topic, m.data);
      deliver(m);
    };
    setTimeout(() => {
      o.onStatus(o.degraded ? 'Offline: this device only' : 'Local test mode');
      if (bc) bc.postMessage({ type: 'sync', base: o.base });
      o.onConnect();
    }, 50);
    return api;
  }

  /**
   * Opens the connection to a room. Resolves to { connected, pub(sub, data, retain), sayGone(), close() }.
   * o.code, o.memberId, o.transport ('mqtt' | 'local'), o.brokers, o.randomId(n),
   * o.loadMqtt() -> Promise<mqtt library or null>, o.onMessage(sub, data), o.onStatus(text), o.onConnect(),
   * o.onFallback() (the MQTT library could not be loaded: tabs only), o.onError(err)
   */
  async function connectRoom(o) {
    o.onStatus('Connecting…');
    const room = await RoomCrypto.deriveRoom(o.code);
    const base = 'stpd/v2/' + room.topicId;
    const goneSub = 'members/' + o.memberId;
    const gone = await RoomCrypto.seal(room.key, goneSub, { gone: true });
    const net = secureChannel(room.key, goneSub, gone, o.onMessage, o.onError);
    const common = { base, memberId: o.memberId, goneSub, gone, randomId: o.randomId, onRaw: net.receive, onStatus: o.onStatus, onConnect: o.onConnect, channel: o.channel };
    const lib = o.transport === 'local' ? null : await o.loadMqtt();
    if (lib) net.attach(mqttTransport(Object.assign({ mqtt: lib, brokers: o.brokers }, common)));
    else {
      if (o.transport !== 'local' && o.onFallback) o.onFallback();
      net.attach(localTransport(Object.assign({ degraded: o.transport !== 'local' }, common)));
    }
    return net;
  }

  return { connectRoom, secureChannel, localTransport };
});
