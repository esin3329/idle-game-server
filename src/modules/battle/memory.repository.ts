import type {
  BattleRepository, BattleWalletBalance,
} from '../../core/ports/battle.port.js';
import { registerMemoryReset } from '../../core/testing/memory-registry.js';
import { STAGES } from '../../data/stages.js';
import {
  createMemoryDatabase, findActiveSanctions, sharedMemoryDatabase,
  type MemoryDatabase, type StoredBattleOffer,
} from '../../core/memory/database.js';
import { ensureMemoryWallet, findWalletRecord } from '../../core/memory/wallet.js';

function forPlayers<T extends { playerId: string }>(rows: Map<string, T>, playerIds: string[]): T[] {
  const ids = new Set(playerIds);
  return structuredClone([...rows.values()].filter(row => ids.has(row.playerId)));
}

/** In-memory battle repository backed by a shared memory database (default: process-wide). */
export function createMemoryBattleRepository(database: MemoryDatabase = createMemoryDatabase()) {
  let transactionQueue = Promise.resolve();

  function offers(sessionId: string) {
    return database.battle.events.filter((event): event is StoredBattleOffer =>
      event.eventType === 'upgrade_offer' && event.battleSessionId === sessionId);
  }

  const repo: Required<BattleRepository> = {
    async getStage(stageId) { return structuredClone(STAGES.find(stage => stage.id === stageId) ?? null); },
    async getStages() { return structuredClone(STAGES); },
    async getStageRewards() { return []; },
    async getMechStats(playerId) { return structuredClone(database.battle.stats.get(playerId) ?? null); },
    async createMechStats(playerId, stats) { database.battle.stats.set(playerId, structuredClone(stats)); },
    async getActiveSanctions(userId) { return findActiveSanctions(database, userId); },
    async getActiveSessions(playerId) {
      return structuredClone([...database.battle.sessions.values()]
        .filter(session => session.playerId === playerId && session.status === 'active'));
    },
    async abandonSession(sessionId) {
      await repo.updateSession(sessionId, { status: 'abandoned' });
    },
    async createSession(session) {
      database.battle.sessions.set(session.id, structuredClone(session));
    },
    async getSession(sessionId) { return structuredClone(database.battle.sessions.get(sessionId) ?? null); },
    async updateSession(sessionId, data) {
      const session = database.battle.sessions.get(sessionId);
      if (!session) return;
      Object.assign(session, data);
    },
    async saveBattleEvent(event) {
      database.battle.events.push(structuredClone(event));
    },
    async getLastBattleEventSequence(sessionId) {
      return database.battle.events.reduce((last, event) => {
        if (event.battleSessionId !== sessionId || event.eventType === 'upgrade_offer') return last;
        return Math.max(last, event.sequence || 0);
      }, 0);
    },
    async getUpgradeOffers(sessionId) { return structuredClone(offers(sessionId)); },

    // Keep the checks and writes synchronous so two calls cannot select the same level.
    async saveUpgradeChoices(sessionId, level, choices, sessionUpdates) {
      const session = database.battle.sessions.get(sessionId);
      if (session?.status !== 'active' || offers(sessionId).some(offer => offer.level === level)) return false;
      Object.assign(session, sessionUpdates);
      const now = new Date().toISOString();
      for (const { slot, upgradeId } of choices) {
        database.battle.events.push({
          id: crypto.randomUUID(), battleSessionId: sessionId, level, sequence: level,
          optionSlot: slot, upgradeId, selected: 0, selectedAt: null, createdAt: now, eventType: 'upgrade_offer',
        });
      }
      return true;
    },
    async selectUpgradeOffer(sessionId, level, upgradeId, sessionUpdates) {
      const session = database.battle.sessions.get(sessionId);
      if (session?.status !== 'active') return false;
      const choices = offers(sessionId).filter(offer => offer.level === level);
      const choice = choices.find(offer => offer.upgradeId === upgradeId);
      if (!choice || choices.some(offer => offer.selected === 1)) return false;
      choice.selected = 1;
      choice.selectedAt = new Date().toISOString();
      Object.assign(session, sessionUpdates);
      return true;
    },

    async createBattleResult(result) {
      database.battle.results.set(result.battleSessionId, structuredClone(result));
    },
    async getBattleResult(sessionId) { return structuredClone(database.battle.results.get(sessionId) ?? null); },
    async getWalletBalance(playerId): Promise<BattleWalletBalance | null> {
      const wallet = findWalletRecord(database, playerId);
      if (!wallet) return null;
      return {
        playerId: wallet.playerId,
        electricity: wallet.electricity,
        scrap: wallet.scrap,
        electricityPerSecond: wallet.electricityPerSecond,
        lastClaimedAt: wallet.lastClaimedAt,
      };
    },
    async updateWalletElectricity(playerId, amount) {
      const wallet = ensureMemoryWallet(database, playerId);
      wallet.electricity = amount;
      wallet.balance = amount;
      wallet.updatedAt = new Date().toISOString();
    },
    async updateWalletScrap(playerId, amount) {
      const wallet = ensureMemoryWallet(database, playerId);
      wallet.scrap = amount;
      wallet.updatedAt = new Date().toISOString();
    },
    async insertCurrencyLedger(entry) {
      if (database.currencyLedger.some(existing => existing.idempotencyKey === entry.idempotencyKey)) {
        throw new Error('Duplicate battle ledger entry');
      }
      database.currencyLedger.push({
        id: entry.id,
        playerId: entry.playerId,
        userId: entry.userId,
        currency: entry.currency,
        amount: entry.amount,
        balanceAfter: entry.balanceAfter,
        source: entry.source,
        reason: entry.reason,
        referenceType: entry.referenceType,
        referenceId: entry.referenceId,
        idempotencyKey: entry.idempotencyKey,
        requestHash: '',
        createdAt: entry.createdAt instanceof Date ? entry.createdAt.toISOString() : entry.createdAt,
      });
    },
    async getPlayerRecord(playerId, stageId) {
      return structuredClone(database.battle.records.get(`${playerId}:${stageId}`) ?? null);
    },
    async listPlayerRecords(playerIds) { return forPlayers(database.battle.records, playerIds); },
    async upsertPlayerRecord(record) {
      const key = `${record.playerId}:${record.stageId}`;
      const { records } = database.battle;
      records.set(key, { ...records.get(key), ...structuredClone(record) });
    },
    async getPlayerStageProgress(playerId, stageId) {
      return structuredClone(database.battle.progress.get(`${playerId}:${stageId}`) ?? null);
    },
    async listPlayerStageProgress(playerIds) { return forPlayers(database.battle.progress, playerIds); },
    async upsertPlayerStageProgress(row) {
      const key = `${row.playerId}:${row.stageId}`;
      const { progress } = database.battle;
      progress.set(key, { ...progress.get(key), ...structuredClone(row) });
    },
    async createSecurityEvent(event) {
      const occurredAt = event.occurredAt instanceof Date ? event.occurredAt.toISOString() : event.occurredAt;
      const createdAt = event.createdAt instanceof Date ? event.createdAt.toISOString() : event.createdAt;
      database.securityEvents.push({
        ...structuredClone(event) as unknown as Record<string, unknown>,
        id: event.id,
        eventType: event.eventType,
        userId: event.userId,
        playerId: event.playerId,
        sessionId: event.sessionId,
        code: event.code,
        severity: event.severity,
        source: event.source,
        detail: event.detail,
        safeDetails: '{}',
        occurredAt,
        createdAt,
      });
    },

    runInTransaction<T>(fn: () => Promise<T>): Promise<T> {
      const run = async () => {
        // Snapshot only what reward commits write. Events, stats and security events written by
        // concurrent requests (outside this queue) must survive a rollback of this transaction.
        const snapshot = structuredClone({
          sessions: database.battle.sessions,
          results: database.battle.results,
          records: database.battle.records,
          progress: database.battle.progress,
          wallets: database.wallets,
          currencyLedger: database.currencyLedger,
        });
        try {
          return await fn();
        } catch (err) {
          database.battle.sessions = snapshot.sessions;
          database.battle.results = snapshot.results;
          database.battle.records = snapshot.records;
          database.battle.progress = snapshot.progress;
          database.wallets = snapshot.wallets;
          database.currencyLedger = snapshot.currencyLedger;
          throw err;
        }
      };
      const result = transactionQueue.then(run);
      transactionQueue = result.then(() => undefined, () => undefined);
      return result;
    },
  };

  return {
    ...repo,
    reset() {
      database.battle.sessions.clear();
      database.battle.events.length = 0;
      database.battle.results.clear();
      database.battle.records.clear();
      database.battle.progress.clear();
      database.battle.stats.clear();
      transactionQueue = Promise.resolve();
    },
  };
}

export const memoryBattleRepo = createMemoryBattleRepository(sharedMemoryDatabase);
registerMemoryReset('battle', () => memoryBattleRepo.reset());
