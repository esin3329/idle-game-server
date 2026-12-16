/**
 * Pure in-memory Crafting repository backed by the shared memory database.
 *
 * Blueprints, craft queues, parts, wallets/ledger, profiles, and item ledger rows are shared
 * with the other modules, matching the PostgreSQL table layout.
 */
import type { CraftingRepository } from '../../core/ports/crafting.port.js';
import type { PartCrafting, PlayerBlueprint, PlayerPart } from '../../types.js';
import { AppError } from '../../shared/errors.js';
import { craftingCurrencyLedgerKey, craftingItemLedgerKey, craftingRequestKey, craftingRefundKey } from '../../shared/crafting-ledger.js';
import {
  findProfileUserId, setMemoryProfilePlayerId, sharedMemoryDatabase, type MemoryCraftRecord,
} from '../../core/memory/database.js';
import { ensureMemoryWallet, findWalletRecord, memoryAdjustBalance } from '../../core/memory/wallet.js';
import { createKeyedLock } from '../../core/memory/locks.js';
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

const withLock = createKeyedLock();

export function resetMemoryCraftingStores(): void {
  sharedMemoryDatabase.blueprints.clear();
  sharedMemoryDatabase.crafts.clear();
}

export function setMemoryCraftingScrap(playerId: string, amount: number): void {
  const wallet = ensureMemoryWallet(sharedMemoryDatabase, playerId);
  wallet.scrap = amount;
  wallet.updatedAt = new Date().toISOString();
}

export function getMemoryCraftingScrap(playerId: string): number | undefined {
  return findWalletRecord(sharedMemoryDatabase, playerId)?.scrap;
}

export function addMemoryCraftingPart(playerId: string, partCode: string, partType: string, equipped = 0): void {
  const part: PlayerPart = {
    id: crypto.randomUUID(), playerId, partCode,
    partType: partType as PlayerPart['partType'],
    level: 1, equipped: equipped ? 1 : 0, createdAt: new Date().toISOString(),
  };
  sharedMemoryDatabase.parts.set(part.id, part);
}

export function getMemoryCraftingParts(playerId: string): MemoryCraftPart[] {
  return [...sharedMemoryDatabase.parts.values()]
    .filter((part) => part.playerId === playerId)
    .map((part) => ({ id: part.id, partCode: part.partCode, partType: part.partType, equipped: part.equipped }));
}

export function setMemoryCraftingProfile(playerId: string, userId: string): void {
  setMemoryProfilePlayerId(sharedMemoryDatabase, playerId, userId);
}

export function getMemoryCraftingItemLedger(playerId?: string): MemoryCraftItemLedgerEntry[] {
  return sharedMemoryDatabase.itemLedger
    .filter((entry) => (entry.source === 'drop' || entry.source === 'craft_consume' || entry.source === 'craft')
      && (playerId === undefined || entry.playerId === playerId))
    .map((entry) => ({
      playerId: entry.playerId, userId: entry.userId, itemType: entry.itemType,
      itemId: entry.itemId, quantity: entry.quantity, source: entry.source,
    }));
}

/** Moves a queued craft's completion time (test helper). */
export function setMemoryCraftCompletesAt(craftId: string, completesAt: Date): void {
  const craft = sharedMemoryDatabase.crafts.get(craftId);
  if (craft) craft.completesAt = completesAt.toISOString();
}

function partsOf(playerId: string): PlayerPart[] {
  return [...sharedMemoryDatabase.parts.values()].filter((part) => part.playerId === playerId);
}

function blueprintsOf(playerId: string): PlayerBlueprint[] {
  return [...sharedMemoryDatabase.blueprints.values()].filter((bp) => bp.playerId === playerId);
}

function toPublic(craft: PartCrafting): PartCrafting {
  return {
    id: craft.id, playerId: craft.playerId, resultCode: craft.resultCode, materials: craft.materials,
    startedAt: craft.startedAt, completesAt: craft.completesAt, completed: craft.completed, createdAt: craft.createdAt,
  };
}

function ledgerUserId(playerId: string): Promise<string> {
  return resolveLedgerUserId(playerId, async (id) => findProfileUserId(sharedMemoryDatabase, id));
}

function recordItem(
  playerId: string, userId: string, itemType: 'part' | 'blueprint', itemId: string,
  quantity: number, source: string, referenceType: string, referenceId: string, idempotencyKey: string,
): void {
  sharedMemoryDatabase.itemLedger.push({
    id: crypto.randomUUID(), playerId, userId, itemType, itemId, quantity, source,
    referenceType, referenceId, idempotencyKey, createdAt: new Date().toISOString(),
  });
}

export const memoryCraftingRepo: CraftingRepository = {
  async getBlueprints(playerId) {
    return blueprintsOf(playerId).map((bp) => ({ ...bp }));
  },

  async hasBlueprint(playerId, blueprintCode) {
    return blueprintsOf(playerId).some((bp) => bp.blueprintCode === blueprintCode);
  },

  async grantBlueprint(playerId, blueprintCode) {
    const bp: PlayerBlueprint = {
      id: crypto.randomUUID(), playerId, blueprintCode, acquiredAt: new Date().toISOString(),
    };
    const userId = await ledgerUserId(playerId);
    sharedMemoryDatabase.blueprints.set(bp.id, bp);
    recordItem(playerId, userId, 'blueprint', blueprintCode, 1, 'drop', 'blueprint', bp.id, bp.id);
    return { ...bp };
  },

  async getQueue(playerId) {
    return [...sharedMemoryDatabase.crafts.values()]
      .filter((craft) => craft.playerId === playerId)
      .map(toPublic);
  },

  async startCraft(playerId, blueprintCode, requestKey) {
    const bpData = requireBlueprint(blueprintCode);
    return withLock(`player:${playerId}`, async () => {
      const idempotencyKey = craftingRequestKey(playerId, requestKey);
      const existing = [...sharedMemoryDatabase.crafts.values()]
        .find((craft) => craft.idempotencyKey === idempotencyKey);
      if (existing) {
        if (existing.playerId !== playerId || existing.resultCode !== bpData.partCode) {
          throw new AppError('동일한 키가 다른 제작 요청에 사용되었습니다.', 409, 'IDEMPOTENCY_CONFLICT');
        }
        return toPublic(existing);
      }

      if (!blueprintsOf(playerId).some((bp) => bp.blueprintCode === blueprintCode)) {
        throw new AppError('설계도를 보유하지 않았습니다.', 400, 'BLUEPRINT_NOT_OWNED');
      }
      const inventory = partsOf(playerId);
      assertPartNotOwned(inventory.some((part) => part.partCode === bpData.partCode));
      const wallet = findWalletRecord(sharedMemoryDatabase, playerId);
      if (!wallet) throw new AppError('지갑을 찾을 수 없습니다.', 404, 'WALLET_NOT_FOUND');
      const partsByCode = new Map(inventory.map((part) => [part.partCode, part]));
      const { partMaterials, scrapCost } = assertCraftMaterials(bpData, partsByCode, wallet.scrap);

      const id = crypto.randomUUID();
      const userId = await ledgerUserId(playerId);
      let scrapLedgerKey: string | undefined;
      if (scrapCost > 0) {
        scrapLedgerKey = craftingCurrencyLedgerKey(idempotencyKey, 'scrap');
        const adjusted = memoryAdjustBalance(sharedMemoryDatabase, {
          playerId, amount: -scrapCost, source: 'craft', idempotencyKey: scrapLedgerKey,
          currency: 'scrap', reason: `${blueprintCode} 제작 비용`,
          referenceType: 'craft', referenceId: id,
        });
        if (!adjusted.success) throw new AppError('이미 처리된 제작 요청입니다.', 409, 'IDEMPOTENCY_CONFLICT');
      }

      try {
        for (const [partCode] of partMaterials) {
          const part = partsByCode.get(partCode)!;
          sharedMemoryDatabase.parts.delete(part.id);
          recordItem(
            playerId, userId, 'part', partCode, -1, 'craft_consume',
            'craft', id, craftingItemLedgerKey(idempotencyKey, partCode),
          );
        }
      } catch (error) {
        if (scrapLedgerKey) {
          memoryAdjustBalance(sharedMemoryDatabase, {
            playerId, amount: scrapCost, source: 'craft_refund',
            idempotencyKey: craftingRefundKey(scrapLedgerKey), currency: 'scrap',
            reason: `${blueprintCode} 제작 취소`, referenceType: 'craft', referenceId: id,
          });
        }
        throw error;
      }

      const now = Date.now();
      const craft: MemoryCraftRecord = {
        id, playerId, resultCode: bpData.partCode,
        materials: JSON.stringify(bpData.materials),
        startedAt: new Date(now).toISOString(),
        completesAt: new Date(now + bpData.craftSeconds * 1000).toISOString(),
        completed: 0, createdAt: new Date(now).toISOString(), idempotencyKey,
        blueprintCode,
      };
      sharedMemoryDatabase.crafts.set(craft.id, craft);
      return toPublic(craft);
    });
  },

  async completeCraft(playerId, craftId) {
    return withLock(`craft:${craftId}`, async () => {
      const craft = sharedMemoryDatabase.crafts.get(craftId);
      assertCraftCompletable(craft, playerId);
      const blueprint = requireBlueprintForResult(craft!.resultCode);
      const inventory = partsOf(playerId);
      assertPartNotOwned(inventory.some((part) => part.partCode === craft!.resultCode));
      const userId = await ledgerUserId(playerId);
      const part: PlayerPart = {
        id: crypto.randomUUID(), playerId, partCode: craft!.resultCode,
        partType: blueprint.partType, level: 1, equipped: 0, createdAt: new Date().toISOString(),
      };
      sharedMemoryDatabase.parts.set(part.id, part);
      recordItem(
        playerId, userId, 'part', craft!.resultCode, 1, 'craft',
        'craft', craftId, craftingItemLedgerKey(craftId, craft!.resultCode),
      );
      craft!.completed = 1;
      return { partId: part.id, partCode: craft!.resultCode };
    });
  },

  async getCompletable(playerId) {
    const now = Date.now();
    return [...sharedMemoryDatabase.crafts.values()]
      .filter((craft) => craft.playerId === playerId && !craft.completed && new Date(craft.completesAt).getTime() <= now)
      .map(toPublic);
  },
};
