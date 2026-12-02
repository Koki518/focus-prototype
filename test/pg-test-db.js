'use strict';
// A real PostgreSQL for the tests, running inside Node (PGlite): nothing to install.
const { PGlite } = require('@electric-sql/pglite');
const { fromPglite } = require('../lib/db');
const { ensureSchema } = require('../lib/ingest');

async function newTestDb() {
  const db = fromPglite(await PGlite.create());
  await ensureSchema(db);
  return db;
}
module.exports = { newTestDb };
