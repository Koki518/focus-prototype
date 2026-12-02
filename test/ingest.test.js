'use strict';
// The server code (lib/ingest.js) against a real PostgreSQL running inside Node (PGlite).
const test = require('node:test');
const assert = require('node:assert/strict');
const { handleTrack, normalize, BadRequest } = require('../lib/ingest');
const { newTestDb } = require('./pg-test-db');

const NOW = Date.parse('2026-12-02T10:00:00Z');
const USER = '6f1c2b0a-1111-4222-8333-444455556666';
const SECRET = 'abcdefghijkmnpqrstuvwxyz23456789';
const OTHER_SECRET = 'ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ';

function batch(extra) {
  return {
    v: 2, userId: USER, secret: SECRET, appSessionId: 'visit1', name: 'Koki', username: 'koki#4821', appVersion: '0.9', platform: 'Android',
    demo: false, testSpeed: 1,
    events: [{ id: 'evt0001', visit: 'visit1', seq: 0, t: NOW - 1000, type: 'click', screen: 'home', target: 'btnSolo', label: 'Study solo' }],
    sessions: [],
    ...extra,
  };
}

// Calls the handler like Vercel does and returns { status, body, headers }.
async function call(db, { method = 'POST', body, ip = '1.2.3.4', env = {}, url = '/api/track', now = NOW, headers: reqHeaders = {} } = {}) {
  const headers = {};
  const res = {
    statusCode: 200,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    end(s) { this.body = s; },
  };
  const req = { method, url, headers: { 'x-forwarded-for': ip, ...reqHeaders }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) };
  await handleTrack(req, res, async () => db, env, () => now);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null, headers };
}
const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];
const count = async (db, table) => (await one(db, `SELECT count(*)::int AS n FROM ${table}`)).n;

// One database for the file, emptied before each test.
let db;
test.before(async () => { db = await newTestDb(); });
test.beforeEach(async () => {
  await db.exec('TRUNCATE participants, devices, visits, events, rooms, focus_sessions, rate_limits RESTART IDENTITY CASCADE');
});
test.after(async () => { await db.end(); });

test('a valid batch fills the linked tables: participant, device, visit, event, room, focus session', async () => {
  const r = await call(db, { body: batch({ sessions: [{ session_id: 'sess1', focused_min: 12.5, pickups: 1, penalty_kind: 'coffee', room_id: 'room0001', mode: 'group' }] }) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { ok: true, inserted: 1, duplicates: 0, sessions: 1 });
  assert.deepEqual(await one(db, 'SELECT username FROM participants'), { username: 'koki#4821' });
  const dev = await one(db, 'SELECT * FROM devices WHERE device_id = $1', [USER]);
  assert.equal(dev.username, 'koki#4821'); assert.equal(dev.name, 'Koki');
  assert.equal(dev.event_count, 1); assert.equal(dev.batches, 1);
  assert.match(dev.secret_hash, /^[0-9a-f]{64}$/);
  const all = JSON.stringify((await db.query('SELECT * FROM devices')).rows);
  assert.ok(!all.includes(SECRET), 'the secret itself is never stored');
  const ev = await one(db, `SELECT e.type, e.target, e.seq, v.client_visit_id, v.device_id FROM events e JOIN visits v USING (visit_id)`);
  assert.deepEqual(ev, { type: 'click', target: 'btnSolo', seq: 0, client_visit_id: 'visit1', device_id: USER });
  const fs = await one(db, 'SELECT * FROM focus_sessions');
  assert.equal(fs.focused_min, 12.5); assert.equal(fs.penalty_kind, 'coffee'); assert.equal(fs.room_id, 'room0001'); assert.equal(fs.device_id, USER);
  assert.equal(await count(db, 'rooms'), 1);
});

test('event_count counts each event once, even when the app sends it twice', async () => {
  await call(db, { body: batch() });
  const r = await call(db, { body: batch({ events: [batch().events[0], { id: 'evt0002', visit: 'visit1', seq: 1, t: NOW, type: 'app_open' }] }) });
  assert.deepEqual(r.body, { ok: true, inserted: 1, duplicates: 1, sessions: 0 });
  const dev = await one(db, 'SELECT event_count, batches FROM devices');
  assert.deepEqual(dev, { event_count: 2, batches: 2 });
  assert.equal(await count(db, 'events'), 2);
});

test('user path: steps keep their order and visit, even when sent later from another visit', async () => {
  const t = (s) => NOW + s * 1000;
  // first opening of the app, sent while offline, arrives together with the second opening
  const events = [
    { id: 'a0000001', visit: 'visitA', seq: 0, t: t(0), type: 'app_open', screen: 'home' },
    { id: 'a0000002', visit: 'visitA', seq: 1, t: t(4), type: 'click', screen: 'home', target: 'btnCreate' },
    { id: 'a0000003', visit: 'visitA', seq: 2, t: t(4), type: 'screen_view', screen: 'setup', props: { from: 'home' } },   // same millisecond: seq decides
    { id: 'a0000004', visit: 'visitA', seq: 3, t: t(30), type: 'screen_view', screen: 'lobby', props: { from: 'setup' } },
    { id: 'b0000001', visit: 'visitB', seq: 0, t: t(600), type: 'app_open', screen: 'home' },
    { id: 'b0000002', visit: 'visitB', seq: 1, t: t(605), type: 'screen_view', screen: 'me', props: { from: 'home' } },
  ];
  assert.equal((await call(db, { body: batch({ appSessionId: 'visitB', events }) })).status, 200);
  assert.equal(await count(db, 'visits'), 2);
  const path = (await db.query(`SELECT step, type, screen, sec_since_previous FROM user_path p JOIN visits v USING (visit_id)
    WHERE v.client_visit_id = 'visitA' ORDER BY step`)).rows;
  assert.deepEqual(path.map((s) => s.type + ':' + s.screen), ['app_open:home', 'click:home', 'screen_view:setup', 'screen_view:lobby']);
  assert.deepEqual(path.map((s) => Number(s.step)), [1, 2, 3, 4]);
  assert.equal(Number(path[3].sec_since_previous), 26);
  const screens = (await db.query(`SELECT screen, came_from, sec_on_screen FROM screen_path sp JOIN visits v USING (visit_id)
    WHERE v.client_visit_id = 'visitA' ORDER BY step`)).rows;
  assert.deepEqual(screens.map((s) => [s.screen, s.came_from, Number(s.sec_on_screen)]), [['home', null, 4], ['setup', 'home', 26], ['lobby', 'setup', 0]]);
  const visit = await one(db, `SELECT username, steps, screens, minutes FROM visit_summary vs JOIN visits v USING (visit_id) WHERE v.client_visit_id = 'visitA'`);
  assert.deepEqual({ ...visit, minutes: Number(visit.minutes) }, { username: 'koki#4821', steps: 4, screens: 'home > setup > lobby', minutes: 0.5 });
});

test('events from app versions without visit or step number go to the batch visit', async () => {
  const r = await call(db, { body: batch({ appSessionId: 'oldvisit', events: [{ id: 'evt0001', t: NOW, type: 'click' }, { id: 'evt0002', visit: 'bad visit!', t: NOW, type: 'click' }] }) });
  assert.equal(r.status, 200);
  assert.deepEqual((await db.query('SELECT client_visit_id FROM visits')).rows, [{ client_visit_id: 'oldvisit' }]);
  assert.equal(await count(db, 'events'), 2);
});

test('who studied together: focus sessions of one room, across people', async () => {
  const s = (id) => [{ session_id: id, room_id: 'roomXYZ1', mode: 'group', focused_min: 20, pickups: 0 }];
  await call(db, { body: batch({ sessions: s('s0001') }) });
  await call(db, { body: batch({ userId: 'device-hana-0001', username: 'hana#0042', name: 'Hana', sessions: s('s0002') }) });
  const rows = (await db.query(`SELECT r.room_id, string_agg(d.username, ',' ORDER BY d.username) AS people
    FROM rooms r JOIN focus_sessions f USING (room_id) JOIN devices d USING (device_id) GROUP BY r.room_id`)).rows;
  assert.deepEqual(rows, [{ room_id: 'roomXYZ1', people: 'hana#0042,koki#4821' }]);
});

test('a session sent again (rating added) is updated, not duplicated', async () => {
  await call(db, { body: batch({ sessions: [{ session_id: 'sess1', focused_min: 10 }] }) });
  await call(db, { body: batch({ events: [], sessions: [{ session_id: 'sess1', focused_min: 10, self_rating: 4 }] }) });
  await call(db, { body: batch({ events: [], sessions: [{ session_id: 'sess1' }] }) });   // nothing but the ID
  assert.equal(await count(db, 'focus_sessions'), 1);
  assert.equal((await one(db, 'SELECT self_rating FROM focus_sessions')).self_rating, 4);
});

test('someone without the secret cannot write into an existing device or rename it; nothing is kept', async () => {
  await call(db, { body: batch() });
  const r = await call(db, { body: batch({ secret: OTHER_SECRET, name: 'Hacker', username: 'hacker#0001', events: [{ id: 'evt9999', t: NOW, type: 'click' }] }) });
  assert.equal(r.status, 401);
  assert.equal((await one(db, 'SELECT name FROM devices')).name, 'Koki');
  assert.equal(await count(db, 'events'), 1);
  assert.equal(await count(db, 'participants'), 1, 'the refused batch was undone completely');
});

test('batches without a valid secret or ID are refused with 400', async () => {
  for (const body of [batch({ secret: undefined }), batch({ secret: 'short' }), batch({ userId: 'bad id!' }), '{not json', '[]']) {
    const r = await call(db, { body });
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.equal(await count(db, 'devices'), 0);
});

test('odd values never cause a database error (which the app would retry forever)', async () => {
  const r = await call(db, { body: batch({
    testSpeed: 'fast', appSessionId: { a: 1 },
    events: [{ id: 'evt0005', visit: 'v'.repeat(100), seq: -3, t: 'yesterday', type: 'click', props: { n: 1e308 } }],
    sessions: [{ session_id: 'sess9', pickups: 2.7, self_rating: 'great', focused_min: 1e300, start_utc: 'not a date', end_utc: '2026-12-02T10:00:00Z', room_id: '<x>', mode: 42 }],
  }) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const f = await one(db, 'SELECT pickups, self_rating, focused_min, start_utc, end_utc, room_id, mode FROM focus_sessions');
  assert.equal(f.pickups, 3); assert.equal(f.self_rating, null); assert.equal(f.focused_min, null);
  assert.equal(f.start_utc, null); assert.equal(new Date(f.end_utc).toISOString(), '2026-12-02T10:00:00.000Z');
  assert.equal(f.room_id, null); assert.equal(f.mode, '42');
});

test('too many requests from one phone get 429, and the limit resets the next minute', async () => {
  const env = { RATE_LIMIT_USER: '3' };
  for (let i = 0; i < 3; i++) assert.equal((await call(db, { body: batch(), env })).status, 200);
  const r = await call(db, { body: batch(), env });
  assert.equal(r.status, 429);
  assert.equal(r.headers['retry-after'], '60');
  assert.equal((await call(db, { body: batch(), env, now: NOW + 60000 })).status, 200);
});

test("someone without the secret cannot use up another phone's limit", async () => {
  const env = { RATE_LIMIT_USER: '2' };
  await call(db, { body: batch(), env });          // the real phone (1 of its 2 requests this minute)
  for (let i = 0; i < 5; i++) await call(db, { body: batch({ secret: OTHER_SECRET }), env, ip: '9.9.9.' + i });
  assert.equal((await call(db, { body: batch(), env })).status, 200);
});

test('too many requests from one IP address get 429; IPs are stored only as hashes', async () => {
  const env = { RATE_LIMIT_IP: '2' };
  const other = (n) => batch({ userId: 'user-' + String(n).padStart(8, '0') });
  assert.equal((await call(db, { body: other(1), env })).status, 200);
  assert.equal((await call(db, { body: other(2), env })).status, 200);
  assert.equal((await call(db, { body: other(3), env })).status, 429);
  assert.equal((await call(db, { body: other(4), env, ip: '5.6.7.8' })).status, 200);
  const rows = (await db.query('SELECT key, expires_at FROM rate_limits')).rows;
  assert.ok(rows.length > 0 && !JSON.stringify(rows).includes('1.2.3.4'));
  for (const row of rows) assert.ok(new Date(row.expires_at) > new Date(NOW));
});

test('database errors give 500 without details; health check reports it', async () => {
  const broken = { query: async () => { throw new Error('connection lost'); }, exec: async () => { throw new Error('connection lost'); }, transaction: async () => { throw new Error('connection lost'); } };
  const r = await call(broken, { body: batch() });
  assert.equal(r.status, 500);
  assert.deepEqual(r.body, { ok: false, error: 'database error' });
  assert.equal((await call(broken, { method: 'GET' })).status, 503);
});

test('health check shows counts only with the right key, sent as a header', async () => {
  await call(db, { body: batch() });
  const env = { STATS_KEY: 'letmein' };
  assert.equal((await call(db, { method: 'GET', env })).body.counts, undefined);
  assert.equal((await call(db, { method: 'GET', env, headers: { 'x-stats-key': 'wrong' } })).body.counts, undefined);
  assert.equal((await call(db, { method: 'GET', env, url: '/api/track?key=letmein' })).body.counts, undefined);   // not in the URL
  assert.deepEqual((await call(db, { method: 'GET', env, headers: { 'x-stats-key': 'letmein' } })).body.counts,
    { participants: 1, devices: 1, visits: 1, events: 1, focus_sessions: 0 });
});

test('a phone that had to start a new ID reports its earlier ID', async () => {
  await call(db, { body: batch({ userId: 'new-user-0001', previousUserId: USER }) });
  assert.equal((await one(db, "SELECT previous_device_id FROM devices WHERE device_id = 'new-user-0001'")).previous_device_id, USER);
  await call(db, { body: batch() });
  assert.equal((await one(db, 'SELECT previous_device_id FROM devices WHERE device_id = $1', [USER])).previous_device_id, null);
  assert.equal(normalize(batch({ previousUserId: USER }), NOW).ctx.previousUserId, null);   // its own ID is not an earlier ID
});

test('deleting a participant removes all their devices, visits, events and sessions', async () => {
  await call(db, { body: batch({ sessions: [{ session_id: 'sess1', focused_min: 5 }] }) });
  await call(db, { body: batch({ userId: 'second-phone-01', appSessionId: 'visit2', events: [{ id: 'evt0003', visit: 'visit2', seq: 0, t: NOW, type: 'app_open' }] }) });
  await call(db, { body: batch({ userId: 'device-hana-0001', username: 'hana#0042', name: 'Hana' }) });
  await db.query("DELETE FROM participants WHERE username = 'koki#4821'");
  assert.equal(await count(db, 'devices'), 1);
  assert.equal(await count(db, 'visits'), 1);
  assert.equal(await count(db, 'events'), 1);
  assert.equal(await count(db, 'focus_sessions'), 0);
});

test('the username links devices to a person; a malformed one is ignored, not refused', async () => {
  let r = await call(db, { body: batch() });
  r = await call(db, { body: batch({ username: '<script>#1', events: [{ id: 'evt0002', t: NOW, type: 'click' }] }) });
  assert.equal(r.status, 200);
  assert.equal((await one(db, 'SELECT username FROM devices')).username, 'koki#4821', 'a bad value does not overwrite the good one');
  await call(db, { body: batch({ userId: 'second-phone-01' }) });
  assert.deepEqual((await db.query('SELECT username, count(*)::int AS phones FROM devices GROUP BY username')).rows, [{ username: 'koki#4821', phones: 2 }]);
});

test('normalize drops bad events and caps sizes', () => {
  const b = normalize(JSON.stringify(batch({
    events: [
      { id: 'ok00001', t: NOW, type: 'click', props: { nested: { a: 1 }, n: 3, s: 'x'.repeat(500) } },
      { id: 'bad id', t: NOW, type: 'click' },
      { id: 'ok00002', t: 1, type: 'click' },                   // impossible phone clock -> server time
      { id: 'ok00003', t: NOW, type: 'Not-Valid' },
      null,
    ],
  })), NOW);
  assert.equal(b.events.length, 2);
  assert.deepEqual(Object.keys(b.events[0].props), ['n', 's']);
  assert.equal(b.events[0].props.s.length, 200);
  assert.equal(b.events[1].t, new Date(NOW).toISOString());
  assert.throws(() => normalize('x'.repeat(300 * 1024), NOW), BadRequest);
});

test('session records keep only the expected columns (no name, room code, penalty text or username)', () => {
  const b = normalize(batch({ sessions: [{ session_id: 'sess1', name: 'Koki', room: 'ABCDEFGH', penalty: 'Sing for Koki', username: 'koki#4821', penalty_kind: 'custom', focused_min: '5', screen_off_min: 1.5, start_utc: '2026-12-02T09:00:00.000Z', evil_column: 1 }] }), NOW);
  assert.deepEqual(b.sessions[0], { client_session_id: 'sess1', focused_min: 5, screen_off_min: 1.5, penalty_kind: 'custom', start_utc: '2026-12-02T09:00:00.000Z' });
});

test('OPTIONS and wrong methods', async () => {
  assert.equal((await call(db, { method: 'OPTIONS' })).status, 204);
  assert.equal((await call(db, { method: 'PUT', body: batch() })).status, 405);
});
