import type { CraftingRepository } from '../../core/ports/crafting.port.js';
import { BLUEPRINTS, getBlueprint, type BlueprintData } from '../../data/crafting.js';
import { AppError } from '../../shared/errors.js';
import type { CraftCompletionState, CraftMaterialPart } from './schemas.js';

// ─── Pure domain helpers ───────────────────────────

/** Returns the blueprint or throws 404 BLUEPRINT_NOT_FOUND. */
export function requireBlueprint(blueprintCode: string): BlueprintData {
  const blueprint = getBlueprint(blueprintCode);
  if (!blueprint) throw new AppError('존재하지 않는 설계도입니다.', 404, 'BLUEPRINT_NOT_FOUND');
  return blueprint;
}

/** Returns the blueprint that produces `partCode` or throws 500 UNKNOWN_CRAFT_RESULT. */
export function requireBlueprintForResult(partCode: string): BlueprintData {
  const blueprint = BLUEPRINTS.find((entry) => entry.partCode === partCode);
  if (!blueprint) throw new AppError('제작 결과 파츠를 찾을 수 없습니다.', 500, 'UNKNOWN_CRAFT_RESULT');
  return blueprint;
}

/** Part materials (everything except scrap) of a blueprint. */
export function getPartMaterials(blueprint: BlueprintData): Array<[string, number]> {
  return Object.entries(blueprint.materials).filter(([code]) => code !== 'scrap');
}

export function assertPartNotOwned(alreadyOwned: boolean): void {
  if (alreadyOwned) throw new AppError('이미 보유한 파츠는 제작할 수 없습니다.', 409, 'PART_ALREADY_OWNED');
}

/**
 * Validates part materials (owned, unequipped, quantity 1) and scrap balance.
 * Throws 400 INSUFFICIENT_MATERIALS or 400 INSUFFICIENT_BALANCE.
 */
export function assertCraftMaterials(
  blueprint: BlueprintData,
  partsByCode: ReadonlyMap<string, CraftMaterialPart>,
  scrapBalance: number,
): { partMaterials: Array<[string, number]>; scrapCost: number } {
  const partMaterials = getPartMaterials(blueprint);
  for (const [partCode, quantity] of partMaterials) {
    const part = partsByCode.get(partCode);
    if (!Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 1 || !part || part.equipped) {
      throw new AppError(`제작 재료가 부족합니다: ${partCode}`, 400, 'INSUFFICIENT_MATERIALS');
    }
  }
  const scrapCost = blueprint.materials.scrap || 0;
  if (!Number.isSafeInteger(scrapCost) || scrapCost < 0 || scrapBalance < scrapCost) {
    throw new AppError('스크랩이 부족합니다.', 400, 'INSUFFICIENT_BALANCE');
  }
  return { partMaterials, scrapCost };
}

/** Validates ownership, completion time and completion state of a queued craft. */
export function assertCraftCompletable(craft: CraftCompletionState | undefined, playerId: string, now: Date = new Date()): void {
  if (!craft || craft.playerId !== playerId) {
    throw new AppError('제작 내역을 찾을 수 없습니다.', 404, 'CRAFT_NOT_FOUND');
  }
  if (new Date(craft.completesAt).getTime() > now.getTime()) {
    throw new AppError('아직 제작이 완료되지 않았습니다.', 400, 'CRAFT_NOT_READY');
  }
  if (craft.completed) throw new AppError('이미 완료된 제작입니다.', 409, 'ALREADY_COMPLETED');
}

/**
 * Item ledgers must record the owning auth user, not the player id.
 * Falls back to playerId for legacy players that have no player_profiles row.
 */
export async function resolveLedgerUserId(
  playerId: string,
  lookupProfileUserId: (playerId: string) => Promise<string | null | undefined>,
): Promise<string> {
  return (await lookupProfileUserId(playerId)) ?? playerId;
}

// ─── Service ───────────────────────────────────────

type Resolver<T> = () => T | Promise<T>;

export interface CraftingServiceDeps {
  craftingRepo: Resolver<CraftingRepository>;
}

export function createCraftingService(deps: CraftingServiceDeps) {
  return {
    getCatalog() {
      return { blueprints: BLUEPRINTS };
    },

    async getMyBlueprints(playerId: string) {
      const repo = await deps.craftingRepo();
      const list = await repo.getBlueprints(playerId);
      return list.map((owned) => ({ ...owned, ...getBlueprint(owned.blueprintCode) }));
    },

    async getQueue(playerId: string) {
      const repo = await deps.craftingRepo();
      const queue = await repo.getQueue(playerId);
      const completable = await repo.getCompletable(playerId);
      return { queue, completable: completable.length };
    },

    async start(playerId: string, blueprintCode: string, requestKey: string) {
      requireBlueprint(blueprintCode);
      const repo = await deps.craftingRepo();
      return repo.startCraft(playerId, blueprintCode, requestKey);
    },

    async complete(playerId: string, craftId: string) {
      const repo = await deps.craftingRepo();
      return repo.completeCraft(playerId, craftId);
    },
  };
}

export type CraftingService = ReturnType<typeof createCraftingService>;
