/**
 * Shared in-memory database tables for the non-Postgres backend.
 *
 * Every module's memory repository reads and writes these same tables, mirroring how
 * the PostgreSQL adapters share one database. The default process-wide instance is
 * `sharedMemoryDatabase`; tests may create isolated instances via `createMemoryDatabase()`.
 */
import type {
  Player, User, RefreshSession, Sanction, PlayerProfile, WalletBalance, CurrencyLedger,
  PlayerPart, EquipSlot, PartCrafting, MechaConfig, PlayerResearch, PlayerBlueprint,
} from '../../types.js';
import type {
  BattleEventRecord, BattleResultRecord, BattleSessionRecord, BattleUpgradeOffer,
  PlayerStageProgressRecord, PlayerStageRecord,
} from '../ports/battle.port.js';
import type { MechaStatSnapshot } from '../../shared/mecha-stats.js';
import { registerMemoryReset } from '../testing/memory-registry.js';

export interface MemorySanctionRecord extends Sanction {
  operatorId?: string;
  reasonCode?: string;
  revokedAt?: string;
  revokedByOperatorId?: string;
  revokeReason?: string;
}

export interface MemoryItemLedgerEntry {
  id: string;
  playerId: string;
  userId: string;
  itemType: 'part' | 'blueprint';
  itemId: string;
  quantity: number;
  source: string;
  referenceType: string;
  referenceId: string;
  idempotencyKey: string;
  createdAt: string;
}

export interface MemoryCraftRecord extends PartCrafting {
  idempotencyKey: string;
  blueprintCode?: string;
}

export type StoredBattleOffer = BattleUpgradeOffer & { eventType: 'upgrade_offer' };
export type StoredBattleEvent = BattleEventRecord | StoredBattleOffer;

export interface MemorySecurityEventRecord {
  id: string;
  eventType: string;
  userId?: string;
  playerId?: string;
  sessionId?: string;
  code?: string;
  severity?: string;
  source?: string;
  referenceType?: string;
  referenceId?: string;
  detail?: string;
  safeDetails?: unknown;
  occurredAt: string | Date;
  reviewedAt?: string | Date | null;
  reviewedByOperatorId?: string | null;
  resolution?: string | null;
  resolutionNote?: string;
  createdAt?: string | Date;
  [key: string]: unknown;
}

export type MemoryGrantRecord = Record<string, any>;
export type MemoryAuditLogRecord = Record<string, any>;

export interface MemoryBattleState {
  sessions: Map<string, BattleSessionRecord>;
  events: StoredBattleEvent[];
  results: Map<string, BattleResultRecord>;
  records: Map<string, PlayerStageRecord>;
  progress: Map<string, PlayerStageProgressRecord>;
  stats: Map<string, MechaStatSnapshot>;
}

export interface MemoryDatabase {
  players: Map<string, Player>;
  users: Map<string, User>;
  sessions: Map<string, RefreshSession>;
  sanctions: Map<string, MemorySanctionRecord>;
  profiles: Map<string, PlayerProfile>;
  wallets: Map<string, WalletBalance>;
  currencyLedger: CurrencyLedger[];
  parts: Map<string, PlayerPart>;
  equips: Map<string, EquipSlot>;
  configs: Map<string, MechaConfig>;
  research: Map<string, PlayerResearch>;
  blueprints: Map<string, PlayerBlueprint>;
  crafts: Map<string, MemoryCraftRecord>;
  itemLedger: MemoryItemLedgerEntry[];
  securityEvents: MemorySecurityEventRecord[];
  grants: MemoryGrantRecord[];
  auditLogs: MemoryAuditLogRecord[];
  battle: MemoryBattleState;
}

export function createMemoryDatabase(): MemoryDatabase {
  return {
    players: new Map(),
    users: new Map(),
    sessions: new Map(),
    sanctions: new Map(),
    profiles: new Map(),
    wallets: new Map(),
    currencyLedger: [],
    parts: new Map(),
    equips: new Map(),
    configs: new Map(),
    research: new Map(),
    blueprints: new Map(),
    crafts: new Map(),
    itemLedger: [],
    securityEvents: [],
    grants: [],
    auditLogs: [],
    battle: {
      sessions: new Map(),
      events: [],
      results: new Map(),
      records: new Map(),
      progress: new Map(),
      stats: new Map(),
    },
  };
}

export function resetMemoryDatabase(db: MemoryDatabase = sharedMemoryDatabase): void {
  db.players.clear();
  db.users.clear();
  db.sessions.clear();
  db.sanctions.clear();
  db.profiles.clear();
  db.wallets.clear();
  db.currencyLedger.length = 0;
  db.parts.clear();
  db.equips.clear();
  db.configs.clear();
  db.research.clear();
  db.blueprints.clear();
  db.crafts.clear();
  db.itemLedger.length = 0;
  db.securityEvents.length = 0;
  db.grants.length = 0;
  db.auditLogs.length = 0;
  db.battle.sessions.clear();
  db.battle.events.length = 0;
  db.battle.results.clear();
  db.battle.records.clear();
  db.battle.progress.clear();
  db.battle.stats.clear();
}

/** Process-wide in-memory database used by the provider and module default repositories. */
export const sharedMemoryDatabase: MemoryDatabase = createMemoryDatabase();

registerMemoryReset('memory-database', () => resetMemoryDatabase(sharedMemoryDatabase));

/** Finds a wallet by canonical player id, falling back to the auth user id. */
export function findWalletRecord(db: MemoryDatabase, playerId: string): WalletBalance | undefined {
  for (const wallet of db.wallets.values()) {
    if (wallet.playerId === playerId || wallet.userId === playerId) return wallet;
  }
  return undefined;
}

/** Looks up `player_profiles.user_id` for a player id. */
export function findProfileUserId(db: MemoryDatabase, playerId: string): string | null {
  for (const profile of db.profiles.values()) {
    if (profile.playerId === playerId) return profile.userId;
  }
  return null;
}

/** Test/setup helper that links a player id to an auth user id. */
export function setMemoryProfilePlayerId(db: MemoryDatabase, playerId: string, userId: string): void {
  for (const profile of db.profiles.values()) {
    if (profile.playerId === playerId) {
      profile.userId = userId;
      profile.updatedAt = new Date().toISOString();
      return;
    }
  }
  const now = new Date().toISOString();
  const profile: PlayerProfile = {
    id: crypto.randomUUID(),
    playerId,
    userId,
    nickname: playerId,
    highestStage: 1,
    createdAt: now,
    updatedAt: now,
  };
  db.profiles.set(profile.id, profile);
}

/** Active sanctions for a user at the given instant (shared by auth, admin, and battle). */
export function findActiveSanctions(
  db: MemoryDatabase,
  userId: string,
  now: Date = new Date(),
): MemorySanctionRecord[] {
  const nowIso = now.toISOString();
  return [...db.sanctions.values()]
    .filter((sanction) => sanction.userId === userId
      && sanction.status === 'active'
      && sanction.startsAt <= nowIso
      && (!sanction.expiresAt || sanction.expiresAt > nowIso))
    .map((sanction) => ({ ...sanction }));
}
