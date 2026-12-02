'use strict';
// POST /api/track  : the app sends batches of events and finished focus sessions here.
// GET  /api/track  : health check (send the header X-Stats-Key: <STATS_KEY> to also see row counts).
// Settings (Vercel → Project → Settings → Environment Variables):
//   DATABASE_URL     PostgreSQL connection string, e.g. from Neon (required; POSTGRES_URL also works)
//   ALLOWED_ORIGINS  sites allowed to call this API, comma separated (optional, default: *)
//   STATS_KEY        any secret word, to read counts from the health check (optional)
//   RATE_LIMIT_IP    requests per minute allowed from one IP address (optional, default: 300)
//   RATE_LIMIT_USER  requests per minute allowed from one phone (optional, default: 30)
//   PG_POOL_MAX      database connections per function instance (optional, default: 3)
// The tables are created automatically on the first request (db/schema.sql).
const { Pool } = require('pg');
const { handleTrack } = require('../lib/ingest');
const { fromPgPool } = require('../lib/db');

// One small connection pool per running function instance, reused between requests.
let db = null;
function getDb() {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) return Promise.reject(new Error('DATABASE_URL is not set'));
  if (!db) {
    const pool = new Pool({ connectionString: url, max: Number(process.env.PG_POOL_MAX) || 3, connectionTimeoutMillis: 5000, idleTimeoutMillis: 10000 });
    pool.on('error', (e) => console.error('database connection error', e.message));   // an idle connection dropped
    db = fromPgPool(pool);
  }
  return Promise.resolve(db);
}

module.exports = (req, res) => handleTrack(req, res, getDb, process.env);
// Closes the database connections (for tests and local servers; Vercel never needs it).
module.exports.close = async () => { const d = db; db = null; if (d) await d.end(); };
