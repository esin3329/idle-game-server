/**
 * In-memory 파츠 / 메카 구성 저장소 (서비스 단위 테스트용 순수 구현)
 */
import type { PartsRepository, MechaConfigRepository } from '../../core/ports/mecha.port.js';
import type { EquipSlot, MechaConfig, PlayerPart } from '../../types.js';
import { registerMemoryReset } from '../../core/testing/memory-registry.js';
import { resolveLedgerUserId } from './service.js';

export interface MemoryItemLedgerEntry {
  playerId: string;
  userId: string;
  itemType: 'part';
  itemId: string;
  quantity: number;
  source: string;
  referenceId: string;
}

const parts = new Map<string, PlayerPart[]>();
const equips = new Map<string, EquipSlot>();
const configs = new Map<string, MechaConfig>();
/** playerId → userId (player_profiles equivalent) */
const profiles = new Map<string, string>();
const itemLedger: MemoryItemLedgerEntry[] = [];

export function resetMemoryMechaStores(): void {
  parts.clear();
  equips.clear();
  configs.clear();
  profiles.clear();
  itemLedger.length = 0;
}
registerMemoryReset('mecha', resetMemoryMechaStores);

/** Registers a player_profiles row for ledger user resolution. */
export function setMemoryPlayerProfile(playerId: string, userId: string): void {
  profiles.set(playerId, userId);
}

export function getMemoryMechaItemLedger(playerId?: string): MemoryItemLedgerEntry[] {
  return itemLedger.filter((entry) => playerId === undefined || entry.playerId === playerId);
}

function inventoryOf(playerId: string): PlayerPart[] {
  let list = parts.get(playerId);
  if (!list) {
    list = [];
    parts.set(playerId, list);
  }
  return list;
}

export const memoryPartsRepo: PartsRepository = {
  async getInventory(playerId) {
    return inventoryOf(playerId).map((part) => ({ ...part }));
  },

  async hasPart(playerId, partCode) {
    return inventoryOf(playerId).some((part) => part.partCode === partCode);
  },

  async grantPart(playerId, partCode, partType) {
    const part: PlayerPart = {
      id: crypto.randomUUID(), playerId, partCode,
      partType: partType as PlayerPart['partType'],
      level: 1, equipped: 0, createdAt: new Date().toISOString(),
    };
    const userId = await resolveLedgerUserId(playerId, async (id) => profiles.get(id) ?? null);
    inventoryOf(playerId).push(part);
    itemLedger.push({ playerId, userId, itemType: 'part', itemId: partCode, quantity: 1, source: 'grant', referenceId: part.id });
    return { ...part };
  },

  async equipPart(playerId, partCode, partType) {
    for (const part of inventoryOf(playerId)) {
      if (part.partType === partType) part.equipped = 0;
      if (part.partCode === partCode) part.equipped = 1;
    }
    const slot: EquipSlot = equips.get(playerId) ?? {
      id: playerId, playerId, frame: 'medium_frame', weapon: 'machine_gun',
      core: 'assault_core', module: 'power_module', updatedAt: '',
    };
    equips.set(playerId, { ...slot, [partType]: partCode, updatedAt: new Date().toISOString() });
  },

  async getEquipped(playerId) {
    const slot = equips.get(playerId);
    return slot ? { ...slot } : null;
  },

  async upgradePart(playerId, partCode) {
    const part = inventoryOf(playerId).find((entry) => entry.partCode === partCode);
    if (!part) throw new Error('Part not found');
    part.level += 1;
    return { ...part };
  },
};

export const memoryMechaConfigRepo: MechaConfigRepository = {
  async getConfigs(playerId) {
    return [...configs.values()].filter((config) => config.playerId === playerId).map((config) => ({ ...config }));
  },

  async createConfig(playerId, name, frame, weapon, core, module) {
    const now = new Date().toISOString();
    const config: MechaConfig = { id: crypto.randomUUID(), playerId, name, frame, weapon, core, module, isActive: 0, createdAt: now, updatedAt: now };
    configs.set(config.id, config);
    return { ...config };
  },

  async updateConfig(id, playerId, updates) {
    const config = configs.get(id);
    if (!config || config.playerId !== playerId) return null;
    const defined = Object.fromEntries(Object.entries(updates).filter(([, value]) => value !== undefined));
    const next: MechaConfig = { ...config, ...defined, updatedAt: new Date().toISOString() };
    configs.set(id, next);
    return { ...next };
  },

  async activateConfig(id, playerId) {
    const target = configs.get(id);
    if (!target || target.playerId !== playerId) return null;
    const now = new Date().toISOString();
    for (const config of configs.values()) {
      if (config.playerId === playerId) {
        config.isActive = config.id === id ? 1 : 0;
        config.updatedAt = now;
      }
    }
    return { ...target };
  },

  async deleteConfig(id, playerId) {
    const config = configs.get(id);
    if (!config || config.playerId !== playerId) return false;
    return configs.delete(id);
  },

  async getActiveConfig(playerId) {
    const active = [...configs.values()].find((config) => config.playerId === playerId && config.isActive === 1);
    return active ? { ...active } : null;
  },
};
