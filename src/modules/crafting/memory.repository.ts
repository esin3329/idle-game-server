/**
 * In-memory 제작(Crafting) 저장소 (서비스 단위 테스트용 순수 구현)
 */
import type { CraftingRepository } from '../../core/ports/crafting.port.js';
import type { PartCrafting, PlayerBlueprint } from '../../types.js';
import { registerMemoryReset } from '../../core/testing/memory-registry.js';
import { AppError } from '../../shared/errors.js';
import { craftingRequestKey } from '../../shared/crafting-ledger.js';
import {
  assertCraftCompletable, assertCraftMaterials, assertPartNotOwned,
  requireBlueprint, requireBlueprintForResult, resolveLedgerUserId,
} from './service.js';

export interface MemoryCraftPart {
  id: string;
  partCode: string;
  partType: string;
  equipped: number;
}

export interface MemoryCraftItemLedgerEntry {
  playerId: string;
  userId: string;
  itemType: 'part' | 'blueprint';
  itemId: string;
  quantity: number;
  source: string;
}

const blueprints = new Map<string, PlayerBlueprint[]>();
const queue = new Map<string, PartCrafting & { idempotencyKey: string }>();
const parts = new Map<string, MemoryCraftPart[]>();
const scrap = new Map<string, number>();
/** playerId → userId (player_profiles equivalent) */
const profiles = new Map<string, string>();
const itemLedger: MemoryCraftItemLedgerEntry[] = [];

export function resetMemoryCraftingStores(): void {
  blueprints.clear();
  queue.clear();
  parts.clear();
  scrap.clear();
  profiles.clear();
  itemLedger.length = 0;
}
registerMemoryReset('crafting', resetMemoryCraftingStores);

export function setMemoryCraftingScrap(playerId: string, amount: number): void {
  scrap.set(playerId, amount);
}

export function getMemoryCraftingScrap(playerId: string): number | undefined {
  return scrap.get(playerId);
}

export function addMemoryCraftingPart(playerId: string, partCode: string, partType: string, equipped = 0): void {
  partsOf(playerId).push({ id: crypto.randomUUID(), partCode, partType, equipped });
}

export function getMemoryCraftingParts(playerId: string): MemoryCraftPart[] {
  return partsOf(playerId).map((part) => ({ ...part }));
}

export function setMemoryCraftingProfile(playerId: string, userId: string): void {
  profiles.set(playerId, userId);
}

export function getMemoryCraftingItemLedger(playerId?: string): MemoryCraftItemLedgerEntry[] {
  return itemLedger.filter((entry) => playerId === undefined || entry.playerId === playerId);
}

/** Moves a queued craft's completion time (test helper). */
export function setMemoryCraftCompletesAt(craftId: string, completesAt: Date): void {
  const craft = queue.get(craftId);
  if (craft) craft.completesAt = completesAt.toISOString();
}

function partsOf(playerId: string): MemoryCraftPart[] {
  let list = parts.get(playerId);
  if (!list) {
    list = [];
    parts.set(playerId, list);
  }
  return list;
}

function blueprintsOf(playerId: string): PlayerBlueprint[] {
  let list = blueprints.get(playerId);
  if (!list) {
    list = [];
    blueprints.set(playerId, list);
  }
  return list;
}

function toPublic(craft: PartCrafting): PartCrafting {
  return {
    id: craft.id, playerId: craft.playerId, resultCode: craft.resultCode, materials: craft.materials,
    startedAt: craft.startedAt, completesAt: craft.completesAt, completed: craft.completed, createdAt: craft.createdAt,
  };
}

function ledgerUserId(playerId: string): Promise<string> {
  return resolveLedgerUserId(playerId, async (id) => profiles.get(id) ?? null);
}

export const memoryCraftingRepo: CraftingRepository = {
  async getBlueprints(playerId) {
    return blueprintsOf(playerId).map((bp) => ({ ...bp }));
  },

  async hasBlueprint(playerId, blueprintCode) {
    return blueprintsOf(playerId).some((bp) => bp.blueprintCode === blueprintCode);
  },

  async grantBlueprint(playerId, blueprintCode) {
    const bp: PlayerBlueprint = { id: crypto.randomUUID(), playerId, blueprintCode, acquiredAt: new Date().toISOString() };
    const userId = await ledgerUserId(playerId);
    blueprintsOf(playerId).push(bp);
    itemLedger.push({ playerId, userId, itemType: 'blueprint', itemId: blueprintCode, quantity: 1, source: 'drop' });
    return { ...bp };
  },

  async getQueue(playerId) {
    return [...queue.values()].filter((craft) => craft.playerId === playerId).map(toPublic);
  },

  async startCraft(playerId, blueprintCode, requestKey) {
    const bpData = requireBlueprint(blueprintCode);
    const idempotencyKey = craftingRequestKey(playerId, requestKey);
    const existing = [...queue.values()].find((craft) => craft.idempotencyKey === idempotencyKey);
    if (existing) {
      if (existing.playerId !== playerId || existing.resultCode !== bpData.partCode) {
        throw new AppError('동일한 키가 다른 제작 요청에 사용되었습니다.', 409, 'IDEMPOTENCY_CONFLICT');
      }
      return toPublic(existing);
    }
    const balance = scrap.get(playerId);
    if (balance === undefined) throw new AppError('지갑을 찾을 수 없습니다.', 404, 'WALLET_NOT_FOUND');
    if (!blueprintsOf(playerId).some((bp) => bp.blueprintCode === blueprintCode)) {
      throw new AppError('설계도를 보유하지 않았습니다.', 400, 'BLUEPRINT_NOT_OWNED');
    }
    const inventory = partsOf(playerId);
    assertPartNotOwned(inventory.some((part) => part.partCode === bpData.partCode));
    const partsByCode = new Map(inventory.map((part) => [part.partCode, part]));
    const { partMaterials, scrapCost } = assertCraftMaterials(bpData, partsByCode, balance);

    // All validation passed: commit atomically.
    const userId = await ledgerUserId(playerId);
    scrap.set(playerId, balance - scrapCost);
    for (const [partCode] of partMaterials) {
      const index = inventory.findIndex((part) => part.partCode === partCode);
      inventory.splice(index, 1);
      itemLedger.push({ playerId, userId, itemType: 'part', itemId: partCode, quantity: -1, source: 'craft_consume' });
    }
    const now = new Date();
    const craft = {
      id: crypto.randomUUID(), playerId, resultCode: bpData.partCode,
      materials: JSON.stringify(bpData.materials),
      startedAt: now.toISOString(),
      completesAt: new Date(now.getTime() + bpData.craftSeconds * 1000).toISOString(),
      completed: 0 as const, createdAt: now.toISOString(), idempotencyKey,
    };
    queue.set(craft.id, craft);
    return toPublic(craft);
  },

  async completeCraft(playerId, craftId) {
    const craft = queue.get(craftId);
    assertCraftCompletable(craft, playerId);
    const blueprint = requireBlueprintForResult(craft!.resultCode);
    const inventory = partsOf(playerId);
    assertPartNotOwned(inventory.some((part) => part.partCode === craft!.resultCode));
    const partId = crypto.randomUUID();
    inventory.push({ id: partId, partCode: craft!.resultCode, partType: blueprint.partType, equipped: 0 });
    itemLedger.push({ playerId, userId: await ledgerUserId(playerId), itemType: 'part', itemId: craft!.resultCode, quantity: 1, source: 'craft' });
    craft!.completed = 1;
    return { partId, partCode: craft!.resultCode };
  },

  async getCompletable(playerId) {
    const now = Date.now();
    return [...queue.values()]
      .filter((craft) => craft.playerId === playerId && !craft.completed && new Date(craft.completesAt).getTime() <= now)
      .map(toPublic);
  },
};
