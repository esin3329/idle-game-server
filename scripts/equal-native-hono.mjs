import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import jwt from 'jsonwebtoken';
import pg from 'pg';

const { DATABASE_URL, PORT, JWT_KEY, BENCH_READ_SQL, BENCH_WRITE_SQL } = process.env;
const db = new URL(DATABASE_URL);
if (db.hostname !== '127.0.0.1' ||
    [...db.searchParams.keys()].some(key => !['sslmode', 'application_name'].includes(key))) {
  throw new Error('Only the isolated local benchmark DB is allowed');
}
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 10, connectionTimeoutMillis: 5000 });
const readSql = readFileSync(BENCH_READ_SQL, 'utf8');
const writeSql = readFileSync(BENCH_WRITE_SQL, 'utf8');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const app = new Hono();
app.use('/bench/*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  const auth = c.req.header('Authorization');
  if (!auth?.startsWith('Bearer ')) return c.json({ error: 'unauthorized' }, 401);
  let claims;
  try { claims = jwt.verify(auth.slice(7), JWT_KEY, { algorithms: ['HS256'], clockTimestamp: Date.now() / 1000 }); }
  catch { return c.json({ error: 'unauthorized' }, 401); }
  if (typeof claims !== 'object' || typeof claims.sub !== 'string' || !uuid.test(claims.sub) || !Number.isFinite(claims.exp)) {
    return c.json({ error: 'unauthorized' }, 401);
  }
  c.set('subject', claims.sub);
  await next();
});
async function execute(c, sql, params) {
  try {
    const { rows } = await pool.query(sql, params);
    if (!rows.length) return c.json({ error: 'not_found' }, 404);
    c.header('Content-Type', 'application/json');
    return c.body(rows[0].payload);
  } catch { return c.json({ error: 'database_unavailable' }, 503); }
}
app.get('/bench/read', c => execute(c, readSql, [c.get('subject')]));
app.post('/bench/claim', c => {
  const key = c.req.header('Idempotency-Key');
  return key && uuid.test(key.toLowerCase()) ? execute(c, writeSql, [c.get('subject'), key]) : c.json({ error: 'invalid_key' }, 400);
});
serve({ hostname: '127.0.0.1', port: Number(PORT), fetch: app.fetch });
