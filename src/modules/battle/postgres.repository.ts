/**
 * PostgreSQL 기반 전투 세션 저장소
 */
import { eq, and, gt, isNull, lte, or, inArray, desc } from 'drizzle-orm';
import { getDb, runInSavepoint, withIndependentPostgresConnection, withTransaction } from '../../core/db/postgres.js';
import type { BattleRepository } from '../../core/ports/battle.port.js';
import {
  stages, stageRewards, battleSessions, playerRecords, mechaStats, walletBalances,
  currencyLedger, battleUpgradeOffers, battleEvents, battleResults, playerStageProgress,
  accountSanctions, securityEvents,
} from '../../db/postgres-schema.js';
import { toPostgresDate } from '../../db/postgres-timestamps.js';

const timestampFields = [
  'startTime', 'startedAt', 'lastEventAt', 'expiresAt', 'endTime', 'completedAt',
  'verifiedAt', 'createdAt', 'updatedAt', 'selectedAt', 'finalizedAt', 'unlockedAt',
  'firstClearedAt', 'lastClearedAt', 'occurredAt', 'reviewedAt', 'revokedAt',
  'startsAt', 'lastClaimedAt',
] as const;

type WithDates<T> = {
  [K in keyof T]: K extends typeof timestampFields[number] ? Exclude<T[K], string> : T[K]
};

function normalizeTimestampFields<T extends object>(row: T): WithDates<T> {
  const values: Partial<Record<typeof timestampFields[number], unknown>> = row;
  let normalized: Partial<Record<typeof timestampFields[number], Date>> | undefined;
  for (const field of timestampFields) {
    const value = values[field];
    if (value instanceof Date || typeof value === 'string') {
      normalized ??= {};
      normalized[field] = toPostgresDate(value);
    }
  }
  return (normalized ? { ...row, ...normalized } : row) as WithDates<T>;
}

export const postgresBattleRepo = {
  async getStage(stageId) {
    const db = getDb();
    const rows = await db.select().from(stages).where(eq(stages.id, stageId)).limit(1);
    return rows[0] ? normalizeTimestampFields(rows[0]) : null;
  },
  async getStages() {
    const db = getDb();
    return (await db.select().from(stages)).map(normalizeTimestampFields);
  },
  async getStageRewards(stageId) {
    const db = getDb();
    return (await db.select().from(stageRewards).where(eq(stageRewards.stageId, stageId))).map(normalizeTimestampFields);
  },

  async getMechStats(playerId) {
    const db = getDb();
    const rows = await db.select().from(mechaStats).where(eq(mechaStats.playerId, playerId)).limit(1);
    return rows[0] ? normalizeTimestampFields(rows[0]) : null;
  },
  async createMechStats(playerId, stats) {
    const db = getDb();
    await db.insert(mechaStats).values(normalizeTimestampFields({
      id: crypto.randomUUID(), playerId, ...stats, createdAt: new Date(), updatedAt: new Date(),
    }));
  },

  async getActiveSanctions(userId) {
    const db = getDb();
    const rows = await db.select().from(accountSanctions).where(and(
      eq(accountSanctions.userId, userId),
      inArray(accountSanctions.type, ['suspension', 'battle_restriction', 'reward_restriction']),
      eq(accountSanctions.status, 'active'),
      lte(accountSanctions.startsAt, new Date()),
      or(isNull(accountSanctions.expiresAt), gt(accountSanctions.expiresAt, new Date())),
    ));
    return rows.map(normalizeTimestampFields);
  },
  async getActiveSessions(playerId) {
    const db = getDb();
    const rows = await db.select().from(battleSessions)
      .where(and(eq(battleSessions.playerId, playerId), eq(battleSessions.status, 'active')));
    return rows.map(normalizeTimestampFields);
  },
  async abandonSession(sessionId) {
    const db = getDb();
    const now = new Date();
    await db.update(battleSessions).set({ status: 'abandoned', endTime: now, completedAt: now }).where(eq(battleSessions.id, sessionId));
  },

  async createSession(session) {
    const db = getDb();
    await db.insert(battleSessions).values(normalizeTimestampFields(session));
  },
  async getSession(sessionId) {
    const db = getDb();
    const rows = await db.select().from(battleSessions).where(eq(battleSessions.id, sessionId)).limit(1);
    return rows[0] ? normalizeTimestampFields(rows[0]) : null;
  },
  async updateSession(sessionId, data) {
    const db = getDb();
    await db.update(battleSessions).set(normalizeTimestampFields(data)).where(eq(battleSessions.id, sessionId));
  },

  async saveBattleEvent(event) {
    const db = getDb();
    await db.insert(battleEvents).values(normalizeTimestampFields(event));
  },
  async getLastBattleEventSequence(sessionId) {
    const db = getDb();
    const rows = await db.select({ sequence: battleEvents.sequence }).from(battleEvents)
      .where(eq(battleEvents.battleSessionId, sessionId))
      .orderBy(desc(battleEvents.sequence))
      .limit(1);
    return rows[0]?.sequence || 0;
  },
  async getUpgradeOffers(sessionId) {
    const db = getDb();
    return (await db.select().from(battleUpgradeOffers).where(eq(battleUpgradeOffers.battleSessionId, sessionId)))
      .map(normalizeTimestampFields);
  },
  async saveUpgradeChoices(sessionId, level, choices, sessionUpdates) {
    return withTransaction(async () => {
      const tx = getDb();
      const sessions = await tx.select({ status: battleSessions.status }).from(battleSessions)
        .where(eq(battleSessions.id, sessionId)).limit(1).for('update');
      if (sessions.length === 0 || sessions[0].status !== 'active') return false;
      const existing = await tx.select({ id: battleUpgradeOffers.id }).from(battleUpgradeOffers)
        .where(and(eq(battleUpgradeOffers.battleSessionId, sessionId), eq(battleUpgradeOffers.level, level)))
        .limit(1);
      if (existing.length > 0) return false;

      await tx.update(battleSessions).set(normalizeTimestampFields(sessionUpdates))
        .where(eq(battleSessions.id, sessionId));
      const now = new Date();
      if (choices.length) {
        await tx.insert(battleUpgradeOffers).values(choices.map(({ slot, upgradeId }) => ({
          id: crypto.randomUUID(), battleSessionId: sessionId, level, sequence: level,
          optionSlot: slot, upgradeId, selected: 0, createdAt: now,
        })));
      }
      return true;
    });
  },
  async selectUpgradeOffer(sessionId, level, upgradeId, sessionUpdates) {
    return withTransaction(async () => {
      const tx = getDb();
      const sessions = await tx.select({ status: battleSessions.status }).from(battleSessions)
        .where(eq(battleSessions.id, sessionId)).limit(1).for('update');
      if (sessions.length === 0 || sessions[0].status !== 'active') return false;
      const offers = await tx.select().from(battleUpgradeOffers)
        .where(and(eq(battleUpgradeOffers.battleSessionId, sessionId), eq(battleUpgradeOffers.level, level)))
        .for('update');
      if (offers.length === 0 || offers.some((offer) => offer.selected === 1)
        || !offers.some((offer) => offer.upgradeId === upgradeId)) return false;

      const now = new Date();
      await tx.update(battleUpgradeOffers)
        .set({ selected: 1, selectedAt: now })
        .where(and(
          eq(battleUpgradeOffers.battleSessionId, sessionId),
          eq(battleUpgradeOffers.level, level),
          eq(battleUpgradeOffers.upgradeId, upgradeId),
          eq(battleUpgradeOffers.selected, 0),
        ));
      await tx.update(battleSessions).set(normalizeTimestampFields(sessionUpdates))
        .where(eq(battleSessions.id, sessionId));
      return true;
    });
  },

  async createBattleResult(result) {
    const db = getDb();
    await db.insert(battleResults).values(normalizeTimestampFields(result));
  },
  async getBattleResult(sessionId) {
    const db = getDb();
    const rows = await db.select().from(battleResults).where(eq(battleResults.battleSessionId, sessionId)).limit(1);
    return rows[0] ? normalizeTimestampFields(rows[0]) : null;
  },

  async getWalletBalance(playerId) {
    const db = getDb();
    const rows = await db.select().from(walletBalances)
      .where(or(eq(walletBalances.playerId, playerId), eq(walletBalances.userId, playerId)))
      .limit(1);
    return rows[0] ? normalizeTimestampFields(rows[0]) : null;
  },
  async updateWalletElectricity(playerId, amount) {
    const db = getDb();
    await db.update(walletBalances).set({ electricity: amount, updatedAt: new Date() })
      .where(or(eq(walletBalances.playerId, playerId), eq(walletBalances.userId, playerId)));
  },
  async updateWalletScrap(playerId, amount) {
    const db = getDb();
    await db.update(walletBalances).set({ scrap: amount, updatedAt: new Date() })
      .where(or(eq(walletBalances.playerId, playerId), eq(walletBalances.userId, playerId)));
  },
  async insertCurrencyLedger(entry) {
    const db = getDb();
    await db.insert(currencyLedger).values(normalizeTimestampFields(entry));
  },

  async getPlayerRecord(playerId, stageId) {
    const db = getDb();
    const rows = await db.select().from(playerRecords)
      .where(and(eq(playerRecords.playerId, playerId), eq(playerRecords.stageId, stageId))).limit(1);
    return rows[0] ? normalizeTimestampFields(rows[0]) : null;
  },
  async listPlayerRecords(playerIds) {
    if (!playerIds.length) return [];
    const rows = await getDb().select().from(playerRecords).where(inArray(playerRecords.playerId, playerIds));
    return rows.map(normalizeTimestampFields);
  },
  async upsertPlayerRecord(record) {
    const db = getDb();
    const normalized = normalizeTimestampFields(record);
    const existing = await db.select().from(playerRecords)
      .where(and(eq(playerRecords.playerId, record.playerId), eq(playerRecords.stageId, record.stageId))).limit(1);
    if (existing.length > 0) {
      await db.update(playerRecords).set({
        totalClears: (existing[0].totalClears || 0) + 1,
        lastClearedAt: normalized.lastClearedAt,
        updatedAt: new Date(),
      }).where(eq(playerRecords.id, existing[0].id));
    } else {
      await db.insert(playerRecords).values(normalized);
    }
  },

  async getPlayerStageProgress(playerId, stageId) {
    const db = getDb();
    const rows = await db.select().from(playerStageProgress)
      .where(and(eq(playerStageProgress.playerId, playerId), eq(playerStageProgress.stageId, stageId))).limit(1);
    return rows[0] ? normalizeTimestampFields(rows[0]) : null;
  },
  async listPlayerStageProgress(playerIds) {
    if (!playerIds.length) return [];
    const rows = await getDb().select().from(playerStageProgress).where(inArray(playerStageProgress.playerId, playerIds));
    return rows.map(normalizeTimestampFields);
  },
  async upsertPlayerStageProgress(progress) {
    const db = getDb();
    const normalized = normalizeTimestampFields(progress);
    const existing = await db.select().from(playerStageProgress)
      .where(and(eq(playerStageProgress.playerId, progress.playerId), eq(playerStageProgress.stageId, progress.stageId))).limit(1);
    if (existing.length > 0) {
      const { id: _id, createdAt: _createdAt, ...updateFields } = normalized;
      await db.update(playerStageProgress).set(updateFields).where(eq(playerStageProgress.id, existing[0].id));
    } else {
      await db.insert(playerStageProgress).values(normalized);
    }
  },

  async createSecurityEvent(event) {
    // A 400 rolls back the request transaction. Use the supplied autocommit
    // connection explicitly, since getDb() still points at the request.
    await withIndependentPostgresConnection(async (db) => {
      await db.insert(securityEvents).values(normalizeTimestampFields(event));
    });
  },

  runInTransaction: runInSavepoint,
} satisfies BattleRepository;
