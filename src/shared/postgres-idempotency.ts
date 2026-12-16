import type { Next } from 'hono';
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { getDb, withTransaction } from '../core/db/postgres.js';
import { AppError } from './errors.js';
import type { IdempotencyContext } from './idempotency.js';

class RollbackResponse extends Error {}

export async function postgresIdempotency(c: IdempotencyContext, next: Next, key: string): Promise<Response | void> {
  const body = await c.req.raw.clone().text();
  const principal = c.get('userId') ?? c.req.header('CF-Connecting-IP') ?? 'anonymous';
  const scopedKey = createHash('sha256')
    .update(JSON.stringify([principal, c.req.method, c.req.url, key]))
    .digest('hex');
  const requestHash = createHash('sha256').update(body).digest('hex');

  const execute = async () => {
    const db = getDb();
    // Serialize all guarded writes of one principal (as the removed request-wide middleware did) so
    // concurrent requests with different keys cannot both act on the same stale read (e.g. double-paid upgrades).
    // Lock order is always principal -> key, so the two locks cannot deadlock.
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'request:' + principal}, 0))`);
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'idempotency:' + scopedKey}, 0))`);
    const cached = await db.execute<{ request_hash: string; status: number; response_body: string }>(sql`
      SELECT request_hash, status, response_body FROM game.request_idempotency
      WHERE scope_key = ${scopedKey} AND expires_at > CURRENT_TIMESTAMP`);
    const entry = cached.rows[0];
    if (entry) {
      if (entry.request_hash !== requestHash) {
        throw new AppError('동일한 키가 다른 요청에 사용되었습니다.', 409, 'IDEMPOTENCY_CONFLICT');
      }
      return new Response(entry.status === 204 || entry.status === 205 ? null : entry.response_body, {
        status: entry.status,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    }

    c.set('idempotencyKey', scopedKey);
    await next();
    // Hono may have converted a thrown error to a response before next() returns.
    if (c.res.status >= 400 && !c.get('commitOnError')) throw new RollbackResponse();
    if (c.res.status >= 200 && c.res.status < 300) {
      const responseBody = await c.res.clone().text();
      await db.execute(sql`
        INSERT INTO game.request_idempotency(scope_key, request_hash, status, response_body, expires_at)
        VALUES(${scopedKey}, ${requestHash}, ${c.res.status}, ${responseBody}, CURRENT_TIMESTAMP + INTERVAL '24 hours')
        ON CONFLICT(scope_key) DO UPDATE SET request_hash = EXCLUDED.request_hash,
          status = EXCLUDED.status, response_body = EXCLUDED.response_body, expires_at = EXCLUDED.expires_at`);
    }
  };

  try {
    return await withTransaction(execute);
  } catch (error) {
    if (!(error instanceof RollbackResponse)) throw error;
    return c.res;
  }
}
