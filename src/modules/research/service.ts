import type { ResearchRepository } from '../../core/ports/research.port.js';
import type { PlayerResearch } from '../../types.js';
import { RESEARCH_TREE, getResearchNode, type ResearchNodeData } from '../../data/research.js';
import { AppError } from '../../shared/errors.js';
import type { ResearchCost, ResearchCurrency, ResearchWalletBalances } from './schemas.js';

// ─── Pure domain helpers ───────────────────────────

type ResearchLevelRecord = Pick<PlayerResearch, 'code' | 'level'>;

export const RESEARCH_CURRENCIES: readonly ResearchCurrency[] = ['electricity', 'scrap'];

/** Returns the catalog node or throws 404 RESEARCH_NOT_FOUND. */
export function requireResearchNode(code: string): ResearchNodeData {
  const node = getResearchNode(code);
  if (!node) throw new AppError('존재하지 않는 연구입니다.', 404, 'RESEARCH_NOT_FOUND');
  return node;
}

export function prerequisiteStatus(node: ResearchNodeData, records: ResearchLevelRecord[]) {
  return node.prerequisites.map((prerequisite) => {
    const currentLevel = records.find((record) => record.code === prerequisite.code)?.level || 0;
    return { code: prerequisite.code, requiredLevel: prerequisite.level, currentLevel, met: currentLevel >= prerequisite.level };
  });
}

export interface ResearchLevelUpPlan {
  nextLevel: number;
  completed: 0 | 1;
  cost: ResearchCost;
  currencies: ResearchCurrency[];
}

/**
 * Validates prerequisites / max level and computes the next level cost.
 * Throws 400 PREREQUISITE_NOT_MET or 400 MAX_LEVEL.
 */
export function planResearchLevelUp(node: ResearchNodeData, records: ResearchLevelRecord[]): ResearchLevelUpPlan {
  for (const prerequisite of node.prerequisites) {
    const parent = records.find((record) => record.code === prerequisite.code);
    if (!parent || parent.level < prerequisite.level) {
      throw new AppError(`선행 연구가 필요합니다: ${prerequisite.code} Lv.${prerequisite.level}`, 400, 'PREREQUISITE_NOT_MET');
    }
  }
  const currentLevel = records.find((record) => record.code === node.code)?.level || 0;
  const nextLevel = currentLevel + 1;
  if (nextLevel > node.maxLevel) throw new AppError('이미 최대 레벨입니다.', 400, 'MAX_LEVEL');
  const cost = node.costPerLevel(nextLevel);
  const currencies = RESEARCH_CURRENCIES.filter((currency) => (cost[currency] || 0) > 0);
  return { nextLevel, completed: nextLevel >= node.maxLevel ? 1 : 0, cost, currencies };
}

/** Deducts the plan cost from the wallet. Throws 400 INSUFFICIENT_BALANCE. */
export function applyResearchCost(wallet: ResearchWalletBalances, plan: ResearchLevelUpPlan): ResearchWalletBalances {
  const next = { ...wallet };
  for (const currency of plan.currencies) {
    const amount = plan.cost[currency]!;
    if (next[currency] < amount) throw new AppError('잔액이 부족합니다.', 400, 'INSUFFICIENT_BALANCE');
    next[currency] -= amount;
  }
  return next;
}

/** GET /research catalog view (function fields are omitted by JSON, so base values are precomputed). */
export function buildResearchCatalog() {
  return RESEARCH_TREE.map((node) => ({
    ...node,
    baseCost: node.costPerLevel(1),
    baseEffect: node.effectPerLevel(1),
  }));
}

/** GET /research/my tree view, mapping the player's progress on top of the catalog. */
export function buildPlayerResearchTree(records: PlayerResearch[]) {
  return RESEARCH_TREE.map((node) => {
    const mine = records.find((record) => record.code === node.code);
    const currentLevel = mine?.level || 0;
    const completed = mine?.completed || 0;
    const prereqs = prerequisiteStatus(node, records);
    const canResearch = prereqs.every((prerequisite) => prerequisite.met) && currentLevel < node.maxLevel;
    return {
      ...node,
      currentLevel,
      completed,
      prereqs,
      canResearch,
      nextCost: currentLevel < node.maxLevel ? node.costPerLevel(currentLevel + 1) : null,
      currentEffect: currentLevel > 0 ? node.effectPerLevel(currentLevel) : null,
      nextEffect: currentLevel < node.maxLevel ? node.effectPerLevel(currentLevel + 1) : null,
    };
  });
}

// ─── Service ───────────────────────────────────────

type Resolver<T> = () => T | Promise<T>;

export interface ResearchServiceDeps {
  researchRepo: Resolver<ResearchRepository>;
}

export function createResearchService(deps: ResearchServiceDeps) {
  return {
    getCatalog() {
      return { nodes: buildResearchCatalog() };
    },

    async getMyTree(playerId: string) {
      const repo = await deps.researchRepo();
      return { tree: buildPlayerResearchTree(await repo.getAll(playerId)) };
    },

    async levelUp(playerId: string, code: string, requestKey: string) {
      const node = requireResearchNode(code);
      const repo = await deps.researchRepo();
      const result = await repo.levelUp(playerId, code, requestKey);
      return {
        research: result.research,
        cost: result.cost,
        nextEffect: node.effectPerLevel(result.research.level),
      };
    },

    async reset(playerId: string) {
      const repo = await deps.researchRepo();
      await repo.reset(playerId);
    },
  };
}

export type ResearchService = ReturnType<typeof createResearchService>;
