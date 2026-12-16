import type { StageData } from '../../data/stages.js';
import type { MechaStatSnapshot } from '../../shared/mecha-stats.js';
import type { Sanction } from '../../types.js';

// The JSON store reloads timestamps as strings. Postgres returns Date objects.
type Timestamp = Date | string;

export interface BattleStage extends Omit<StageData, 'enemySet' | 'bossTimings' | 'bossCodes'> {
  enemySet: string[] | string;
  bossTimings: number[] | string;
  bossCodes?: string[];
  enabled?: boolean | number;
  unlocked?: number;
  createdAt?: Timestamp;
}

export interface StageRewardRecord {
  id: string;
  stageId: string;
  clearType: string;
  scrapMin: number;
  scrapMax: number;
  blueprintDropRate: number;
  createdAt: Timestamp;
}

export interface BattleSessionRecord {
  id: string;
  playerId: string;
  userId: string;
  stageId: string;
  status: string;
  coreEnergy: number;
  currentCoreEnergy: number;
  battleLevel: number;
  currentLevel: number;
  killsReported: number;
  totalKills: number;
  scrapAccumulated: number;
  scrapEarnedInSession: number;
  upgradesApplied: string;
  offeredChoices: string;
  bossDefeated: string;
  highestBossSequence: number;
  statSnapshot: string;
  loadoutSnapshot: string;
  researchSnapshot: string;
  baseStatsSnapshot: string;
  sessionSeed: string;
  randomSeed: string;
  contentVersion: string;
  startTime: Timestamp;
  startedAt: Timestamp;
  lastEventAt: Timestamp | null;
  expiresAt: Timestamp | null;
  endTime?: Timestamp | null;
  completedAt?: Timestamp | null;
  currentElapsedMs: number;
  verifiedAt?: Timestamp | null;
  resultCode: string | null;
  rewardScrap: number;
  rewardBlueprint?: string | null;
  rewardPart?: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export type BattleSessionUpdate = Partial<Omit<BattleSessionRecord,
  'id' | 'playerId' | 'userId' | 'stageId' | 'createdAt'
>>;

export interface BattleEventRecord {
  id: string;
  battleSessionId: string;
  sequence: number;
  eventType: 'progress' | 'boss_kill';
  elapsedMs: number;
  payload: string;
  createdAt: Timestamp;
}

export interface BattleUpgradeOption {
  slot: number;
  upgradeId: string;
}

export interface BattleUpgradeOffer {
  id: string;
  battleSessionId: string;
  level: number;
  sequence: number;
  optionSlot: number;
  upgradeId: string;
  selected: number;
  selectedAt: Timestamp | null;
  createdAt: Timestamp;
}

export interface BattleResultRecord {
  id: string;
  battleSessionId: string;
  userId: string;
  result: string;
  isFirstClear: number;
  verifiedElapsedMs: number;
  verifiedKills: number;
  verifiedBossSequence: number;
  scrapReward: number;
  rewardSummary: string;
  finalizedAt: Timestamp | null;
  createdAt: Timestamp;
}

export interface BattleWalletBalance {
  playerId: string;
  electricity: number;
  electricityPerSecond: number;
  scrap: number;
  lastClaimedAt: Timestamp;
}

export interface BattleLedgerEntry {
  id: string;
  playerId: string;
  userId: string;
  currency: 'electricity' | 'scrap';
  amount: number;
  balanceAfter: number;
  source: string;
  reason: string;
  referenceType: string;
  referenceId: string;
  idempotencyKey: string;
  createdAt: Timestamp;
}

interface PlayerStageRow {
  id: string;
  playerId: string;
  stageId: string;
  firstClearedAt: Timestamp | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface PlayerStageRecord extends PlayerStageRow {
  bestClearTimeSec: number | null;
  bestKillCount: number;
  totalClears: number;
  lastClearedAt: Timestamp | null;
}

export interface PlayerStageProgressRecord extends PlayerStageRow {
  userId: string;
  unlockedAt: Timestamp | null;
  bestClearTimeMs?: number | null;
  highestBossSequence?: number;
  clearCount: number;
}

export interface BattleSecurityEvent {
  id: string;
  eventType: 'battle_rejected';
  userId: string;
  playerId: string;
  sessionId: string;
  code: string;
  severity: 'warn';
  source: 'battle';
  detail: string;
  occurredAt: Timestamp;
  createdAt: Timestamp;
}

export interface BattleRepository {
  getStage(stageId: string): Promise<BattleStage | null>;
  getStages(): Promise<BattleStage[]>;
  getStageRewards(stageId: string): Promise<StageRewardRecord[]>;
  getMechStats(playerId: string): Promise<MechaStatSnapshot | null>;
  createMechStats(playerId: string, stats: MechaStatSnapshot): Promise<void>;
  getActiveSanctions(userId: string): Promise<Pick<Sanction, 'type'>[]>;
  getActiveSessions(playerId: string): Promise<BattleSessionRecord[]>;
  abandonSession(sessionId: string): Promise<void>;
  createSession(session: BattleSessionRecord): Promise<void>;
  getSession(sessionId: string): Promise<BattleSessionRecord | null>;
  updateSession(sessionId: string, data: BattleSessionUpdate): Promise<void>;
  saveBattleEvent(event: BattleEventRecord): Promise<void>;
  getLastBattleEventSequence(sessionId: string): Promise<number>;
  getUpgradeOffers(sessionId: string): Promise<BattleUpgradeOffer[]>;
  saveUpgradeChoices(sessionId: string, level: number, choices: BattleUpgradeOption[], sessionUpdates: BattleSessionUpdate): Promise<boolean>;
  selectUpgradeOffer(sessionId: string, level: number, upgradeId: string, sessionUpdates: BattleSessionUpdate): Promise<boolean>;
  createBattleResult(result: BattleResultRecord): Promise<void>;
  getBattleResult(sessionId: string): Promise<BattleResultRecord | null>;
  getWalletBalance(playerId: string): Promise<BattleWalletBalance | null>;
  updateWalletElectricity(playerId: string, amount: number): Promise<void>;
  updateWalletScrap(playerId: string, amount: number): Promise<void>;
  insertCurrencyLedger(entry: BattleLedgerEntry): Promise<void>;
  getPlayerRecord(playerId: string, stageId: string): Promise<PlayerStageRecord | null>;
  listPlayerRecords?(playerIds: string[]): Promise<PlayerStageRecord[]>;
  upsertPlayerRecord(record: PlayerStageRecord): Promise<void>;
  getPlayerStageProgress(playerId: string, stageId: string): Promise<PlayerStageProgressRecord | null>;
  listPlayerStageProgress?(playerIds: string[]): Promise<PlayerStageProgressRecord[]>;
  upsertPlayerStageProgress(progress: PlayerStageProgressRecord): Promise<void>;
  createSecurityEvent(event: BattleSecurityEvent): Promise<void>;
  /** Roll back the reward writes together without aborting the surrounding request. */
  runInTransaction<T>(fn: () => Promise<T>): Promise<T>;
}
