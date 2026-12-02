'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTracker } = require('../js/tracking');
const { penaltyKind } = require('../js/core');

function memoryStorage(init) {
  const m = new Map(Object.entries(init || {}));
  return { get: (k, d) => (m.has(k) ? m.get(k) : d), set: (k, v) => m.set(k, String(v)), map: m };
}
// Fake server: answers with the given statuses in turn (the last one repeats) and records what it got.
function fakeServer(...statuses) {
  const got = [];
  const fetch = async (url, opts) => {
    const status = statuses.length > 1 ? statuses.shift() : statuses[0];
    if (status === 'offline') throw new TypeError('Failed to fetch');
    got.push(JSON.parse(opts.body));
    return { ok: status >= 200 && status < 300, status, headers: { get: (h) => (h === 'Retry-After' && status === 429 ? '60' : null) } };
  };
  return { fetch, got };
}
let n = 0;
function make(opts) {
  const clock = { t: 1_800_000_000_000 };
  const storage = opts.storage || memoryStorage({ stpd_consent: 'yes' });
  const tr = createTracker({
    endpoint: '/api/track', storage, fetch: opts.fetch, sendBeacon: opts.sendBeacon,
    randomId: (k) => ('r' + (n++) + 'x'.repeat(64)).slice(0, k), newUserId: () => 'user-' + (n++) + '-aaaaaaaa',
    context: () => ({ screen: 'home', name: 'Koki', username: 'koki#4821' }), penaltyKind,
    info: { appVersion: '0.7', platform: 'Android', demo: false, testSpeed: 1 }, now: () => clock.t,
  });
  return { tr, storage, clock };
}
const s0 = (b) => b.sessions[0];
const sessionRec = (extra) => ({ session_id: 'sess1', name: 'Koki', room: 'ABCDEFGH', room_id: 'rid1', penalty: 'Sing for Koki', focused_min: 10, ...extra });

test('nothing is recorded or sent without consent', async () => {
  const srv = fakeServer(200);
  const { tr } = make({ fetch: srv.fetch, storage: memoryStorage() });
  tr.track('click', { target: 'x' });
  tr.trackSession(sessionRec());
  await tr.flush(true);
  assert.deepEqual(tr.pending(), { events: 0, sessions: 0 });
  assert.equal(srv.got.length, 0);
});

test('saying no deletes what was waiting', () => {
  const { tr } = make({ fetch: fakeServer('offline').fetch });
  tr.track('click');
  tr.setConsent('no');
  assert.deepEqual(tr.pending(), { events: 0, sessions: 0 });
  assert.equal(tr.isOn(), false);
});

test('a batch carries ID, secret and events; sessions lose typed text', async () => {
  const srv = fakeServer(200);
  const { tr } = make({ fetch: srv.fetch });
  tr.track('click', { target: 'btnSolo', label: 'Study solo', n: 2, nested: { a: 1 } });
  tr.trackSession(sessionRec());
  await tr.flush(true);
  const b = srv.got.at(-1);
  assert.equal(b.userId, tr.userId); assert.equal(b.secret, tr.secret);
  assert.equal(b.username, 'koki#4821');
  assert.equal(s0(b).username, undefined, 'the username is not copied into session records');
  assert.equal(b.events[0].target, 'btnSolo');
  assert.equal(b.events[0].props.n, 2);
  const s = b.sessions[0];
  assert.equal(s.name, undefined); assert.equal(s.room, undefined); assert.equal(s.penalty, undefined);
  assert.equal(s.penalty_kind, 'custom'); assert.equal(s.room_id, 'rid1');
  assert.deepEqual(tr.pending(), { events: 0, sessions: 0 });
});

test('offline: everything waits in storage, survives a reload, and is sent later', async () => {
  const srv = fakeServer('offline');
  const { tr, storage, clock } = make({ fetch: srv.fetch });
  tr.track('click'); tr.track('screen_view');
  await tr.flush(true);
  assert.equal(tr.pending().events, 2);
  assert.ok(tr.nextTryAt > clock.t);
  const online = fakeServer(200);
  const again = make({ fetch: online.fetch, storage });   // page reloaded
  await again.tr.flush(true);
  assert.equal(online.got[0].events.length, 2);
  assert.equal(again.tr.pending().events, 0);
  assert.equal(again.tr.userId, tr.userId, 'same participant after reload');
});

test('waits longer after each failure, and honours Retry-After', async () => {
  const srv = fakeServer(500, 500, 429);
  const { tr, clock } = make({ fetch: srv.fetch });
  tr.track('click');
  await tr.flush(true); const w1 = tr.nextTryAt - clock.t;
  await tr.flush(true); const w2 = tr.nextTryAt - clock.t;
  await tr.flush(true); const w3 = tr.nextTryAt - clock.t;
  assert.ok(w2 > w1, 'longer wait');
  assert.ok(w3 >= 60000, 'Retry-After respected');
  await tr.flush();   // not forced and too early: nothing sent
  assert.equal(srv.got.length, 3);
});

test('a batch refused with 400 is dropped, not retried forever', async () => {
  const srv = fakeServer(400);
  const { tr } = make({ fetch: srv.fetch });
  tr.track('click');
  await tr.flush(true);
  assert.equal(tr.pending().events, 0);
});

test('large queues are sent in several batches; the queue is capped at 500', async () => {
  const srv = fakeServer('offline');
  const { tr, storage } = make({ fetch: srv.fetch });
  for (let i = 0; i < 620; i++) tr.track('click');
  assert.equal(tr.pending().events, 500);
  const online = fakeServer(200);
  const again = make({ fetch: online.fetch, storage });
  await again.tr.flush(true);
  assert.equal(online.got.length, 5);
  assert.equal(again.tr.pending().events, 0);
});

test('a session changed while being sent (rating added) is sent again', async () => {
  let release;
  const got = [];
  const fetch = (url, opts) => { got.push(JSON.parse(opts.body)); return got.length === 1 ? new Promise((r) => { release = () => r({ ok: true, status: 200 }); }) : Promise.resolve({ ok: true, status: 200 }); };
  const { tr } = make({ fetch });
  tr.trackSession(sessionRec());
  await Promise.resolve();
  tr.trackSession(sessionRec({ self_rating: 4 }));   // while the first send is still going
  release();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(got.at(-1).sessions[0].self_rating, 4);
  assert.deepEqual(tr.pending(), { events: 0, sessions: 0 });
});

test('if the server refuses the secret (401), a new ID is started once and the old one reported', async () => {
  const srv = fakeServer(401, 200);
  const { tr, storage } = make({ fetch: srv.fetch });
  const oldId = tr.userId, oldSecret = tr.secret;
  tr.track('click');
  await tr.flush(true);
  assert.notEqual(tr.userId, oldId); assert.notEqual(tr.secret, oldSecret);
  assert.equal(srv.got[1].previousUserId, oldId);
  assert.equal(srv.got[1].userId, tr.userId);
  assert.equal(tr.pending().events, 0, 'the data got through');
  assert.equal(storage.get('stpd_user_id'), tr.userId);
  // keeps refusing: no endless change of identity
  const stuck = fakeServer(401);
  const t2 = make({ fetch: stuck.fetch });
  t2.tr.track('click');
  await t2.tr.flush(true);
  assert.equal(stuck.got.length, 2);
  assert.ok(t2.tr.nextTryAt > t2.clock.t);
});

test('beacon hands the waiting data to the browser when the page closes', () => {
  const sent = [];
  const { tr } = make({ fetch: fakeServer('offline').fetch, sendBeacon: (url, body) => { sent.push(JSON.parse(body)); return true; } });
  tr.beacon();
  assert.equal(sent.length, 0, 'nothing waiting: nothing sent');
  tr.track('app_hidden');
  tr.beacon();
  assert.equal(sent[0].events[0].type, 'app_hidden');
});

test('damaged storage does not break the app', () => {
  const { tr } = make({ fetch: fakeServer(200).fetch, storage: memoryStorage({ stpd_consent: 'yes', stpd_track_queue: '{oops', stpd_user_id: 'bad id!' }) });
  assert.deepEqual(tr.pending(), { events: 0, sessions: 0 });
  assert.match(tr.userId, /^user-/);
});

test('each event carries its visit and step number; events kept offline keep their old visit', async () => {
  const storage = memoryStorage({ stpd_consent: 'yes' });
  const first = make({ fetch: fakeServer('offline').fetch, storage });
  first.tr.track('app_open'); first.tr.track('click', { target: 'a' });
  await first.tr.flush(true);
  const srv = fakeServer(200);
  const second = make({ fetch: srv.fetch, storage });       // the app is opened again, now online
  second.tr.track('app_open');
  await second.tr.flush(true);
  const evs = srv.got.flatMap((b) => b.events);
  assert.deepEqual(evs.map((e) => [e.visit, e.seq]), [[first.tr.appSessionId, 0], [first.tr.appSessionId, 1], [second.tr.appSessionId, 0]]);
  assert.notEqual(first.tr.appSessionId, second.tr.appSessionId);
});
