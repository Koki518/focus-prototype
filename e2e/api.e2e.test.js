'use strict';
// Runs api/track.js behind a real HTTP server, connected with the real PostgreSQL driver (pg) to a
// PostgreSQL server on a local port (PGlite with its socket server: nothing to install).
// Set TEST_DATABASE_URL to run it against a real PostgreSQL instead (GitHub Actions does). PGlite answers
// one connection at a time, so with it the server uses a single connection and requests wait their turn;
// a real PostgreSQL also checks truly simultaneous writes.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

let pglite, pgServer, server, handler, url, check;
const USER = '6f1c2b0a-1111-4222-8333-444455556666', SECRET = 'abcdefghijkmnpqrstuvwxyz23456789';
const batch = (x) => ({
  userId: USER, secret: SECRET, name: 'Koki', username: 'koki#4821', appVersion: '0.9', appSessionId: 'visit1',
  events: [{ id: 'evt0001', visit: 'visit1', seq: 0, t: Date.now(), type: 'app_open', screen: 'home' }], ...x,
});
const post = async (body) => { const r = await fetch(url, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'text/plain' } }); return { status: r.status, body: await r.json() }; };
const one = async (sql, params) => (await check.query(sql, params)).rows[0];

before(async () => {
  let dbUrl = process.env.TEST_DATABASE_URL;
  if (!dbUrl) {
    process.env.PG_POOL_MAX = '1';
    const { PGlite } = require('@electric-sql/pglite');
    const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
    pglite = await PGlite.create();
    pgServer = new PGLiteSocketServer({ db: pglite, port: 0, host: '127.0.0.1', maxConnections: 10 });
    await pgServer.start();
    dbUrl = 'postgres://postgres@127.0.0.1:' + pgServer.getServerConn().split(':').pop() + '/postgres';
  }
  Object.assign(process.env, { DATABASE_URL: dbUrl, RATE_LIMIT_USER: '8', STATS_KEY: 'k' });
  handler = require('../api/track.js');
  server = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = 'http://127.0.0.1:' + server.address().port + '/api/track';
  const { Client } = require('pg');
  check = new Client({ connectionString: dbUrl });
  await check.connect();
});
after(async () => {
  if (handler) await handler.close();
  if (check) await check.end();
  if (server) { if (server.closeAllConnections) server.closeAllConnections(); server.close(); }
  if (pgServer) await pgServer.stop();
  if (pglite) await pglite.close();
});

test('first request creates the tables; a batch is stored and repeated events counted once', async () => {
  let r = await post(batch({ sessions: [{ session_id: 'sess1', focused_min: 3, screen_off_min: 0.5, penalty_kind: 'none', room_id: 'room0001', start_utc: new Date().toISOString() }] }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await post(batch({ events: [batch().events[0], { id: 'evt0002', visit: 'visit1', seq: 1, t: Date.now(), type: 'screen_view', screen: 'me', props: { from: 'home' } }] }));
  assert.deepEqual(r.body, { ok: true, inserted: 1, duplicates: 1, sessions: 0 });
  const dev = await one('SELECT * FROM devices WHERE device_id = $1', [USER]);
  assert.equal(dev.event_count, 2); assert.equal(dev.batches, 2); assert.equal(dev.name, 'Koki'); assert.equal(dev.username, 'koki#4821');
  const f = await one('SELECT screen_off_min, room_id, start_utc FROM focus_sessions');
  assert.equal(f.screen_off_min, 0.5); assert.equal(f.room_id, 'room0001'); assert.ok(f.start_utc instanceof Date);
  const path = (await check.query("SELECT screen FROM screen_path WHERE username = 'koki#4821' ORDER BY step")).rows.map((x) => x.screen);
  assert.deepEqual(path, ['home', 'me']);
});

test('a wrong secret is refused (401) and the transaction leaves nothing behind', async () => {
  const r = await post(batch({ secret: 'ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ', name: 'Hacker', username: 'hacker#0001' }));
  assert.equal(r.status, 401, JSON.stringify(r.body));
  assert.equal((await one('SELECT name FROM devices WHERE device_id = $1', [USER])).name, 'Koki');
  assert.equal((await one("SELECT count(*)::int AS n FROM participants WHERE username = 'hacker#0001'")).n, 0);
});

test('parallel batches from new phones all arrive (connection pool, no conflicts)', async () => {
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => post(batch({ userId: 'parallel-phone-' + i, username: 'p' + i + '#0001', appSessionId: 'pv' + i,
    events: [{ id: 'evtP' + i + 'xx', visit: 'pv' + i, seq: 0, t: Date.now(), type: 'app_open' }], sessions: [{ session_id: 'psess' + i, room_id: 'sharedroom' }] }))));
  assert.deepEqual(rs.map((r) => r.status), [200, 200, 200, 200, 200, 200]);
  assert.equal((await one("SELECT count(*)::int AS n FROM focus_sessions WHERE room_id = 'sharedroom'")).n, 6);
});

test('rate limit per phone', async () => {
  const statuses = [];
  for (let i = 0; i < 9; i++) statuses.push((await post(batch({ events: [] }))).status);
  assert.ok(statuses.includes(429), 'got ' + statuses);
  const rows = (await check.query('SELECT key FROM rate_limits')).rows;
  assert.ok(rows.length > 0 && rows.every((x) => !x.key.includes('127.0.0.1')));
});

test('health check, with counts only for the right header', async () => {
  const plain = await (await fetch(url)).json();
  assert.equal(plain.database, 'connected'); assert.equal(plain.counts, undefined);
  const withKey = await (await fetch(url, { headers: { 'X-Stats-Key': 'k' } })).json();
  assert.ok(withKey.counts.devices >= 7 && withKey.counts.participants >= 7, JSON.stringify(withKey));
});
