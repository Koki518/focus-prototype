'use strict';
// The small database interface used by lib/ingest.js, so the same code runs on a real PostgreSQL
// server (node-postgres) and, in the tests, on PGlite (Postgres running inside Node):
//   query(sql, params) -> { rows, rowCount }    one statement with $1, $2... parameters
//   exec(sql)                                     several statements, no parameters (the schema)
//   transaction(fn)                               runs fn(tx); everything is undone if fn throws

// pool: a pg.Pool
function fromPgPool(pool) {
  const wrap = (c) => ({
    query: (sql, params) => c.query(sql, params),
    exec: (sql) => c.query(sql),
  });
  return {
    ...wrap(pool),
    async transaction(fn) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const out = await fn(wrap(c));
        await c.query('COMMIT');
        return out;
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally { c.release(); }
    },
    end: () => pool.end(),
  };
}

// db: a PGlite instance (tests only)
function fromPglite(db) {
  const wrap = (c) => ({
    query: async (sql, params) => { const r = await c.query(sql, params); return { rows: r.rows, rowCount: r.affectedRows != null ? r.affectedRows : r.rows.length }; },
    exec: (sql) => c.exec(sql),
  });
  return { ...wrap(db), transaction: (fn) => db.transaction((tx) => fn(wrap(tx))), end: () => db.close() };
}

module.exports = { fromPgPool, fromPglite };
