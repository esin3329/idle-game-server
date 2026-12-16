/**
 * Pure in-memory Auth repository backed by the shared memory database.
 *
 * User, profile, session, sanction, and wallet rows are shared with admin, player,
 * economy, battle, and mecha/crafting repositories just like the PostgreSQL tables.
 */
import type { User, RefreshSession, Sanction, PlayerProfile, WalletBalance } from '../../types.js';
import type { AuthRepository } from '../../core/ports/auth.port.js';
import type { WalletBalance as WalletBalanceInput } from '../../core/ports/economy.port.js';
import { registerMemoryReset } from '../../core/testing/memory-registry.js';
import { AppError } from '../../shared/errors.js';
import {
  findActiveSanctions, sharedMemoryDatabase, type MemoryDatabase,
} from '../../core/memory/database.js';
import { memoryCreateWallet, createWalletRecord } from '../../core/memory/wallet.js';

function clone<T>(value: T): T {
  return { ...value };
}

function createAuthRepository(db: MemoryDatabase): AuthRepository {
  return {
    async createUser(user: User): Promise<User> {
      db.users.set(user.id, clone(user));
      return clone(user);
    },

    async createProfile(profile: PlayerProfile): Promise<PlayerProfile> {
      const stored: PlayerProfile = { ...profile, highestStage: profile.highestStage ?? 1 };
      db.profiles.set(stored.id, stored);
      return clone(stored);
    },

    async createWallet(wallet: WalletBalanceInput): Promise<WalletBalance> {
      const stored = memoryCreateWallet(db, createWalletRecord(wallet));
      return clone(stored);
    },

    async findUserByEmail(email: string): Promise<User | undefined> {
      for (const user of db.users.values()) {
        if (user.email === email) return clone(user);
      }
      return undefined;
    },

    async findUserByNickname(nickname: string): Promise<User | undefined> {
      for (const user of db.users.values()) {
        if (user.nickname === nickname) return clone(user);
      }
      return undefined;
    },

    async findUserById(id: string): Promise<User | undefined> {
      const user = db.users.get(id);
      return user ? clone(user) : undefined;
    },

    async findProfileByUserId(userId: string): Promise<PlayerProfile | undefined> {
      for (const profile of db.profiles.values()) {
        if (profile.userId === userId) return clone(profile);
      }
      return undefined;
    },

    async findActiveSanctions(userId: string): Promise<Sanction[]> {
      return findActiveSanctions(db, userId);
    },

    async createSession(session: RefreshSession): Promise<RefreshSession> {
      db.sessions.set(session.id, clone(session));
      return clone(session);
    },

    async findSessionByTokenHash(tokenHash: string): Promise<RefreshSession | undefined> {
      for (const session of db.sessions.values()) {
        if (session.tokenHash === tokenHash) return clone(session);
      }
      return undefined;
    },

    async revokeSession(tokenHash: string): Promise<void> {
      for (const session of db.sessions.values()) {
        if (session.tokenHash === tokenHash) {
          session.revokedAt = new Date().toISOString();
          db.sessions.set(session.id, session);
        }
      }
    },
  };
}

export const memoryAuthRepo: AuthRepository = createAuthRepository(sharedMemoryDatabase);

// The memory store has no row locks. Only one caller may rotate a given session.
const rotating = new Set<string>();

export async function withMemoryRefresh<T>(tokenHash: string, rotate: () => Promise<T>): Promise<T> {
  if (rotating.has(tokenHash)) {
    throw new AppError('만료되었거나 취소된 토큰입니다.', 401, 'TOKEN_EXPIRED');
  }
  rotating.add(tokenHash);
  try {
    return await rotate();
  } finally {
    rotating.delete(tokenHash);
  }
}

export function resetMemoryAuthStores(): void {
  sharedMemoryDatabase.users.clear();
  sharedMemoryDatabase.sessions.clear();
  sharedMemoryDatabase.sanctions.clear();
  sharedMemoryDatabase.profiles.clear();
}

registerMemoryReset('auth', () => {
  rotating.clear();
  resetMemoryAuthStores();
});
