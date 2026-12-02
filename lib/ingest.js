'use strict';
// Validates a batch sent by the app and writes it to PostgreSQL (tables: db/schema.sql).
// Kept separate from the database connection so it can be tested against an in-process Postgres (npm test).
//
// Protection against fake data:
// - Each phone sends a random secret with its ID. The server keeps only a hash of it, from the first
//   batch on, and refuses later batches for that ID with a different secret (HTTP 401). Nobody can
//   write into someone else's data or change their name.
// - Requests are limited per IP address and per phone (HTTP 429). Limits are shared by all server
//   instances because they are counted in the database (table rate_limits).
// Someone can still invent new IDs and send made-up data from them: without accounts this cannot be
// prevented, only slowed down. Use the demo / testSpeed flags and per-user checks in the analysis.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_EVENTS = 200;
const MAX_SESSIONS = 20;
const MAX_BODY_BYTES = 256 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{16,64}$/;
const EVENT_ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
const TYPE_RE = /^[a-z0-9_]{1,40}$/;
const VISIT_ID_RE = /^[A-Za-z0-9_-]{4,40}$/;
const ROOM_ID_RE = /^[A-Za-z0-9_-]{4,40}$/;
const USERNAME_RE = /^[a-z0-9_]{1,16}#\d{4}$/;   // same rule as FocusCore.USERNAME_RE
const RATE_WINDOW_MS = 60000;
const DEFAULT_RATE_LIMIT_IP = 300;     // requests per minute from one IP address (a whole class on one Wi-Fi shares one)
const DEFAULT_RATE_LIMIT_USER = 30;    // requests per minute from one phone (the app sends about 6)

// Columns of a focus session (the app's CSV export without the name, room code and penalty text),
// by type, so every value fits its column in the database.
const SESSION_COLUMNS = {
  real: ['planned_min', 'focused_min', 'pickups_per_hour', 'longest_uninterrupted_min', 'avg_uninterrupted_min', 'screen_off_min'],
  integer: ['pickups', 'focus_stretches', 'self_rating'],
  text: ['start_time', 'end_time', 'mode', 'ended_early', 'penalty_kind', 'sensor', 'app_version'],
  time: ['start_utc', 'end_utc'],
};

class BadRequest extends Error {}
class Unauthorized extends Error {}

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function str(v, max) { return typeof v === 'string' ? v.slice(0, max) : undefined; }
function num(v) {
  if (v === '' || v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
// A number that fits a database column: finite and not absurdly large; otherwise null.
function real(v) { const n = num(v); return n != null && Math.abs(n) < 1e9 ? n : null; }
function int(v) { const n = real(v); return n == null ? null : Math.round(n); }
function isoTime(v) {
  const t = typeof v === 'string' && v.length <= 40 ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
function posInt(v, d) { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : d; }

// Only small, flat objects of numbers / booleans / short strings are kept.
function cleanProps(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return undefined;
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(p)) {
    if (n >= 20) break;
    if (!/^[A-Za-z0-9_]{1,40}$/.test(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string') out[k] = v.slice(0, 200);
    else continue;
    n += 1;
  }
  return n ? out : undefined;
}

function normalize(raw, now) {
  let b = raw;
  if (Buffer.isBuffer(b)) b = b.toString('utf8');
  if (typeof b === 'string') {
    if (Buffer.byteLength(b) > MAX_BODY_BYTES) throw new BadRequest('body too large');
    try { b = JSON.parse(b); } catch (e) { throw new BadRequest('body is not valid JSON'); }
  }
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new BadRequest('body must be a JSON object');

  const userId = str(b.userId, 64);
  if (!userId || !ID_RE.test(userId)) throw new BadRequest('invalid userId');
  const secret = str(b.secret, 64);
  if (!secret || !SECRET_RE.test(secret)) throw new BadRequest('invalid secret');
  const secretHash = sha256(secret);
  const ctx = {
    userId,
    secretHash,
    // Per-phone rate limit key. It includes the secret, so someone without it cannot use up a phone's limit.
    rateKey: 'user:' + userId + ':' + secretHash.slice(0, 16),
    appSessionId: VISIT_ID_RE.test(str(b.appSessionId, 40) || '') ? b.appSessionId : 'unknown',
    appVersion: str(b.appVersion, 20) || null,
    platform: str(b.platform, 20) || null,
    demo: b.demo === true,
    testSpeed: real(b.testSpeed) || 1,
  };
  const name = str(b.name, 24);
  // koki#4821: the person's ID for the study. Not unique on purpose: the same username on two userIds
  // is one person on two phones. Anything else is ignored rather than refused.
  const un = str(b.username, 30);
  ctx.username = un && USERNAME_RE.test(un) ? un : null;
  // Set when a phone had to start a new ID (its secret was lost). Claimed by the phone, not proven.
  const prev = str(b.previousUserId, 64);
  ctx.previousUserId = prev && ID_RE.test(prev) && prev !== userId ? prev : null;
  const received = new Date(now);

  const events = [];
  for (const e of (Array.isArray(b.events) ? b.events : []).slice(0, MAX_EVENTS)) {
    if (!e || typeof e !== 'object') continue;
    const id = str(e.id, 40), type = str(e.type, 40);
    if (!id || !EVENT_ID_RE.test(id) || !type || !TYPE_RE.test(type)) continue;
    let t = Number(e.t);
    if (!Number.isFinite(t) || t < 1.5e12 || t > now + 864e5) t = now;    // missing or impossible phone clock
    // Each event says which opening of the app (visit) it belongs to, and its step number there.
    // Events from older app versions get the batch's visit.
    const visit = str(e.visit, 40);
    const seq = Number.isInteger(e.seq) && e.seq >= 0 && e.seq < 1e9 ? e.seq : null;
    events.push({
      id, type, seq,
      visit: visit && VISIT_ID_RE.test(visit) ? visit : ctx.appSessionId,
      screen: str(e.screen, 30) || null, target: str(e.target, 60) || null, label: str(e.label, 60) || null,
      props: cleanProps(e.props) || null,
      t: new Date(t).toISOString(),
    });
  }

  const sessions = [];
  for (const r of (Array.isArray(b.sessions) ? b.sessions : []).slice(0, MAX_SESSIONS)) {
    if (!r || typeof r !== 'object') continue;
    const sid = str(r.session_id, 40);
    if (!sid || !/^[A-Za-z0-9_-]{4,40}$/.test(sid)) continue;
    const doc = { client_session_id: sid };
    for (const k of SESSION_COLUMNS.real) if (k in r) doc[k] = real(r[k]);
    for (const k of SESSION_COLUMNS.integer) if (k in r) doc[k] = int(r[k]);
    for (const k of SESSION_COLUMNS.text) if (k in r) doc[k] = r[k] == null || r[k] === '' ? null : String(r[k]).slice(0, 80);
    for (const k of SESSION_COLUMNS.time) if (k in r) doc[k] = isoTime(r[k]);
    if ('room_id' in r) { const room = str(r.room_id, 40); doc.room_id = room && ROOM_ID_RE.test(room) ? room : null; }
    sessions.push(doc);
  }

  return { ctx, name, events, sessions, received };
}

// ---------- database ----------
// db is a small wrapper (see lib/db.js): db.query(sql, params) -> { rows, rowCount }, db.exec(sql) for
// several statements, and db.transaction(fn) which runs fn(tx) and undoes everything if fn throws.

const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
const schemaDone = new WeakMap();
// Creates the tables on the first request of each server instance (every statement is safe to repeat).
function ensureSchema(db) {
  if (!schemaDone.has(db)) {
    schemaDone.set(db, db.exec(SCHEMA_SQL).catch((e) => { schemaDone.delete(db); throw e; }));
  }
  return schemaDone.get(db);
}

// Counts one request for key in the current minute. Returns true if the limit is exceeded.
async function overLimit(db, key, limit, now) {
  const win = Math.floor(now / RATE_WINDOW_MS);
  const r = await db.query(
    `INSERT INTO rate_limits (key, count, expires_at) VALUES ($1, 1, $2)
     ON CONFLICT (key) DO UPDATE SET count = rate_limits.count + 1
     RETURNING count`,
    [key + ':' + win, new Date((win + 2) * RATE_WINDOW_MS).toISOString()]);
  if (Math.random() < 0.02) {   // now and then, delete counters of past minutes
    db.query('DELETE FROM rate_limits WHERE expires_at < $1', [new Date(now).toISOString()]).catch(() => {});
  }
  return r.rows[0].count > limit;
}

async function writeBatch(db, batch) {
  await ensureSchema(db);
  const { ctx, name, events, sessions, received } = batch;
  const at = received.toISOString();
  return db.transaction(async (tx) => {
    if (ctx.username) {
      await tx.query('INSERT INTO participants (username, first_seen_at) VALUES ($1, $2) ON CONFLICT DO NOTHING', [ctx.username, at]);
    }
    // Creates the device, or updates it only if the secret matches. With another secret the WHERE
    // clause stops the update, no row comes back, and the whole batch is refused (and undone).
    const dev = await tx.query(
      `INSERT INTO devices (device_id, username, name, secret_hash, platform, app_version, first_app_version,
                            previous_device_id, created_at, last_seen_at, batches)
       VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8, $8, 1)
       ON CONFLICT (device_id) DO UPDATE SET
         username = coalesce(EXCLUDED.username, devices.username),
         name = coalesce(EXCLUDED.name, devices.name),
         platform = EXCLUDED.platform, app_version = EXCLUDED.app_version,
         last_seen_at = EXCLUDED.last_seen_at, batches = devices.batches + 1
       WHERE devices.secret_hash = EXCLUDED.secret_hash
       RETURNING device_id`,
      [ctx.userId, ctx.username, name || null, ctx.secretHash, ctx.platform, ctx.appVersion, ctx.previousUserId, at]);
    if (!dev.rowCount) throw new Unauthorized('wrong secret for this userId');

    let inserted = 0;
    if (events.length) {
      // one visit per opening of the app: first and latest event time
      const visits = new Map();
      for (const e of events) {
        const v = visits.get(e.visit) || { visit: e.visit, first: e.t, last: e.t };
        if (e.t < v.first) v.first = e.t;
        if (e.t > v.last) v.last = e.t;
        visits.set(e.visit, v);
      }
      await tx.query(
        `INSERT INTO visits (device_id, client_visit_id, started_at, ended_at, app_version, platform, demo, test_speed)
         SELECT $1::text, x.visit, x.first, x.last, $3::text, $4::text, $5::boolean, $6::real
         FROM jsonb_to_recordset($2::jsonb) AS x(visit text, first timestamptz, last timestamptz)
         ON CONFLICT (device_id, client_visit_id) DO UPDATE SET
           started_at = least(visits.started_at, EXCLUDED.started_at),
           ended_at = greatest(visits.ended_at, EXCLUDED.ended_at)`,
        [ctx.userId, JSON.stringify([...visits.values()]), ctx.appVersion, ctx.platform, ctx.demo, ctx.testSpeed]);
      const r = await tx.query(
        `INSERT INTO events (visit_id, client_event_id, seq, type, screen, target, label, props, client_ts, received_at)
         SELECT v.visit_id, x.id, x.seq, x.type, x.screen, x.target, x.label, x.props, x.t, $3::timestamptz
         FROM jsonb_to_recordset($2::jsonb)
           AS x(id text, visit text, seq integer, type text, screen text, target text, label text, props jsonb, t timestamptz)
         JOIN visits v ON v.device_id = $1::text AND v.client_visit_id = x.visit
         ON CONFLICT (visit_id, client_event_id) DO NOTHING`,
        [ctx.userId, JSON.stringify(events), at]);
      inserted = r.rowCount;
      // Only events stored for the first time are counted (the app may send the same events twice).
      if (inserted) await tx.query('UPDATE devices SET event_count = event_count + $2 WHERE device_id = $1', [ctx.userId, inserted]);
    }

    for (const s of sessions) {
      if (s.room_id) await tx.query('INSERT INTO rooms (room_id, first_seen_at) VALUES ($1, $2) ON CONFLICT DO NOTHING', [s.room_id, at]);
      // The column names come from the fixed lists SESSION_COLUMNS, never from the request.
      const cols = Object.keys(s);
      await tx.query(
        `INSERT INTO focus_sessions (device_id, created_at, updated_at, demo, test_speed, ${cols.join(', ')})
         VALUES ($1, $2, $2, $3, $4, ${cols.map((c, i) => '$' + (i + 5)).join(', ')})
         ON CONFLICT (device_id, client_session_id) DO UPDATE SET
           ${['updated_at', ...cols.filter((c) => c !== 'client_session_id')].map((c) => c + ' = EXCLUDED.' + c).join(', ')}`,
        [ctx.userId, at, ctx.demo, ctx.testSpeed, ...cols.map((c) => s[c])]);
    }
    return { inserted, duplicates: events.length - inserted, sessions: sessions.length };
  });
}

function setCors(req, res, env) {
  // This only decides which web pages may call the API from a browser. It is not a security barrier:
  // scripts outside a browser ignore it. The secret and the rate limits above do the protecting.
  const allowed = String(env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean);
  const origin = req.headers && req.headers.origin;
  if (allowed.includes('*')) res.setHeader('Access-Control-Allow-Origin', '*');
  else if (origin && allowed.includes(origin)) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Stats-Key');
}

// The caller's IP address, hashed so that no raw IP addresses are stored. On Vercel, x-forwarded-for is
// set by Vercel itself and cannot be faked by the caller.
function clientKey(req) {
  const h = req.headers || {};
  const ip = String(h['x-real-ip'] || String(h['x-forwarded-for'] || '').split(',')[0] || (req.socket && req.socket.remoteAddress) || 'unknown').trim();
  return 'ip:' + sha256('stpd-ip:' + ip).slice(0, 24);
}

async function readBody(req) {
  // On Vercel, req.body is already filled in (a string for text/plain, an object for JSON, null if empty).
  if ('body' in req) {
    let b;
    try { b = req.body; } catch (e) { throw new BadRequest('body could not be read'); }
    if (b !== undefined) return b;
  }
  if (typeof req.on !== 'function') return undefined;
  // Plain Node.js server: read the stream ourselves.
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY_BYTES) { reject(new BadRequest('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, status, obj, headers) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(headers || {})) res.setHeader(k, v);
  res.end(JSON.stringify(obj));
}

function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return crypto.timingSafeEqual(Buffer.from(sha256(a), 'hex'), Buffer.from(sha256(b), 'hex'));
}

async function handleTrack(req, res, getDb, env = {}, now = Date.now) {
  setCors(req, res, env);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }

  if (req.method === 'GET') {
    // Health check: is the database reachable? With the header "X-Stats-Key: <STATS_KEY>", also returns
    // counts. A header, not ?key=..., so the key does not end up in web server logs or browser history.
    try {
      const db = await getDb();
      await ensureSchema(db);
      const out = { ok: true, database: 'connected' };
      if (env.STATS_KEY && sameSecret(req.headers && req.headers['x-stats-key'], env.STATS_KEY)) {
        const r = await db.query(`SELECT
          (SELECT count(*) FROM participants)::int AS participants, (SELECT count(*) FROM devices)::int AS devices,
          (SELECT count(*) FROM visits)::int AS visits, (SELECT count(*) FROM events)::int AS events,
          (SELECT count(*) FROM focus_sessions)::int AS focus_sessions`);
        out.counts = r.rows[0];
      }
      return send(res, 200, out);
    } catch (e) {
      console.error('health check failed', e.message);
      return send(res, 503, { ok: false, database: 'unreachable' });
    }
  }

  if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'use POST' });

  const t = now();
  let batch;
  try { batch = normalize(await readBody(req), t); }
  catch (e) {
    if (e instanceof BadRequest) return send(res, 400, { ok: false, error: e.message });
    throw e;
  }
  try {
    const db = await getDb();
    await ensureSchema(db);
    if (await overLimit(db, clientKey(req), posInt(env.RATE_LIMIT_IP, DEFAULT_RATE_LIMIT_IP), t) ||
        await overLimit(db, batch.ctx.rateKey, posInt(env.RATE_LIMIT_USER, DEFAULT_RATE_LIMIT_USER), t)) {
      return send(res, 429, { ok: false, error: 'too many requests' }, { 'Retry-After': '60' });
    }
    const result = await writeBatch(db, batch);
    return send(res, 200, { ok: true, ...result });
  } catch (e) {
    if (e instanceof Unauthorized) return send(res, 401, { ok: false, error: e.message });
    console.error('write failed', e.message);
    return send(res, 500, { ok: false, error: 'database error' });
  }
}

module.exports = { handleTrack, normalize, writeBatch, overLimit, ensureSchema, BadRequest, Unauthorized, MAX_EVENTS, SCHEMA_SQL };
