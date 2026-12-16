import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'drizzle-orm';
import { getDb } from '../db/postgres.js';
import { AppError } from '../../shared/errors.js';

export interface AuthContext {
  readonly userId: string;
  readonly playerId?: string;
  readonly role: string;
}

export const authContext = new AsyncLocalStorage<AuthContext>();

export function assertActiveAccount<T extends { status: string }>(user: T | undefined, suspended: boolean): asserts user is T {
  if (!user) throw new AppError('게임 계정 연결이 필요합니다.', 403, 'ACCOUNT_NOT_LINKED');
  if (user.status !== 'active') throw new AppError('비활성화된 계정입니다.', 403, 'ACCOUNT_DISABLED');
  if (suspended) throw new AppError('제재된 계정입니다.', 403, 'ACCOUNT_SUSPENDED');
}

/** Only request identity belongs in async context. Never load credentials here. */
export async function loadPostgresAuth(userId: string): Promise<AuthContext> {
  const { rows } = await getDb().execute<{
    id: string; status: string; role: string; player_id: string | null; suspended: boolean;
  }>(sql`
    SELECT u.id, u.status, u.role, p.player_id,
      EXISTS (
        SELECT 1 FROM game.account_sanctions s
        WHERE s.user_id = u.id AND s.type = 'suspension' AND s.status = 'active'
          AND s.starts_at <= CURRENT_TIMESTAMP
          AND (s.expires_at IS NULL OR s.expires_at > CURRENT_TIMESTAMP)
      ) AS suspended
    FROM game.users u
    LEFT JOIN game.player_profiles p ON p.user_id = u.id
    WHERE u.id = ${userId}
    LIMIT 1`);
  const user = rows[0];
  assertActiveAccount(user, user?.suspended ?? false);
  return { userId: user.id, role: user.role, playerId: user.player_id ?? undefined };
}
