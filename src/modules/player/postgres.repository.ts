import { asc, eq, sql } from 'drizzle-orm';
import { getDb, withTransaction } from '../../core/db/postgres.js';
import { players, walletBalances } from '../../db/postgres-schema.js';
import { postgresTimestampToIso } from '../../db/postgres-timestamps.js';
import type { Player } from '../../types.js';
import type {
  PlayerRepository,
  PlayerRankingEntry,
  PlayerListOptions,
  PlayerRankingOptions,
} from '../../core/ports/player.port.js';

type PlayerRow = typeof players.$inferSelect;

function toPlayer(row: PlayerRow): Player {
  return {
    id: row.id,
    nickname: row.nickname,
    apiKey: row.apiKey,
    electricity: row.electricity,
    electricityPerSecond: row.electricityPerSecond,
    lastClaimedAt: postgresTimestampToIso(row.lastClaimedAt),
    createdAt: postgresTimestampToIso(row.createdAt),
    updatedAt: postgresTimestampToIso(row.updatedAt),
  };
}

function hasPaging(opts?: PlayerListOptions): opts is PlayerListOptions {
  return opts !== undefined && (opts.limit !== undefined || opts.offset !== undefined);
}

/**
 * Pending idle production computed in SQL — mirrors `calculateProduction` without research bonus:
 * FLOOR(LEAST(GREATEST(0, elapsed_seconds), maxIdleSeconds)) * electricity_per_second
 * (bigint arithmetic to avoid int4 overflow for very high EPS).
 */
export function rankingWealthSql(maxIdleSeconds: number) {
  const maxIdle = Math.max(0, Math.floor(maxIdleSeconds));
  return sql<string>`(${walletBalances.electricity}::bigint + FLOOR(LEAST(GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - ${walletBalances.lastClaimedAt}))), ${maxIdle}::int))::bigint * ${walletBalances.electricityPerSecond})`;
}

/**
 * PlayerRepository 의 PostgreSQL 구현체
 *
 * 동시성 전략:
 * - 잔액 변경: wallet 저장소의 adjustBalance (SELECT ... FOR UPDATE + 원장 INSERT, 동일 TX)
 * - 플레이어 생성: players + wallet_balances INSERT 를 하나의 트랜잭션으로 처리
 */
export const postgresPlayerRepo: PlayerRepository = {
  async createPlayer(player: Player): Promise<Player> {
    return withTransaction(async () => {
      const db = getDb();
      await db.insert(players).values({
        id: player.id,
        nickname: player.nickname,
        apiKey: player.apiKey,
        electricity: player.electricity,
        electricityPerSecond: player.electricityPerSecond,
        lastClaimedAt: new Date(player.lastClaimedAt),
        createdAt: new Date(player.createdAt),
        updatedAt: new Date(player.updatedAt),
      });

      // 지갑 초기화
      await db.insert(walletBalances).values({
        id: crypto.randomUUID(),
        playerId: player.id,
        userId: player.id, // 초기: player.id = user.id (향후 users 연동)
        electricity: player.electricity,
        electricityPerSecond: player.electricityPerSecond,
        balance: player.electricity,
        lastClaimedAt: new Date(player.lastClaimedAt),
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      return player;
    });
  },

  async getPlayer(id: string): Promise<Player | undefined> {
    const db = getDb();
    const rows = await db.select().from(players).where(eq(players.id, id)).limit(1);
    return rows.length === 0 ? undefined : toPlayer(rows[0]);
  },

  async getAllPlayers(): Promise<Player[]> {
    const db = getDb();
    const rows = await db.select().from(players);
    return rows.map(toPlayer);
  },

  async updatePlayer(id: string, updates: Partial<Player>): Promise<Player | undefined> {
    const db = getDb();
    const { id: _id, apiKey: _apiKey, createdAt: _createdAt, ...safe } = updates;

    const setData: Record<string, unknown> = { updatedAt: new Date() };
    if (safe.electricity !== undefined) setData.electricity = safe.electricity;
    if (safe.electricityPerSecond !== undefined) setData.electricityPerSecond = safe.electricityPerSecond;
    if (safe.lastClaimedAt !== undefined) setData.lastClaimedAt = new Date(safe.lastClaimedAt);
    if (safe.nickname !== undefined) setData.nickname = safe.nickname;

    await db.update(players).set(setData).where(eq(players.id, id));
    return postgresPlayerRepo.getPlayer(id);
  },

  async deletePlayer(id: string): Promise<boolean> {
    const db = getDb();
    const result = await db.delete(players).where(eq(players.id, id));
    return (result.rowCount ?? 0) > 0;
  },

  async findByNickname(nickname: string): Promise<Player | undefined> {
    const db = getDb();
    const rows = await db.select().from(players).where(eq(players.nickname, nickname)).limit(1);
    return rows.length === 0 ? undefined : toPlayer(rows[0]);
  },

  async listWithWallets(opts?: PlayerListOptions): Promise<Player[]> {
    const db = getDb();
    const base = db.select({
      id: players.id,
      nickname: players.nickname,
      apiKey: players.apiKey,
      createdAt: players.createdAt,
      updatedAt: players.updatedAt,
      electricity: walletBalances.electricity,
      electricityPerSecond: walletBalances.electricityPerSecond,
      lastClaimedAt: walletBalances.lastClaimedAt,
    })
      .from(players)
      .innerJoin(walletBalances, eq(walletBalances.playerId, players.id))
      .orderBy(asc(players.createdAt), asc(players.id))
      .$dynamic();
    const query = hasPaging(opts)
      ? base.limit(opts.limit ?? 50).offset(Math.max(0, opts.offset ?? 0))
      : base;
    const rows = await query;
    return rows.map((row) => ({
      id: row.id,
      nickname: row.nickname,
      apiKey: row.apiKey,
      electricity: row.electricity,
      electricityPerSecond: row.electricityPerSecond,
      lastClaimedAt: postgresTimestampToIso(row.lastClaimedAt),
      createdAt: postgresTimestampToIso(row.createdAt),
      updatedAt: postgresTimestampToIso(row.updatedAt),
    }));
  },

  async listRankings(opts: PlayerRankingOptions): Promise<PlayerRankingEntry[]> {
    const db = getDb();
    const totalWealth = rankingWealthSql(opts.maxIdleSeconds);
    const base = db.select({
      id: players.id,
      nickname: players.nickname,
      electricity: walletBalances.electricity,
      electricityPerSecond: walletBalances.electricityPerSecond,
      totalWealth: totalWealth.as('total_wealth'),
    })
      .from(players)
      .innerJoin(walletBalances, eq(walletBalances.playerId, players.id))
      .orderBy(sql`total_wealth DESC`, asc(players.id))
      .$dynamic();
    const query = hasPaging(opts)
      ? base.limit(opts.limit ?? 50).offset(Math.max(0, opts.offset ?? 0))
      : base;
    const rows = await query;
    return rows.map((row) => ({
      id: row.id,
      nickname: row.nickname,
      electricity: row.electricity,
      electricityPerSecond: row.electricityPerSecond,
      totalWealth: Number(row.totalWealth),
    }));
  },
};
