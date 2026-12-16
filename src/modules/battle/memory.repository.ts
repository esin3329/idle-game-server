import type {
  BattleEventRecord, BattleLedgerEntry, BattleRepository, BattleResultRecord, BattleSecurityEvent,
  BattleSessionRecord, BattleUpgradeOffer, BattleWalletBalance, PlayerStageProgressRecord, PlayerStageRecord,
} from '../../core/ports/battle.port.js';
import { registerMemoryReset } from '../../core/testing/memory-registry.js';
import { STAGES } from '../../data/stages.js';
import type { MechaStatSnapshot } from '../../shared/mecha-stats.js';

// The legacy JSON store keeps upgrade offers in the same array as progress events.
type StoredOffer = BattleUpgradeOffer & { eventType: 'upgrade_offer' };
type StoredEvent = BattleEventRecord | StoredOffer;

export interface BattlePersistence {
  load(): { sessions: BattleSessionRecord[]; events: StoredEvent[]; results: BattleResultRecord[] };
  saveSessions(sessions: BattleSessionRecord[]): void;
  saveEvents(events: StoredEvent[]): void;
  saveResults(results: BattleResultRecord[]): void;
}

function initialState(storage?: BattlePersistence) {
  const { sessions, events, results } = storage?.load() ?? { sessions: [], events: [], results: [] };
  return {
    sessions: new Map(sessions.map(session => [session.id, session])),
    events,
    results: new Map(results.map(result => [result.battleSessionId, result])),
    records: new Map<string, PlayerStageRecord>(),
    progress: new Map<string, PlayerStageProgressRecord>(),
    stats: new Map<string, MechaStatSnapshot>(),
    wallets: new Map<string, BattleWalletBalance>(),
    ledger: new Map<string, BattleLedgerEntry>(),
    securityEvents: new Map<string, BattleSecurityEvent>(),
  };
}

function forPlayers<T extends { playerId: string }>(rows: Map<string, T>, playerIds: string[]): T[] {
  const ids = new Set(playerIds);
  return structuredClone([...rows.values()].filter(row => ids.has(row.playerId)));
}

/** No filesystem or provider dependencies. JSON mode supplies synchronous persistence hooks. */
export function createMemoryBattleRepository(storage?: BattlePersistence) {
  let current: ReturnType<typeof initialState> | undefined;
  const state = () => current ??= initialState(storage);
  let transactionQueue = Promise.resolve();

  function saveSessions() {
    storage?.saveSessions([...state().sessions.values()]);
  }

  function offers(sessionId: string) {
    return state().events.filter((event): event is StoredOffer =>
      event.eventType === 'upgrade_offer' && event.battleSessionId === sessionId);
  }

  function wallet(playerId: string) {
    const { wallets } = state();
    let balance = wallets.get(playerId);
    if (!balance) {
      balance = { playerId, electricity: 0, scrap: 0, electricityPerSecond: 1, lastClaimedAt: new Date() };
      wallets.set(playerId, balance);
    }
    return balance;
  }

  const repo: Required<BattleRepository> = {
    async getStage(stageId) { return structuredClone(STAGES.find(stage => stage.id === stageId) ?? null); },
    async getStages() { return structuredClone(STAGES); },
    async getStageRewards() { return []; },
    async getMechStats(playerId) { return structuredClone(state().stats.get(playerId) ?? null); },
    async createMechStats(playerId, stats) { state().stats.set(playerId, structuredClone(stats)); },
    async getActiveSanctions() { return []; },
    async getActiveSessions(playerId) {
      return structuredClone([...state().sessions.values()].filter(s => s.playerId === playerId && s.status === 'active'));
    },
    async abandonSession(sessionId) {
      await repo.updateSession(sessionId, { status: 'abandoned' });
    },
    async createSession(session) {
      state().sessions.set(session.id, structuredClone(session));
      saveSessions();
    },
    async getSession(sessionId) { return structuredClone(state().sessions.get(sessionId) ?? null); },
    async updateSession(sessionId, data) {
      const session = state().sessions.get(sessionId);
      if (!session) return;
      Object.assign(session, data);
      saveSessions();
    },
    async saveBattleEvent(event) {
      state().events.push(structuredClone(event));
      storage?.saveEvents(state().events);
    },
    async getLastBattleEventSequence(sessionId) {
      return state().events.reduce((last, event) => {
        if (event.battleSessionId !== sessionId || event.eventType === 'upgrade_offer') return last;
        return Math.max(last, event.sequence || 0);
      }, 0);
    },
    async getUpgradeOffers(sessionId) { return structuredClone(offers(sessionId)); },

    // Keep the checks and writes synchronous so two calls cannot select the same level.
    async saveUpgradeChoices(sessionId, level, choices, sessionUpdates) {
      const session = state().sessions.get(sessionId);
      if (session?.status !== 'active' || offers(sessionId).some(offer => offer.level === level)) return false;
      Object.assign(session, sessionUpdates);
      const now = new Date().toISOString();
      for (const { slot, upgradeId } of choices) {
        state().events.push({
          id: crypto.randomUUID(), battleSessionId: sessionId, level, sequence: level,
          optionSlot: slot, upgradeId, selected: 0, selectedAt: null, createdAt: now, eventType: 'upgrade_offer',
        });
      }
      saveSessions();
      storage?.saveEvents(state().events);
      return true;
    },
    async selectUpgradeOffer(sessionId, level, upgradeId, sessionUpdates) {
      const session = state().sessions.get(sessionId);
      if (session?.status !== 'active') return false;
      const choices = offers(sessionId).filter(offer => offer.level === level);
      const choice = choices.find(offer => offer.upgradeId === upgradeId);
      if (!choice || choices.some(offer => offer.selected === 1)) return false;
      choice.selected = 1;
      choice.selectedAt = new Date().toISOString();
      Object.assign(session, sessionUpdates);
      saveSessions();
      storage?.saveEvents(state().events);
      return true;
    },

    async createBattleResult(result) {
      state().results.set(result.battleSessionId, structuredClone(result));
      storage?.saveResults([...state().results.values()]);
    },
    async getBattleResult(sessionId) { return structuredClone(state().results.get(sessionId) ?? null); },
    async getWalletBalance(playerId) { return structuredClone(state().wallets.get(playerId) ?? null); },
    async updateWalletElectricity(playerId, amount) { wallet(playerId).electricity = amount; },
    async updateWalletScrap(playerId, amount) { wallet(playerId).scrap = amount; },
    async insertCurrencyLedger(entry) {
      const { ledger } = state();
      if (ledger.has(entry.idempotencyKey)) throw new Error('Duplicate battle ledger entry');
      ledger.set(entry.idempotencyKey, structuredClone(entry));
    },
    async getPlayerRecord(playerId, stageId) {
      return structuredClone(state().records.get(`${playerId}:${stageId}`) ?? null);
    },
    async listPlayerRecords(playerIds) { return forPlayers(state().records, playerIds); },
    async upsertPlayerRecord(record) {
      const key = `${record.playerId}:${record.stageId}`;
      const { records } = state();
      records.set(key, { ...records.get(key), ...structuredClone(record) });
    },
    async getPlayerStageProgress(playerId, stageId) {
      return structuredClone(state().progress.get(`${playerId}:${stageId}`) ?? null);
    },
    async listPlayerStageProgress(playerIds) { return forPlayers(state().progress, playerIds); },
    async upsertPlayerStageProgress(row) {
      const key = `${row.playerId}:${row.stageId}`;
      const { progress } = state();
      progress.set(key, { ...progress.get(key), ...structuredClone(row) });
    },
    async createSecurityEvent(event) {
      state().securityEvents.set(event.id, structuredClone(event));
    },

    runInTransaction<T>(fn: () => Promise<T>): Promise<T> {
      const run = async () => {
        // Snapshot only what reward commits write. Events, stats and security events written by
        // concurrent requests (outside this queue) must survive a rollback of this transaction.
        const live = state();
        const snapshot = structuredClone({
          sessions: live.sessions, results: live.results, records: live.records,
          progress: live.progress, wallets: live.wallets, ledger: live.ledger,
        });
        try {
          return await fn();
        } catch (err) {
          current = { ...state(), ...snapshot };
          saveSessions();
          storage?.saveResults([...snapshot.results.values()]);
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
      current = undefined;
      transactionQueue = Promise.resolve();
    },
  };
}

export const memoryBattleRepo = createMemoryBattleRepository();
registerMemoryReset('battle', memoryBattleRepo.reset);
