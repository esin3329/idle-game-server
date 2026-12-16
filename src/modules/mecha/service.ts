import type { PartsRepository, MechaConfigRepository } from '../../core/ports/mecha.port.js';
import type { EquipSlot, MechaConfig, PlayerPart } from '../../types.js';
import { getFrame, getWeapon, getCore, getModule } from '../../data/parts.js';
import { AppError, NotFoundError } from '../../shared/errors.js';
import type { CreateConfigInput, UpdateConfigInput } from './schemas.js';

export type PartSlot = 'frame' | 'weapon' | 'core' | 'module';

// ─── Pure domain helpers ───────────────────────────

const SLOT_LOOKUP: Record<PartSlot, (code: string) => unknown> = {
  frame: getFrame,
  weapon: getWeapon,
  core: getCore,
  module: getModule,
};

const SLOT_LABEL: Record<PartSlot, string> = {
  frame: '프레임',
  weapon: '무기',
  core: '코어',
  module: '모듈',
};

/** Resolve which slot a catalog part belongs to (null when the code is unknown). */
export function resolvePartType(partCode: string): PartSlot | null {
  if (getFrame(partCode)) return 'frame';
  if (getWeapon(partCode)) return 'weapon';
  if (getCore(partCode)) return 'core';
  if (getModule(partCode)) return 'module';
  return null;
}

/** Catalog data (with stats) for any part code. */
export function getPartData(partCode: string) {
  return getFrame(partCode) || getWeapon(partCode) || getCore(partCode) || getModule(partCode);
}

/** Throws 400 PART_NOT_FOUND unless `partCode` is a catalog part of exactly `slot` type. */
export function assertSlotPart(slot: PartSlot, partCode: string): void {
  if (!SLOT_LOOKUP[slot](partCode)) {
    throw new AppError(`존재하지 않는 ${SLOT_LABEL[slot]}: ${partCode}`, 400, 'PART_NOT_FOUND');
  }
}

/** Validates every slot that is present in a (partial) config payload. */
export function assertConfigSlots(input: Partial<Record<PartSlot, string | undefined>>): void {
  for (const slot of ['frame', 'weapon', 'core', 'module'] as const) {
    const code = input[slot];
    if (code !== undefined) assertSlotPart(slot, code);
  }
}

/** Computes the active config from a single getConfigs() result. */
export function pickActiveConfig(configs: MechaConfig[]): MechaConfig | null {
  return configs.find((config) => config.isActive === 1) ?? null;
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

export interface MechaServiceDeps {
  partsRepo: Resolver<PartsRepository>;
  configRepo: Resolver<MechaConfigRepository>;
}

export interface MechaService {
  getMyParts(playerId: string): Promise<{ inventory: PlayerPart[]; equipped: EquipSlot | null }>;
  equip(playerId: string, partCode: string): Promise<{ equipped: EquipSlot | null }>;
  upgrade(playerId: string, partCode: string): Promise<PlayerPart>;
  getPartDetails(playerId: string, typeFilter?: string): Promise<Array<PlayerPart & { stats: unknown }>>;
  listConfigs(playerId: string): Promise<{ configs: MechaConfig[]; active: MechaConfig | null }>;
  createConfig(playerId: string, input: CreateConfigInput): Promise<MechaConfig>;
  updateConfig(playerId: string, id: string, updates: UpdateConfigInput): Promise<MechaConfig>;
  activateConfig(playerId: string, id: string): Promise<MechaConfig>;
  deleteConfig(playerId: string, id: string): Promise<void>;
}

export function createMechaService(deps: MechaServiceDeps): MechaService {
  return {
    async getMyParts(playerId) {
      const repo = await deps.partsRepo();
      const inventory = await repo.getInventory(playerId);
      const equipped = await repo.getEquipped(playerId);
      return { inventory, equipped };
    },

    async equip(playerId, partCode) {
      const partType = resolvePartType(partCode);
      if (!partType) throw new AppError('존재하지 않는 파츠입니다.', 404, 'PART_NOT_FOUND');
      const repo = await deps.partsRepo();
      if (!(await repo.hasPart(playerId, partCode))) {
        throw new AppError('보유하지 않은 파츠입니다.', 400, 'PART_NOT_OWNED');
      }
      await repo.equipPart(playerId, partCode, partType);
      return { equipped: await repo.getEquipped(playerId) };
    },

    async upgrade(playerId, partCode) {
      const repo = await deps.partsRepo();
      if (!(await repo.hasPart(playerId, partCode))) {
        throw new AppError('보유하지 않은 파츠입니다.', 400, 'PART_NOT_OWNED');
      }
      return repo.upgradePart(playerId, partCode);
    },

    async getPartDetails(playerId, typeFilter) {
      const repo = await deps.partsRepo();
      let inventory = await repo.getInventory(playerId);
      if (typeFilter) inventory = inventory.filter((part) => part.partType === typeFilter);
      return inventory.map((part) => ({ ...part, stats: getPartData(part.partCode)?.stats || null }));
    },

    async listConfigs(playerId) {
      const repo = await deps.configRepo();
      const configs = await repo.getConfigs(playerId);
      return { configs, active: pickActiveConfig(configs) };
    },

    async createConfig(playerId, input) {
      assertConfigSlots(input);
      const repo = await deps.configRepo();
      return repo.createConfig(playerId, input.name, input.frame, input.weapon, input.core, input.module);
    },

    async updateConfig(playerId, id, updates) {
      assertConfigSlots(updates);
      const repo = await deps.configRepo();
      const config = await repo.updateConfig(id, playerId, updates);
      if (!config) throw new NotFoundError('구성');
      return config;
    },

    async activateConfig(playerId, id) {
      const repo = await deps.configRepo();
      const config = await repo.activateConfig(id, playerId);
      if (!config) throw new NotFoundError('구성');
      return config;
    },

    async deleteConfig(playerId, id) {
      const repo = await deps.configRepo();
      if (!(await repo.deleteConfig(id, playerId))) throw new NotFoundError('구성');
    },
  };
}
