import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import EmbeddedPostgres from 'embedded-postgres';
import { Hono } from 'hono';
import jwt from 'jsonwebtoken';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPostgresTransactionDepth, isInPostgresTransaction, runInSavepoint, withTransaction } from '../core/db/postgres.js';
import { authContext } from '../core/http/auth.js';
import type { AppEnv } from '../core/http/types.js';
import { registerUserTransaction } from '../modules/auth/postgres.repository.js';
import { getDb, withPostgresConnection, withPostgresTransaction } from '../db/postgres-connection.js';
import { migratePostgres } from '../db/postgres-migrate.js';
import { AppError } from '../shared/errors.js';
import { idempotencyGuard } from '../shared/idempotency.js';
import { jwtAuth, operatorAuth } from '../shared/jwt-auth.js';
import { getMetrics } from '../shared/metrics.js';
import { playerIdForUser, requirePlayerOwnership } from '../shared/player-identity.js';
import { rateLimit } from '../shared/rate-limit.js';
import worker from '../worker.js';

const jwtSecret = randomUUID();
const bearer = (sub: string, expiresIn = 3600) =>
  'Bearer ' + jwt.sign({ sub, type: 'access', role: 'admin' }, jwtSecret, { expiresIn });

beforeEach(() => {
  vi.stubEnv('DB_DRIVER', 'postgres');
  vi.stubEnv('DATABASE_URL', undefined);
  vi.stubEnv('AUTH_PROVIDER', 'local');
  vi.stubEnv('JWT_ACCESS_SECRET', jwtSecret);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('worker catalog routing without a database binding', () => {
  const env = { ASSETS: { fetch: vi.fn() }, AI_RUNS_QUEUE: { send: vi.fn() } } as unknown as Parameters<typeof worker.fetch>[1];
  const origin = process.env.CORS_ORIGIN?.split(',')[0] ?? 'http://localhost:5173';

  it.each([
    '/api/parts', '/api/parts/medium_frame', '/api/research', '/api/upgrades',
    '/api/upgrades/machine_gun_1', '/api/upgrades/group/machine_gun',
    '/api/crafting/blueprints', '/api/stages/stage_01_ruins/bosses',
  ])('GET %s still runs Hono middleware', async (path) => {
    const before = getMetrics().requests as { total: number };
    const response = await worker.fetch(new Request('https://game.test' + path + '?v=1', {
      headers: { Origin: origin, 'X-Request-Id': 'catalog-request', Authorization: 'Bearer unused' },
    }), env);
    expect(response.status).toBe(200);
    expect(response.headers.get('X-Request-Id')).toBe('catalog-request');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(origin);
    expect(response.headers.has('X-Stage-Cache')).toBe(false);
    expect(getMetrics().requests).toEqual({ total: before.total + 1 });
  });

  it.each([
    ['GET', '/api/parts/my'], ['GET', '/api/parts/%6Dy'], ['GET', '/api/research/my'],
    ['POST', '/api/auth/login'], ['POST', '/api/parts/equip'], ['HEAD', '/api/parts'],
    ['GET', '/api/stages/stage_01_ruins'], ['GET', '/api/stages/stage_01_ruins/requirements'],
  ])('%s %s requires the database', async (method, path) => {
    const response = await worker.fetch(new Request('https://game.test' + path, { method }), env);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
  });
});

function testApp() {
  const app = new Hono<AppEnv>();
  app.onError((err, c) => {
    if (!(err instanceof AppError)) throw err;
    return c.json({ code: err.code }, err.status as 400 | 401 | 403 | 409 | 429);
  });
  return app;
}

describe('PostgreSQL request pipeline', () => {
  let postgres: EmbeddedPostgres;
  let url: string;

  beforeAll(async () => {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    await once(server.close(), 'close');
    if (!address || typeof address === 'string') throw new Error('Could not allocate a PostgreSQL port');
    const password = randomUUID();
    postgres = new EmbeddedPostgres({
      databaseDir: await mkdtemp(join(tmpdir(), 'pipeline-pg-')), persistent: false,
      user: 'postgres', password, port: address.port, initdbFlags: ['--locale=C', '--encoding=UTF8'],
      onLog: () => {}, onError: () => {},
    });
    await postgres.initialise();
    await postgres.start();
    url = `postgresql://postgres:${password}@127.0.0.1:${address.port}/postgres`;
    await migratePostgres(url);
  }, 180_000);

  afterAll(async () => { await postgres?.stop(); }, 60_000);

  it('joins a direct transaction and rolls back only the explicit savepoint', async () => {
    await withPostgresConnection(url, async () => {
      await getDb().execute(sql`CREATE TEMP TABLE writes (value text)`);
      await withPostgresTransaction(async () => {
        const outer = getDb();
        const savepoints = vi.spyOn(outer, 'transaction');
        expect(isInPostgresTransaction()).toBe(true);
        await withTransaction(async () => {
          expect(getPostgresTransactionDepth()).toBe(1);
          expect(getDb()).toBe(outer);
          await getDb().execute(sql`INSERT INTO writes VALUES ('outer')`);
        });
        expect(savepoints).not.toHaveBeenCalled();
        await expect(runInSavepoint(async () => {
          expect(getPostgresTransactionDepth()).toBe(2);
          await getDb().execute(sql`INSERT INTO writes VALUES ('inner')`);
          throw new Error('undo inner');
        })).rejects.toThrow('undo inner');
        expect(savepoints).toHaveBeenCalledTimes(1);
        expect(getPostgresTransactionDepth()).toBe(1);
        expect(getDb()).toBe(outer);
      });
      expect(getPostgresTransactionDepth()).toBe(0);
      expect((await getDb().execute(sql`SELECT value FROM writes`)).rows).toEqual([{ value: 'outer' }]);
    });
  });

  it.each([false, true])('keeps rate limits across 4xx responses (inside transaction = %s)', async (inside) => {
    const app = testApp();
    const path = inside ? '/mutation' : '/login';
    const limit = rateLimit(1, 60_000);
    if (inside) app.post(path, idempotencyGuard);
    app.post(path, limit, (c) => c.json({ code: 'BAD_REQUEST' }, 400));
    const send = () => app.request(path, { method: 'POST', headers: { 'Idempotency-Key': randomUUID() } });
    await withPostgresConnection(url, async () => {
      const connections = vi.spyOn(Client.prototype, 'connect');
      expect((await send()).status).toBe(400);
      const blocked = await send();
      expect(blocked.status).toBe(429);
      expect(await blocked.json()).toEqual({ code: 'RATE_LIMITED' });
      expect(connections).toHaveBeenCalledTimes(inside ? 2 : 0);
    });
  });

  it('uses only one connection and the counter upsert for a malformed login', async () => {
    const connections = vi.spyOn(Client.prototype, 'connect');
    const queries = vi.spyOn(Client.prototype, 'query');
    const request = new Request('https://game.test/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    const response = await worker.fetch(request, { DATABASE_URL: url } as Parameters<typeof worker.fetch>[1]);
    expect(response.status).toBe(400);
    expect(connections).toHaveBeenCalledTimes(1);
    expect(queries).toHaveBeenCalledTimes(1);
    expect(queries.mock.calls[0][0]).toMatchObject({ text: expect.stringContaining('game.request_rate_limits') });
  });

  it('rolls back failed writes, commits uncached choices, and replays only a matching success', async () => {
    const app = testApp();
    const key = randomUUID();
    const send = (body: string) => app.request('/mutate', {
      method: 'POST', headers: { 'Idempotency-Key': key }, body,
    });
    app.post('/mutate', idempotencyGuard, async (c) => {
      const value = await c.req.text();
      await getDb().execute(sql`INSERT INTO writes VALUES (${value})`);
      if (value === 'reject') throw new AppError('rejected', 400, 'BAD_REQUEST');
      if (value === 'choices') {
        c.set('commitOnError', true);
        return c.json({ code: 'CHOICES_GENERATED' }, 400);
      }
      return c.json({ key: c.get('idempotencyKey'), depth: getPostgresTransactionDepth() }, 201);
    });
    await withPostgresConnection(url, async () => {
      await getDb().execute(sql`CREATE TEMP TABLE writes (value text)`);
      const rejected = await send('reject');
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toEqual({ code: 'BAD_REQUEST' });
      const choices = await send('choices');
      expect(choices.status).toBe(400);
      expect(await choices.json()).toEqual({ code: 'CHOICES_GENERATED' });
      const success = await send('select');
      const replay = await send('select');
      expect([success.status, replay.status]).toEqual([201, 201]);
      const result = await success.json();
      expect(result).toEqual({ key: expect.stringMatching(/^[a-f0-9]{64}$/), depth: 1 });
      expect(await replay.json()).toEqual(result);
      const conflict = await send('different');
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toEqual({ code: 'IDEMPOTENCY_CONFLICT' });
      expect((await getDb().execute(sql`SELECT value FROM writes ORDER BY value`)).rows)
        .toEqual([{ value: 'choices' }, { value: 'select' }]);
    });
  });

  it.each(['local', 'supabase'])('loads %s identity and repeated ownership checks with one query', async (provider) => {
    await withPostgresConnection(url, async () => {
      const { userId, playerId } = await registerUserTransaction(provider + '@example.test', provider, 'test');
      if (provider === 'supabase') {
        vi.stubEnv('AUTH_PROVIDER', provider);
        vi.stubEnv('SUPABASE_URL', 'https://supabase.test');
        vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'test');
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ id: userId })));
      }
      const app = testApp();
      app.get('/me', jwtAuth, async (c) => {
        const id = c.get('userId');
        const resolved = await playerIdForUser(id);
        const owned = await requirePlayerOwnership(id, resolved);
        return c.json({ context: authContext.getStore(), bound: c.get('playerId'), owned });
      });
      const queries = vi.spyOn(Client.prototype, 'query');
      const response = await app.request('/me', { headers: { Authorization: bearer(userId) } });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ context: { userId, playerId, role: 'user' }, bound: playerId, owned: playerId });
      expect(queries).toHaveBeenCalledTimes(1);
      expect(authContext.getStore()).toBeUndefined();
    });
  });

  it('rejects a different player before replay or charging their rate limit', async () => {
    const { userId } = await withPostgresConnection(url, () =>
      registerUserTransaction('claim@example.test', 'claim', 'test'));
    const queries = vi.spyOn(Client.prototype, 'query');
    const request = new Request(`https://game.test/api/players/${randomUUID()}/claim`, {
      method: 'POST', headers: { Authorization: bearer(userId), 'Idempotency-Key': randomUUID() },
    });
    const response = await worker.fetch(request, { DATABASE_URL: url } as Parameters<typeof worker.fetch>[1]);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'FORBIDDEN' });
    expect(queries).toHaveBeenCalledTimes(1);
  });

  it('keeps legacy player fallback and other-user lookups separate from the current identity', async () => {
    const legacyId = randomUUID();
    const owner = await withPostgresConnection(url, async () => {
      await getDb().execute(sql`
        INSERT INTO game.users (id, email, nickname, password_hash, created_at, updated_at)
        VALUES (${legacyId}, 'legacy@example.test', 'legacy', 'test', now(), now())`);
      return registerUserTransaction('owner@example.test', 'owner', 'test');
    });
    const app = testApp();
    app.get('/me', jwtAuth, async (c) => {
      const other = await playerIdForUser(owner.userId);
      return c.json({ other, self: await playerIdForUser(c.get('userId')) });
    });
    const send = (id: string) => withPostgresConnection(url, async () => {
      const res = await app.request('/me', { headers: { Authorization: bearer(id) } });
      return res.json();
    });
    const queries = vi.spyOn(Client.prototype, 'query');
    expect(await Promise.all([send(legacyId), send(owner.userId)])).toEqual([
      { self: legacyId, other: owner.playerId }, { self: owner.playerId, other: owner.playerId },
    ]);
    expect(queries).toHaveBeenCalledTimes(3); // Two identities plus one cross-user lookup.
  });

  it('checks current status, role, and suspension windows before operator access', async () => {
    await withPostgresConnection(url, async () => {
      const { userId, playerId } = await registerUserTransaction('operator@example.test', 'operator', 'test');
      const app = testApp();
      app.get('/ops', operatorAuth, async (c) => c.json({ id: await playerIdForUser(c.get('userId')) }));
      const send = (token = bearer(userId)) => app.request('/ops', { headers: { Authorization: token } });
      const denied = async (code: string, token?: string) => {
        const response = await send(token);
        expect(response.status).toBe(['UNAUTHORIZED', 'INVALID_TOKEN', 'TOKEN_EXPIRED'].includes(code) ? 401 : 403);
        expect(await response.json()).toEqual({ code });
      };
      await denied('UNAUTHORIZED', '');
      await denied('INVALID_TOKEN', 'Bearer bad-token');
      await denied('TOKEN_EXPIRED', bearer(userId, -1));
      await denied('ACCOUNT_NOT_LINKED', bearer(randomUUID()));
      await denied('FORBIDDEN');
      await getDb().execute(sql`UPDATE game.users SET role = 'admin', status = 'disabled' WHERE id = ${userId}`);
      await denied('ACCOUNT_DISABLED');
      await getDb().execute(sql`UPDATE game.users SET status = 'active' WHERE id = ${userId}`);
      await getDb().execute(sql`
        INSERT INTO game.account_sanctions (id, user_id, operator_id, type, reason_text, starts_at, expires_at, created_at)
        VALUES (${randomUUID()}, ${userId}, ${userId}, 'suspension', 'future', now() + interval '1 day', NULL, now()),
               (${randomUUID()}, ${userId}, ${userId}, 'suspension', 'past', now() - interval '2 days', now() - interval '1 day', now()),
               (${randomUUID()}, ${userId}, ${userId}, 'battle_restriction', 'other', now(), NULL, now())`);
      expect(await (await send()).json()).toEqual({ id: playerId });
      await getDb().execute(sql`UPDATE game.account_sanctions SET starts_at = now() WHERE user_id = ${userId} AND reason_text = 'future'`);
      await denied('ACCOUNT_SUSPENDED');
    });
  });
});
