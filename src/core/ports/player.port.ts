import type { Player } from '../../types.js';

/** Ranking row computed from wallet balance + pending idle production (no research bonus). */
export interface PlayerRankingEntry {
  id: string;
  nickname: string;
  electricity: number;
  electricityPerSecond: number;
  totalWealth: number;
}

export interface PlayerListOptions {
  limit?: number;
  offset?: number;
}

export interface PlayerRankingOptions extends PlayerListOptions {
  /** Upper bound (seconds) for idle production — mirrors `calculateProduction` without research bonus. */
  maxIdleSeconds: number;
}

export interface PlayerRepository {
  createPlayer(player: Player): Promise<Player>;
  getPlayer(id: string): Promise<Player | undefined>;
  getAllPlayers(): Promise<Player[]>;
  updatePlayer(id: string, updates: Partial<Player>): Promise<Player | undefined>;
  deletePlayer(id: string): Promise<boolean>;

  // ─── Optional query-optimized methods (fall back to full scans when absent) ───

  /** Lookup by exact nickname (`WHERE nickname = $1 LIMIT 1` in Postgres). */
  findByNickname?(nickname: string): Promise<Player | undefined>;
  /** Players joined with their wallet (electricity / EPS / lastClaimedAt come from the wallet). */
  listWithWallets?(opts?: PlayerListOptions): Promise<Player[]>;
  /** Rankings ordered by totalWealth DESC, id ASC. */
  listRankings?(opts: PlayerRankingOptions): Promise<PlayerRankingEntry[]>;
}

export interface PlayerProfile {
  id: string;
  playerId: string;
  userId: string;
  nickname: string;
  highestStage: number;
  createdAt: string;
  updatedAt: string;
}
