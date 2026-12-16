/**
 * Pure in-memory Player repository (no file I/O).
 *
 * `createMemoryPlayerRepository()` without a database creates isolated state for DI tests.
 * The default `memoryPlayerRepo` stores players in `sharedMemoryDatabase` and creates their
 * wallet through the shared memory wallet repository.
 */
import type { Player } from '../../types.js';
import type {
  PlayerRepository,
  PlayerRankingEntry,
  PlayerListOptions,
  PlayerRankingOptions,
} from '../../core/ports/player.port.js';
import type { BalanceResult } from '../../core/ports/economy.port.js';
import { AppError } from '../../shared/errors.js';
import {
  createMemoryDatabase, sharedMemoryDatabase, type MemoryDatabase,
} from '../../core/memory/database.js';
import { memoryWalletRepo, type MemoryWalletRepository } from '../economy/memory.repository.js';

export interface MemoryPlayerRepository extends PlayerRepository {
  findByNickname(nickname: string): Promise<Player | undefined>;
  listWithWallets(opts?: PlayerListOptions): Promise<Player[]>;
  listRankings(opts: PlayerRankingOptions): Promise<PlayerRankingEntry[]>;
  reset(): void;
}

export interface MemoryPlayerRepositoryOptions {
  walletRepo?: MemoryWalletRepository;
  /** Clock used by listRankings (defaults to `Date.now()`); mirrors SQL CURRENT_TIMESTAMP. */
  now?: () => number;
  /** Shared database to operate on; omitted creates an isolated player table. */
  database?: MemoryDatabase;
}

function page<T>(items: T[], opts?: PlayerListOptions): T[] {
  if (opts?.limit === undefined && opts?.offset === undefined) return items;
  const offset = Math.max(0, opts.offset ?? 0);
  return opts.limit === undefined ? items.slice(offset) : items.slice(offset, offset + opts.limit);
}

/**
 * Same formula as the Postgres `listRankings` SQL:
 * electricity + FLOOR(LEAST(GREATEST(0, elapsedSeconds), maxIdleSeconds)) * eps
 */
export function rankingWealth(balance: BalanceResult, nowMs: number, maxIdleSeconds: number): number {
  const elapsedSeconds = (nowMs - new Date(balance.lastClaimedAt).getTime()) / 1000;
  const idle = Math.floor(Math.min(Math.max(0, elapsedSeconds), maxIdleSeconds));
  return balance.balance + idle * balance.electricityPerSecond;
}

export function createMemoryPlayerRepository(options: MemoryPlayerRepositoryOptions = {}): MemoryPlayerRepository {
  const walletRepo = options.walletRepo ?? memoryWalletRepo;
  const now = options.now ?? (() => Date.now());
  const players = options.database
    ? options.database.players
    : createMemoryDatabase().players;

  /** Equivalent of `players INNER JOIN wallet_balances` ordered by createdAt, id. */
  async function joined(): Promise<Array<{ player: Player; balance: BalanceResult }>> {
    const ordered = Array.from(players.values())
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const balances = await walletRepo.getBalances(ordered.map((p) => p.id));
    const byId = new Map(balances.map((b) => [b.playerId, b]));
    return ordered.flatMap((player) => {
      const balance = byId.get(player.id);
      return balance ? [{ player, balance }] : [];
    });
  }

  return {
    async createPlayer(player) {
      if (players.has(player.id)) throw new AppError('이미 존재하는 플레이어입니다.', 409, 'PLAYER_CONFLICT');
      players.set(player.id, { ...player });
      try {
        await walletRepo.createWallet({
          id: crypto.randomUUID(),
          playerId: player.id,
          userId: player.id,
          electricity: player.electricity,
          electricityPerSecond: player.electricityPerSecond,
          balance: player.electricity,
          lastClaimedAt: player.lastClaimedAt,
          createdAt: player.createdAt,
          updatedAt: player.updatedAt,
        });
      } catch (err) {
        players.delete(player.id);
        throw err;
      }
      return { ...player };
    },

    async getPlayer(id) {
      const player = players.get(id);
      return player ? { ...player } : undefined;
    },

    async getAllPlayers() {
      return Array.from(players.values(), (p) => ({ ...p }));
    },

    async updatePlayer(id, updates) {
      const existing = players.get(id);
      if (!existing) return undefined;
      const { id: _id, apiKey: _apiKey, createdAt: _createdAt, ...safe } = updates;
      const updated = { ...existing, ...safe, updatedAt: new Date().toISOString() };
      players.set(id, updated);
      return { ...updated };
    },

    async deletePlayer(id) {
      return players.delete(id);
    },

    async findByNickname(nickname) {
      for (const player of players.values()) {
        if (player.nickname === nickname) return { ...player };
      }
      return undefined;
    },

    async listWithWallets(opts) {
      const rows = await joined();
      return page(rows, opts).map(({ player, balance }) => ({
        ...player,
        electricity: balance.balance,
        electricityPerSecond: balance.electricityPerSecond,
        lastClaimedAt: balance.lastClaimedAt,
      }));
    },

    async listRankings(opts) {
      const nowMs = now();
      const rows = (await joined())
        .map(({ player, balance }) => ({
          id: player.id,
          nickname: player.nickname,
          electricity: balance.balance,
          electricityPerSecond: balance.electricityPerSecond,
          totalWealth: rankingWealth(balance, nowMs, opts.maxIdleSeconds),
        }))
        .sort((a, b) => (b.totalWealth - a.totalWealth) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return page(rows, opts);
    },

    reset() {
      players.clear();
    },
  };
}

/** Default process-wide memory player store (reset via `resetAllMemoryStores()`). */
export const memoryPlayerRepo: MemoryPlayerRepository = createMemoryPlayerRepository({
  walletRepo: memoryWalletRepo,
  database: sharedMemoryDatabase,
});
