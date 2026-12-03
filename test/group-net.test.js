'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { connectRoom, secureChannel } = require('../js/group-net');
const R = require('../js/room-crypto');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Fake transport that delivers each message to every connected channel, like the broker would.
function fakeBroker() {
  const peers = [], wire = [];
  return {
    wire,
    join(channel) {
      const t = { connected: true, pub(sub, txt) { wire.push({ sub, txt }); for (const p of peers) p.receive(sub, txt); }, close() { t.connected = false; } };
      peers.push(channel); channel.attach(t); return t;
    },
    inject(sub, txt) { for (const p of peers) p.receive(sub, txt); },
  };
}

test('messages arrive decrypted and in the order they were sent', async () => {
  const { key } = await R.deriveRoom('ABCDEFGH');
  const got = [], broker = fakeBroker();
  const a = secureChannel(key, 'members/a', 'gone-a', () => {});
  const b = secureChannel(key, 'members/b', 'gone-b', async (sub, data) => { await sleep(Math.random() * 5); got.push(data.n); });
  broker.join(a); broker.join(b);
  for (let i = 0; i < 20; i++) a.pub('events', { n: i });
  await sleep(300);
  assert.deepEqual(got, [...Array(20).keys()]);
  for (const m of broker.wire) assert.ok(!m.txt.includes('"n"'), 'encrypted on the wire');
});

test('messages from outside the room, empty messages and garbage are ignored', async () => {
  const room = await R.deriveRoom('ABCDEFGH'), other = await R.deriveRoom('ZZZZZZZZ');
  const got = [], broker = fakeBroker();
  const b = secureChannel(room.key, 'members/b', 'g', (sub, data) => { got.push(data); });
  broker.join(b);
  broker.inject('config', await R.seal(other.key, 'config', { state: 'ended' }));
  broker.inject('config', '');
  broker.inject('config', 'not json');
  broker.inject('config', JSON.stringify({ state: 'ended' }));
  broker.inject('config', await R.seal(room.key, 'members/x', { state: 'ended' }));   // replayed under another topic
  await sleep(50);
  assert.equal(got.length, 0);
});

test('null is sent as an encrypted "gone"; after close nothing is sent or delivered', async () => {
  const { key } = await R.deriveRoom('ABCDEFGH');
  const got = [], broker = fakeBroker();
  const a = secureChannel(key, 'members/a', 'gone-a', () => {});
  const b = secureChannel(key, 'members/b', 'gone-b', (sub, d) => { got.push([sub, d]); });
  broker.join(a); broker.join(b);
  await a.pub('members/a', null);
  await sleep(20);
  assert.deepEqual(got[0], ['members/a', { gone: true }]);
  a.sayGone();
  assert.equal(broker.wire.at(-1).txt, 'gone-a');
  await a.close();
  const before = broker.wire.length;
  await a.pub('events', { n: 1 });
  assert.equal(broker.wire.length, before);
  await b.close();
  broker.inject('events', await R.seal(key, 'events', { n: 2 }));
  await sleep(20);
  assert.equal(got.length, 1);
});

test('two members connect between tabs (BroadcastChannel) and see each other', async () => {
  const mk = (id, got) => connectRoom({
    code: 'ABCDEFGH', memberId: id, transport: 'local', channel: 'stpd-test-' + process.pid, randomId: () => 'xxxx',
    loadMqtt: async () => null, onStatus: () => {}, onConnect: () => {}, onMessage: (sub, d) => { got.push([sub, d]); },
  });
  const gotA = [], gotB = [];
  const a = await mk('a', gotA);
  await a.pub('config', { state: 'lobby' }, true);   // retained: replayed to members who join later
  const b = await mk('b', gotB);
  await sleep(150);
  await b.pub('members/b', { name: 'Koki' }, true);
  await sleep(100);
  assert.ok(gotB.some(([s, d]) => s === 'config' && d.state === 'lobby'), 'late joiner gets retained settings');
  assert.ok(gotA.some(([s, d]) => s === 'members/b' && d.name === 'Koki'));
  await a.close(); await b.close();
});

test('falls back to this device only when the MQTT library cannot be loaded', async () => {
  let fellBack = false, status = '';
  const net = await connectRoom({
    code: 'ABCDEFGH', memberId: 'a', transport: 'mqtt', brokers: [], channel: 'stpd-test2-' + process.pid, randomId: () => 'x',
    loadMqtt: async () => null, onStatus: (s) => { status = s; }, onConnect: () => {}, onMessage: () => {}, onFallback: () => { fellBack = true; },
  });
  await sleep(100);
  assert.equal(fellBack, true);
  assert.equal(status, 'Offline: this device only');
  await net.close();
});

// Fake MQTT library with several brokers. Each phone can be told which brokers its network reaches.
function fakeMqttWorld() {
  const brokers = new Map();   // url -> { subs: Set<client>, retained: Map<topic, payload> }
  const broker = (url) => { if (!brokers.has(url)) brokers.set(url, { subs: new Set(), retained: new Map() }); return brokers.get(url); };
  const libFor = (reachable) => ({
    connect(url) {
      const handlers = {}, b = broker(url);
      const c = {
        connected: false,
        on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); return c; },
        emit(ev, ...a) { for (const fn of handlers[ev] || []) fn(...a); },
        subscribe(prefix) {
          c.prefix = prefix.replace('/#', '/'); b.subs.add(c);
          for (const [t, p] of b.retained) if (t.startsWith(c.prefix)) c.emit('message', t, Buffer.from(p));
        },
        publish(topic, payload, opts) {
          if (!c.connected) return;
          if (opts && opts.retain) b.retained.set(topic, payload);
          for (const s of b.subs) if (topic.startsWith(s.prefix)) s.emit('message', topic, Buffer.from(payload));
        },
        end() { c.connected = false; b.subs.delete(c); },
      };
      if (reachable.includes(url)) setTimeout(() => { c.connected = true; c.emit('connect'); }, 5);
      else setTimeout(() => c.emit('close'), 5);   // like the real library when a connection attempt fails
      return c;
    },
  });
  return { libFor };
}

test('two phones meet even when one of them cannot reach the first broker; messages arrive once', async () => {
  const world = fakeMqttWorld();
  const BROKERS = ['wss://one', 'wss://two'];
  const mk = (id, reachable, got) => connectRoom({
    code: 'ABCDEFGH', memberId: id, transport: 'mqtt', brokers: BROKERS, randomId: () => 'xxxx',
    loadMqtt: async () => world.libFor(reachable), onStatus: () => {}, onConnect: () => {},
    onMessage: (sub, d) => { got.push([sub, d]); },
  });
  const gotA = [], gotB = [];
  const a = await mk('a', ['wss://one', 'wss://two'], gotA);   // reaches both
  const b = await mk('b', ['wss://two'], gotB);                // its network blocks broker one
  await sleep(50);
  assert.equal(a.connected, true); assert.equal(b.connected, true);
  await a.pub('config', { state: 'lobby' }, true);
  await b.pub('events', { type: 'pickup', id: 'b' });
  await sleep(50);
  assert.deepEqual(gotB.filter(([s]) => s === 'config').map(([, d]) => d.state), ['lobby'], 'once, not once per broker');
  assert.deepEqual(gotA.filter(([s]) => s === 'events').map(([, d]) => d.type), ['pickup']);
  await a.close(); await b.close();
});

test('a phone that reaches no broker is not shown as connected', async () => {
  const world = fakeMqttWorld();
  let status = '';
  const net = await connectRoom({
    code: 'ABCDEFGH', memberId: 'a', transport: 'mqtt', brokers: ['wss://one', 'wss://two'], randomId: () => 'x',
    loadMqtt: async () => world.libFor([]), onStatus: (s) => { status = s; }, onConnect: () => {}, onMessage: () => {},
  });
  await sleep(30);
  assert.equal(net.connected, false);
  assert.equal(status, 'Connecting…', 'not "Reconnecting" before the first connection');
  await net.close();
});
