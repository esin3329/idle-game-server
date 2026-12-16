/**
 * In-memory 연구 저장소 (서비스 단위 테스트용 순수 구현)
 */
import type { ResearchRepository } from '../../core/ports/research.port.js';
import type { PlayerResearch } from '../../types.js';
import { registerMemoryReset } from '../../core/testing/memory-registry.js';
import { AppError } from '../../shared/errors.js';
import { researchLedgerKey } from '../../shared/research-ledger.js';
import { applyResearchCost, planResearchLevelUp, requireResearchNode } from './service.js';
import type { ResearchWalletBalances } from './schemas.js';

const records = new Map<string, PlayerResearch[]>();
const wallets = new Map<string, ResearchWalletBalances>();
const ledgerKeys = new Set<string>();

export function resetMemoryResearchStores(): void {
  records.clear();
  wallets.clear();
  ledgerKeys.clear();
}
registerMemoryReset('research', resetMemoryResearchStores);

export function setMemoryResearchWallet(playerId: string, wallet: ResearchWalletBalances): void {
  wallets.set(playerId, { ...wallet });
}

export function getMemoryResearchWallet(playerId: string): ResearchWalletBalances | null {
  const wallet = wallets.get(playerId);
  return wallet ? { ...wallet } : null;
}

function recordsOf(playerId: string): PlayerResearch[] {
  let list = records.get(playerId);
  if (!list) {
    list = [];
    records.set(playerId, list);
  }
  return list;
}

export const memoryResearchRepo: ResearchRepository = {
  async getAll(playerId) {
    return recordsOf(playerId).map((record) => ({ ...record }));
  },

  async get(playerId, code) {
    const record = recordsOf(playerId).find((item) => item.code === code);
    return record ? { ...record } : null;
  },

  async levelUp(playerId, code, requestKey) {
    const node = requireResearchNode(code);
    const wallet = wallets.get(playerId);
    if (!wallet) throw new AppError('지갑을 찾을 수 없습니다.', 404, 'WALLET_NOT_FOUND');
    const list = recordsOf(playerId);
    const plan = planResearchLevelUp(node, list);
    const keys = plan.currencies.map((currency) => researchLedgerKey(playerId, requestKey, code, currency));
    if (keys.some((key) => ledgerKeys.has(key))) {
      throw new AppError('연구 비용 요청이 이미 처리되었습니다.', 409, 'IDEMPOTENCY_CONFLICT');
    }
    const nextWallet = applyResearchCost(wallet, plan);

    // All validation passed: commit atomically.
    wallets.set(playerId, nextWallet);
    for (const key of keys) ledgerKeys.add(key);
    const now = new Date().toISOString();
    let record = list.find((item) => item.code === code);
    if (record) {
      record.level = plan.nextLevel;
      record.completed = plan.completed;
      record.updatedAt = now;
    } else {
      record = { id: crypto.randomUUID(), playerId, code, level: plan.nextLevel, completed: plan.completed, createdAt: now, updatedAt: now };
      list.push(record);
    }
    return { research: { ...record }, cost: plan.cost };
  },

  async reset(playerId) {
    records.delete(playerId);
  },
};
