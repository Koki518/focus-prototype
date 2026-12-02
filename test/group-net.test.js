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
