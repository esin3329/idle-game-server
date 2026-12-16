import type { Context, Next } from 'hono';
import jwt from 'jsonwebtoken';
import { authContext, loadPostgresAuth } from '../core/http/auth.js';
import type { AuthContext } from '../core/http/auth.js';
import { getAuthRepo } from '../provider.js';
import { AppError } from './errors.js';
import { assertPlayerOwnership } from './player-identity.js';
import { activeGameUser, usesSupabaseAuth, verifySupabaseUserId } from './supabase-auth.js';

function jwtSecret(name: string): string {
  return process.env[name] || 'dev-secret-change-in-production';
}

export interface JwtPayload {
  sub: string;
  type: 'access' | 'refresh';
  role?: string;
  jti?: string;
  iat: number;
  exp: number;
}

const REQUIRED_CLAIMS = ['sub', 'type', 'iat', 'exp'] as const;

function isValidPayload(payload: unknown): payload is JwtPayload {
  if (typeof payload !== 'object' || payload === null) return false;
  const p = payload as Record<string, unknown>;
  return REQUIRED_CLAIMS.every((c) => c in p)
    && typeof p.sub === 'string'
    && p.type === 'access';
}

function verifyLocalUserId(token: string): string {
  let payload: unknown;
  try {
    payload = jwt.verify(token, jwtSecret('JWT_ACCESS_SECRET'), { complete: false });
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      throw new AppError('토큰이 만료되었습니다.', 401, 'TOKEN_EXPIRED');
    }
    if (err instanceof jwt.JsonWebTokenError) {
      throw new AppError('유효하지 않은 토큰입니다.', 401, 'INVALID_TOKEN');
    }
    throw new AppError('인증에 실패했습니다.', 401, 'UNAUTHORIZED');
  }

  if (!isValidPayload(payload)) {
    throw new AppError('유효하지 않은 토큰 형식입니다.', 401, 'INVALID_TOKEN');
  }

  return payload.sub;
}

async function authenticate(authHeader: string | undefined): Promise<AuthContext> {
  if (!authHeader?.startsWith('Bearer ')) {
    throw new AppError('인증이 필요합니다.', 401, 'UNAUTHORIZED');
  }
  const token = authHeader.slice(7);
  const userId = usesSupabaseAuth() ? await verifySupabaseUserId(token) : verifyLocalUserId(token);
  if (process.env.DB_DRIVER === 'postgres') return loadPostgresAuth(userId);

  const user = await activeGameUser(userId);
  const profile = await (await getAuthRepo()).findProfileByUserId(userId);
  return { userId, role: user.role, playerId: profile?.playerId };
}

function runAuthenticated(c: Pick<Context<{ Variables: AuthContext }>, 'set'>, auth: AuthContext, next: Next): Promise<void> {
  c.set('userId', auth.userId);
  c.set('role', auth.role);
  if (auth.playerId !== undefined) c.set('playerId', auth.playerId);
  return authContext.run(auth, next);
}

/** JWT Bearer 인증 미들웨어 (일반 사용자) */
export async function jwtAuth(c: Context<{ Variables: { userId: string } }>, next: Next) {
  const auth = await authenticate(c.req.header('Authorization'));
  // Keep the former Postgres ownership guard ahead of replay and the player-scoped rate limit.
  if (process.env.DB_DRIVER === 'postgres' && c.req.method === 'POST' && c.req.path.startsWith('/api/players/')) {
    const requested = c.req.param('id');
    if (requested) assertPlayerOwnership(auth.playerId, requested);
  }
  await runAuthenticated(c, auth, next);
}

/** 운영자 권한은 토큰의 role 대신 현재 계정의 role로 확인한다. */
export async function operatorAuth(c: Context<{ Variables: { userId: string; role: string } }>, next: Next) {
  const auth = await authenticate(c.req.header('Authorization'));
  if (!['operator', 'admin', 'administrator'].includes(auth.role)) {
    throw new AppError('운영자 권한이 필요합니다.', 403, 'FORBIDDEN');
  }
  await runAuthenticated(c, auth, next);
}

/**
 * 권한 검증 미들웨어 (operatorAuth 이후 사용)
 * operator_role_permissions 조회 → 특정 permission 보유 확인
 */
export function requirePermission(permission: string) {
  return async (c: Context<{ Variables: { userId: string; role: string } }>, next: Next) => {
    const role = c.get('role');

    // admin/administrator는 모든 권한 통과
    if (role === 'admin' || role === 'administrator') {
      return next();
    }

    const { getAdminRepo } = await import('../provider.js');
    const repo = await getAdminRepo();
    if (!(await repo.checkPermission(role, permission))) {
      throw new AppError('권한이 없습니다.', 403, 'FORBIDDEN');
    }

    await next();
  };
}
