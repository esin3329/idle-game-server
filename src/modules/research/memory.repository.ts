/**
 * Pure in-memory Research repository backed by the shared memory database.
 *
 * Costs are charged through the shared wallet/ledger with the same idempotency keys
 * and refunds as the PostgreSQL adapter.
 */
import type { ResearchRepository } from '../../core/ports/research.port.js';
import type { PlayerResearch } from '../../types.js';
import { AppError } from '../../shared/errors.js';
import { researchLedgerKey, researchRefundKey } from '../../shared/research-ledger.js';
import { sharedMemoryDatabase } from '../../core/memory/database.js';
import { ensureMemoryWallet, findWalletRecord, memoryAdjustBalance } from '../../core/memory/wallet.js';
import { createKeyedLock } from '../../core/memory/locks.js';
import { planResearchLevelUp, requireResearchNode } from './service.js';
import type { ResearchWalletBalances } from './schemas.js';

const withLock = createKeyedLock();

export function resetMemoryResearchStores(): void {
  sharedMemoryDatabase.research.clear();
}

export function setMemoryResearchWallet(playerId: string, wallet: ResearchWalletBalances): void {
  const existing = findWalletRecord(sharedMemoryDatabase, playerId);
  if (existing) {
    existing.electricity = wallet.electricity;
    existing.balance = wallet.electricity;
    existing.scrap = wallet.scrap;
    existing.updatedAt = new Date().toISOString();
    return;
  }
  ensureMemoryWallet(sharedMemoryDatabase, playerId, {
    electricity: wallet.electricity,
    electricityPerSecond: 1,
    scrap: wallet.scrap,
  });
}

export function getMemoryResearchWallet(playerId: string): ResearchWalletBalances | null {
  const wallet = findWalletRecord(sharedMemoryDatabase, playerId);
  return wallet ? { electricity: wallet.electricity, scrap: wallet.scrap } : null;
}

function recordsOf(playerId: string): PlayerResearch[] {
  return [...sharedMemoryDatabase.research.values()].filter((record) => record.playerId === playerId);
}

export const memoryResearchRepo: ResearchRepository = {
  async getAll(playerId) {
    return recordsOf(playerId).map((record) => ({ ...record }));
  },

  async get(playerId, code) {
    const record = sharedMemoryDatabase.research.values();
    for (const item of record) {
      if (item.playerId === playerId && item.code === code) return { ...item };
    }
    return null;
  },

  async levelUp(playerId, code, requestKey) {
    return withLock(`${playerId}\0${code}`, async () => {
      const node = requireResearchNode(code);
      const list = recordsOf(playerId);
      const plan = planResearchLevelUp(node, list);
      const wallet = findWalletRecord(sharedMemoryDatabase, playerId);
      if (!wallet) throw new AppError('지갑을 찾을 수 없습니다.', 404, 'WALLET_NOT_FOUND');

      const charged: Array<{ currency: 'electricity' | 'scrap'; amount: number; key: string }> = [];
      const nextLevel = plan.nextLevel;
      try {
        for (const currency of plan.currencies) {
          const amount = plan.cost[currency]!;
          const key = researchLedgerKey(playerId, requestKey, code, currency);
          const adjusted = memoryAdjustBalance(sharedMemoryDatabase, {
            playerId, amount: -amount, source: 'research', idempotencyKey: key, currency,
            reason: `${node.name} Lv.${nextLevel}`, referenceType: 'research', referenceId: code,
          });
          if (!adjusted.success) throw new AppError('연구 비용 요청이 이미 처리되었습니다.', 409, 'IDEMPOTENCY_CONFLICT');
          charged.push({ currency, amount, key });
        }
      } catch (error) {
        for (const debit of charged.reverse()) {
          memoryAdjustBalance(sharedMemoryDatabase, {
            playerId,
            amount: debit.amount,
            source: 'research_refund',
            idempotencyKey: researchRefundKey(debit.key),
            currency: debit.currency,
            reason: `${node.name} Lv.${nextLevel} rollback`,
            referenceType: 'research',
            referenceId: code,
          });
        }
        throw error;
      }

      const now = new Date().toISOString();
      const existing = [...sharedMemoryDatabase.research.values()]
        .find((item) => item.playerId === playerId && item.code === code);
      const updated: PlayerResearch = existing
        ? {
            ...existing,
            level: nextLevel,
            completed: nextLevel >= node.maxLevel ? 1 : 0,
            updatedAt: now,
          }
        : {
            id: crypto.randomUUID(), playerId, code, level: nextLevel,
            completed: nextLevel >= node.maxLevel ? 1 : 0,
            createdAt: now, updatedAt: now,
          };
      sharedMemoryDatabase.research.set(updated.id, updated);
      return { research: { ...updated }, cost: plan.cost };
    });
  },

  async reset(playerId) {
    for (const [id, record] of sharedMemoryDatabase.research) {
      if (record.playerId === playerId) sharedMemoryDatabase.research.delete(id);
    }
  },
};
