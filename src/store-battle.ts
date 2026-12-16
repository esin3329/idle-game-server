/**
 * JSON 파일 기반 전투 세션 저장소
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync, unlinkSync } from 'node:fs';
import { promoteJsonTempFile } from './shared/json-file.js';
import { join } from 'node:path';
import type { BattleRepository } from './core/ports/battle.port.js';
import { createMemoryBattleRepository } from './modules/battle/memory.repository.js';
import { logger } from './shared/logger.js';
import { jsonWalletRepo } from './store-wallet.js';

const sessionsFile = process.env.DATA_FILE_BATTLES || join(process.cwd(), 'data-battles.json');
const eventsFile = process.env.DATA_FILE_BEVENTS || join(process.cwd(), 'data-battle-events.json');
const resultsFile = process.env.DATA_FILE_RESULTS || join(process.cwd(), 'data-battle-results.json');

function loadRows<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  try {
    const rows: unknown = JSON.parse(readFileSync(file, 'utf-8'));
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

function saveRows(rows: unknown[], fp: string, name: string): void {
  const tmp = fp + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(rows, null, 2), 'utf-8');
    JSON.parse(readFileSync(tmp, 'utf-8'));
    if (existsSync(fp)) copyFileSync(fp, fp + '.bak');
    promoteJsonTempFile(tmp, fp);
  } catch (err) {
    logger.error({ operation: 'save', file: fp, name, err: (err as Error).message }, `Failed to save ${name}`);
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
  }
}

const store = createMemoryBattleRepository({
  load: () => ({
    sessions: loadRows(sessionsFile),
    events: loadRows(eventsFile),
    results: loadRows(resultsFile),
  }),
  saveSessions: rows => saveRows(rows, sessionsFile, 'sessions'),
  saveEvents: rows => saveRows(rows, eventsFile, 'events'),
  saveResults: rows => saveRows(rows, resultsFile, 'results'),
});

export const jsonBattleRepo: Required<BattleRepository> = {
  ...store,
  async getActiveSanctions(userId) {
    const { getAuthRepo } = await import('./provider.js');
    return (await getAuthRepo()).findActiveSanctions(userId);
  },

  async getWalletBalance(playerId) {
    const balance = await jsonWalletRepo.getBalance(playerId);
    if (!balance) return null;
    return {
      playerId: balance.playerId,
      electricity: balance.balance,
      scrap: balance.scrap,
      electricityPerSecond: balance.electricityPerSecond,
      lastClaimedAt: balance.lastClaimedAt,
    };
  },
  // In JSON mode adjustBalance updates both the wallet and its ledger.
  async updateWalletElectricity() {},
  async updateWalletScrap() {},
  async insertCurrencyLedger(entry) {
    if (entry?.playerId && entry?.currency && entry?.amount && entry?.idempotencyKey) {
      await jsonWalletRepo.adjustBalance({
        playerId: entry.playerId,
        amount: entry.amount,
        source: entry.source || 'battle',
        idempotencyKey: entry.idempotencyKey,
        currency: entry.currency,
        reason: entry.reason,
        referenceType: entry.referenceType,
        referenceId: entry.referenceId,
      });
    }
  },
};

export const resetBattleStores = store.reset;
