import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import EmbeddedPostgres from 'embedded-postgres';
import jwt from 'jsonwebtoken';
import { closePostgresPool, getDb, withTransaction } from '../core/db/postgres.js';
import { resetAllMemoryStores } from '../core/testing/memory-registry.js';
import { postgresAdminRepo } from '../db/postgres-admin.repository.js';
import { postgresAuthRepo, registerUserTransaction } from '../db/postgres-auth.repository.js';
import { migratePostgres } from '../db/postgres-migrate.js';
import { clearIdempotencyCache } from '../shared/idempotency.js';
import type { User } from '../types.js';

// The legacy JSON adapters and the app's global CORS policy read env at import time.
const directory = mkdtempSync(join(tmpdir(), 'auth-admin-'));
const gameOrigin = 'https://game.example.test';
const adminOrigin = 'https://ops.example.test';
const localOrigins = ['http://localhost:3000', 'http://127.0.0.1:3000'];
for (const name of ['USERS', 'SESSIONS', 'SANCTIONS', 'PROFILES', 'WALLETS', 'ADMIN_GRANTS']) {
  vi.stubEnv(`DATA_FILE_${name}`, join(directory, `${name}.json`));
}
vi.stubEnv('DATA_FILE', join(directory, 'players.json'));
vi.stubEnv('CORS_ORIGIN', gameOrigin);
const { memoryAuthRepo } = await import('../modules/auth/memory.repository.js');
const { memoryAdminRepo, seedJsonSecurityEvent } = await import('../modules/admin/memory.repository.js');
const { adminRoutes, resolveAdminCorsOrigins } = await import('../modules/admin/index.js');
const { refreshTokens, registerUser } = await import('../shared/auth-service.js');
const { app } = await import('../app.js');
vi.unstubAllEnvs();

const now = new Date().toISOString();
const admin: User = {
  id: crypto.randomUUID(), role: 'admin', email: 'admin@example.test', nickname: 'Admin',
  passwordHash: 'private-hash', refreshToken: 'private-token', status: 'active', createdAt: now, updatedAt: now,
};

function headers() {
  const token = jwt.sign({ sub: admin.id, type: 'access' }, process.env.JWT_ACCESS_SECRET!, { expiresIn: '1h' });
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() };
}

beforeAll(async () => {
  await memoryAuthRepo.createUser({ ...admin });
});

beforeEach(() => {
  vi.stubEnv('DB_DRIVER', 'json');
  vi.stubEnv('AUTH_PROVIDER', 'local');
  vi.stubEnv('ADMIN_CORS_ORIGIN', undefined);
  vi.stubEnv('CORS_ORIGIN', gameOrigin);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearIdempotencyCache();
  resetAllMemoryStores();
});

afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe('admin CORS', () => {
  it('trims and deduplicates the admin list, falls back on blank values and keeps local defaults', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('ADMIN_CORS_ORIGIN', ` , ${adminOrigin}, https://other.example.test, ,${adminOrigin} `);
    expect(resolveAdminCorsOrigins()).toEqual([adminOrigin, 'https://other.example.test']);
    vi.stubEnv('ADMIN_CORS_ORIGIN', ' , ');
    vi.stubEnv('CORS_ORIGIN', ` ${gameOrigin}, ,${gameOrigin} `);
    expect(resolveAdminCorsOrigins()).toEqual([gameOrigin]);
    vi.stubEnv('CORS_ORIGIN', undefined);
    expect(resolveAdminCorsOrigins()).toEqual(localOrigins);
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('ADMIN_CORS_ORIGIN', `${adminOrigin},${localOrigins[0]}`);
    expect(resolveAdminCorsOrigins()).toEqual([adminOrigin, ...localOrigins]);
  });

  it('handles admin preflight before authentication and only reflects allowed origins', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('ADMIN_CORS_ORIGIN', adminOrigin);
    const preflight = (origin: string) => adminRoutes.request('/admin/users', {
      method: 'OPTIONS',
      headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'Authorization' },
    });
    const allowed = await preflight(adminOrigin);
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe(adminOrigin);
    expect(allowed.headers.get('Access-Control-Allow-Methods')).toBe('GET,POST,PUT,DELETE');
    expect(allowed.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type,Authorization,Idempotency-Key');
    expect(allowed.headers.get('Access-Control-Max-Age')).toBe('3600');
    expect(allowed.headers.get('Vary')).toContain('Origin');
    for (const origin of [gameOrigin, ...localOrigins]) {
      expect((await preflight(origin)).headers.has('Access-Control-Allow-Origin')).toBe(false);
    }
    vi.stubEnv('NODE_ENV', 'test');
    for (const origin of localOrigins) {
      expect((await preflight(origin)).headers.get('Access-Control-Allow-Origin')).toBe(origin);
    }
  });

  it('answers composed-app admin preflights from ADMIN_CORS_ORIGIN only', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('ADMIN_CORS_ORIGIN', adminOrigin);
    const preflight = (path: string, origin: string) => app.request(path, {
      method: 'OPTIONS',
      headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'Authorization' },
    });
    expect((await preflight('/api/admin/users', adminOrigin)).headers.get('Access-Control-Allow-Origin')).toBe(adminOrigin);
    expect((await preflight('/api/admin/users', gameOrigin)).headers.has('Access-Control-Allow-Origin')).toBe(false);
    expect((await preflight('/api/stages', gameOrigin)).headers.get('Access-Control-Allow-Origin')).toBe(gameOrigin);
    expect((await preflight('/api/stages', adminOrigin)).headers.has('Access-Control-Allow-Origin')).toBe(false);
  });

  it('honors the fallback on /api preflight and narrows the global allowlist on admin responses', async () => {
    const preflight = await app.request('/api/admin/health', { method: 'OPTIONS', headers: { Origin: gameOrigin } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(gameOrigin);
    vi.stubEnv('ADMIN_CORS_ORIGIN', adminOrigin);
    const health = (origin: string) => app.request('/api/admin/health', { headers: { ...headers(), Origin: origin } });
    const allowed = await health(adminOrigin);
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe(adminOrigin);
    expect((await health(gameOrigin)).headers.has('Access-Control-Allow-Origin')).toBe(false);
    const unauthorized = await app.request('/api/admin/health', { headers: { Origin: adminOrigin } });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get('Access-Control-Allow-Origin')).toBe(adminOrigin);
  });
});

describe('admin validation and response contracts', () => {
  const target = `/users/${admin.id}`;
  const grant = { resourceType: 'currency', resourceCode: 'scrap', reasonText: 'test grant' };
  const sanction = { type: 'battle_restriction', reasonText: 'test sanction' };
  const operator = { nickname: 'Staff', password: 'long-enough', email: 'staff@example.test', role: 'operator' };
  const invalid: [string, string, unknown, string][] = [
    ['PUT', `${target}/suspend`, { reason: 1 }, '사유가 필요합니다.'],
    ['PUT', `${target}/unsuspend`, {}, '사유가 필요합니다.'],
    ['PUT', `${target}/sanctions/abc/revoke`, { reason: '' }, '사유가 필요합니다.'],
    ['POST', `${target}/sanctions`, { ...sanction, type: 'chat_ban' }, '지원하지 않는 제재 유형입니다.'],
    ['POST', `${target}/sanctions`, { ...sanction, reasonText: 'no' }, '충분한 사유가 필요합니다 (5자 이상).'],
    ['POST', `${target}/sanctions`, { ...sanction, expiresAt: 'invalid' }, '유효하지 않은 만료일입니다.'],
    ['POST', `${target}/sanctions`, { ...sanction, expiresAt: '2000-01-01' }, '만료일은 현재 이후여야 합니다.'],
    ['POST', `${target}/sanctions`, { ...sanction, expiresAt: '9999-01-01' }, '최대 제재 기간은 365일입니다.'],
    ['POST', `${target}/grants`, {}, 'resourceType, resourceCode는 필수입니다.'],
    ['POST', `${target}/grants`, { ...grant, resourceType: 'other' }, 'resourceType은 currency 또는 item이어야 합니다.'],
    ['POST', `${target}/grants`, { ...grant, resourceCode: 'other' }, '지원하지 않는 재화입니다.'],
    ['POST', `${target}/grants`, { ...grant, amount: 0.5 }, '유효한 amount가 필요합니다 (-100000 ~ 100000, 0 제외).'],
    ['POST', `${target}/grants`, { ...grant, amount: '10' }, '유효한 amount가 필요합니다 (-100000 ~ 100000, 0 제외).'],
    ['POST', '/operators', {}, 'email, password, nickname은 필수입니다.'],
    ['POST', '/operators', { ...operator, password: 'short' }, '비밀번호는 8자 이상이어야 합니다.'],
    ['POST', '/operators', { ...operator, role: 'owner' }, 'role은 operator 또는 admin이어야 합니다.'],
    ['PUT', '/operators/abc/role', { role: 'user' }, 'role은 operator 또는 admin이어야 합니다.'],
    ['PUT', '/operators/abc/role', { role: 'admin' }, '사유가 필요합니다.'],
    ['PUT', '/security-events/abc/review', { resolution: [] }, 'resolution이 필요합니다.'],
    ['POST', '/ai/analyze', { question: 'bad' }, '분석 요청 형식이 올바르지 않습니다.'],
  ];

  it.each(invalid)('%s %s rejects invalid input (#%#)', async (method, path, body, error) => {
    const response = await app.request('/api/admin' + path, { method, headers: headers(), body: JSON.stringify(body) });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error, code: 'BAD_REQUEST' });
  });

  it('keeps the malformed JSON error and checks the sanction target before expiry', async () => {
    const malformed = await app.request('/api/admin/operators', { method: 'POST', headers: headers(), body: '{' });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ code: 'INVALID_JSON', requestId: expect.any(String) });
    const missing = await app.request('/api/admin/users/missing/sanctions', {
      method: 'POST', headers: headers(), body: JSON.stringify({ ...sanction, expiresAt: 'invalid' }),
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: '사용자를 찾을 수 없습니다.', code: 'NOT_FOUND' });
  });

  it('bounds pagination and preserves query validation errors', async () => {
    const list = await app.request('/api/admin/users?limit=500&offset=-1', { headers: headers() });
    expect(await list.json()).toMatchObject({ limit: 100, offset: 0, total: 1 });
    for (const route of ['security-events', 'audit-logs']) {
      const response = await app.request(`/api/admin/${route}?end=bad`, { headers: headers() });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: 'BAD_REQUEST', error: '유효하지 않은 날짜 형식입니다: end' });
    }
  });

  it('redacts both password and refresh credentials from account details', async () => {
    const response = await app.request('/api/admin' + target, { headers: headers() });
    const detail = await response.json();
    expect(detail).toMatchObject({ id: admin.id, email: admin.email });
    expect(detail).not.toHaveProperty('passwordHash');
    expect(detail).not.toHaveProperty('refreshToken');
  });

  it('keeps the AI queue unavailable on JSON after successful input validation', async () => {
    const response = await app.request('/api/admin/ai/analyze', {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ targetUserId: admin.id, provider: 'gemini', caseType: 'missing_reward', question: 'Where is the reward?' }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'AI 분석 큐에는 PostgreSQL 저장소가 필요합니다.', code: 'AI_QUEUE_REQUIRES_POSTGRES' });
  });
});

describe('auth and admin repositories', () => {
  function sessionFixture() {
    const token = jwt.sign(
      { sub: admin.id, type: 'refresh', jti: crypto.randomUUID() },
      process.env.JWT_REFRESH_SECRET!, { expiresIn: '1h' },
    );
    const session = {
      id: crypto.randomUUID(), userId: admin.id, tokenHash: createHash('sha256').update(token).digest('hex'),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(), createdAt: now,
    };
    return { token, session };
  }

  it('allows just one simultaneous rotation on the JSON adapter', async () => {
    const { token, session } = sessionFixture();
    await memoryAuthRepo.createSession(session);
    const results = await Promise.allSettled([refreshTokens(token), refreshTokens(token)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual(expect.objectContaining({
      status: 'rejected', reason: expect.objectContaining({ status: 401, code: 'TOKEN_EXPIRED' }),
    }));
    await expect(refreshTokens(token)).rejects.toMatchObject({ status: 401, code: 'TOKEN_EXPIRED' });
  });

  it('clears both memory caches without deleting persisted JSON data', async () => {
    const cached = await memoryAuthRepo.findUserById(admin.id);
    cached!.nickname = 'unsaved';
    seedJsonSecurityEvent({ userId: admin.id, eventType: 'test_event' });
    expect((await memoryAuthRepo.findUserById(admin.id))?.nickname).toBe('unsaved');
    expect(await memoryAdminRepo.listSecurityEvents()).toHaveLength(1);

    resetAllMemoryStores();

    expect((await memoryAuthRepo.findUserById(admin.id))?.nickname).toBe(admin.nickname);
    expect(await memoryAdminRepo.listSecurityEvents()).toEqual([]);
  });
});

describe('PostgreSQL transaction boundaries', () => {
  let postgres: EmbeddedPostgres;
  let connectionString: string;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (!address || typeof address === 'string') throw new Error('Expected an ephemeral TCP port');

    const password = crypto.randomUUID();
    const port = address.port;
    postgres = new EmbeddedPostgres({
      databaseDir: join(directory, 'postgres'), user: 'postgres', password, port,
      initdbFlags: ['--locale=C', '--encoding=UTF8'], onLog: () => {},
    });
    await postgres.initialise();
    await postgres.start();
    connectionString = `postgresql://postgres:${password}@127.0.0.1:${port}/postgres`;
    await migratePostgres(connectionString);
  }, 180_000);

  beforeEach(() => {
    vi.stubEnv('DB_DRIVER', 'postgres');
    vi.stubEnv('DATABASE_URL', connectionString);
  });

  afterAll(async () => {
    await closePostgresPool();
    await postgres?.stop();
  }, 60_000);

  it('rolls back revocation on a failed INSERT and accepts just one concurrent retry', async () => {
    const { tokens } = await registerUser('rotation@example.test', 'test-password', 'Rotation');
    const hash = createHash('sha256').update(tokens.refreshToken).digest('hex');
    const db = getDb();

    // Permit the old session's UPDATE but force the replacement INSERT to fail.
    await db.execute(sql`ALTER TABLE game.refresh_sessions ADD CONSTRAINT reject_replacement
      CHECK (revoked_at IS NOT NULL) NOT VALID`);
    try {
      await expect(refreshTokens(tokens.refreshToken)).rejects.toMatchObject({ cause: { code: '23514' } });
      expect((await postgresAuthRepo.findSessionByTokenHash(hash))?.revokedAt).toBeUndefined();
    } finally {
      await db.execute(sql`ALTER TABLE game.refresh_sessions DROP CONSTRAINT reject_replacement`);
    }

    const results = await Promise.allSettled(Array.from({ length: 4 }, () => refreshTokens(tokens.refreshToken)));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    for (const result of results) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ status: 401, code: 'TOKEN_EXPIRED' });
    }
    expect((await postgresAuthRepo.findSessionByTokenHash(hash))?.revokedAt).toBeTruthy();
  }, 30_000);

  it('joins the outer transaction and rolls back status changes if writing the sanction fails', async () => {
    const operatorId = crypto.randomUUID();
    const userId = await withTransaction(async () => {
      const nested = vi.spyOn(getDb(), 'transaction');
      const account = await registerUserTransaction('status@example.test', 'Status', 'test-hash');
      expect(nested).not.toHaveBeenCalled();
      return account.userId;
    });

    // Only the second write uses the operator ID (varchar(36)).
    const invalidId = 'x'.repeat(37);
    await expect(postgresAdminRepo.suspendUser(userId, invalidId, 'hold')).rejects.toMatchObject({ cause: { code: '22001' } });
    expect((await postgresAuthRepo.findUserById(userId))?.status).toBe('active');
    expect(await postgresAuthRepo.findActiveSanctions(userId)).toHaveLength(0);

    await postgresAdminRepo.suspendUser(userId, operatorId, 'hold');
    await expect(postgresAdminRepo.unsuspendUser(userId, invalidId, 'release')).rejects.toMatchObject({ cause: { code: '22001' } });
    expect((await postgresAuthRepo.findUserById(userId))?.status).toBe('suspended');
    expect(await postgresAuthRepo.findActiveSanctions(userId)).toHaveLength(1);

    await postgresAdminRepo.unsuspendUser(userId, operatorId, 'release');
    expect((await postgresAuthRepo.findUserById(userId))?.status).toBe('active');
    expect(await postgresAuthRepo.findActiveSanctions(userId)).toHaveLength(0);
  }, 30_000);
});
