/**
 * Pure in-memory Parts / MechaConfig repositories backed by the shared memory database.
 */
import type { PartsRepository, MechaConfigRepository } from '../../core/ports/mecha.port.js';
import type { EquipSlot, MechaConfig, PlayerPart } from '../../types.js';
import {
  findProfileUserId, setMemoryProfilePlayerId, sharedMemoryDatabase,
} from '../../core/memory/database.js';
import { resolveLedgerUserId } from './service.js';

export interface MemoryMechaItemLedgerEntry {
  playerId: string;
  userId: string;
  itemType: 'part';
  itemId: string;
  quantity: number;
  source: string;
  referenceId: string;
}

export function resetMemoryMechaStores(): void {
  sharedMemoryDatabase.parts.clear();
  sharedMemoryDatabase.equips.clear();
  sharedMemoryDatabase.configs.clear();
}

/** Registers a player_profiles row for ledger user resolution. */
export function setMemoryPlayerProfile(playerId: string, userId: string): void {
  setMemoryProfilePlayerId(sharedMemoryDatabase, playerId, userId);
}

export function getMemoryMechaItemLedger(playerId?: string): MemoryMechaItemLedgerEntry[] {
  return sharedMemoryDatabase.itemLedger
    .filter((entry) => entry.source === 'grant' && (playerId === undefined || entry.playerId === playerId))
    .map((entry) => ({
      playerId: entry.playerId, userId: entry.userId, itemType: 'part' as const,
      itemId: entry.itemId, quantity: entry.quantity, source: entry.source, referenceId: entry.referenceId,
    }));
}

function partsOf(playerId: string): PlayerPart[] {
  return [...sharedMemoryDatabase.parts.values()].filter((part) => part.playerId === playerId);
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

function getDefaultEquip(playerId: string): EquipSlot {
  return {
    id: playerId, playerId, frame: 'medium_frame', weapon: 'machine_gun',
    core: 'assault_core', module: 'power_module', updatedAt: new Date().toISOString(),
  };
}

export const memoryPartsRepo: PartsRepository = {
  async getInventory(playerId) {
    return partsOf(playerId).map((part) => ({ ...part }));
  },

  async hasPart(playerId, partCode) {
    return partsOf(playerId).some((part) => part.partCode === partCode);
  },

  async grantPart(playerId, partCode, partType) {
    const part: PlayerPart = {
      id: crypto.randomUUID(), playerId, partCode,
      partType: partType as PlayerPart['partType'],
      level: 1, equipped: 0, createdAt: new Date().toISOString(),
    };
    const userId = await ledgerUserId(playerId);
    sharedMemoryDatabase.parts.set(part.id, part);
    recordItem(playerId, userId, 'part', partCode, 1, 'grant', 'part', part.id, part.id);
    return { ...part };
  },

  async equipPart(playerId, partCode, partType) {
    for (const part of sharedMemoryDatabase.parts.values()) {
      if (part.playerId === playerId && part.partType === partType) part.equipped = 0;
      if (part.playerId === playerId && part.partCode === partCode) part.equipped = 1;
    }
    const slot = sharedMemoryDatabase.equips.get(playerId) ?? getDefaultEquip(playerId);
    const updated: EquipSlot = {
      ...slot,
      [partType]: partCode,
      updatedAt: new Date().toISOString(),
    } as EquipSlot;
    sharedMemoryDatabase.equips.set(playerId, updated);
  },

  async getEquipped(playerId) {
    const slot = sharedMemoryDatabase.equips.get(playerId);
    return slot ? { ...slot } : null;
  },

  async upgradePart(playerId, partCode) {
    const part = partsOf(playerId).find((entry) => entry.partCode === partCode);
    if (!part) throw new Error('Part not found');
    part.level += 1;
    return { ...part };
  },
};

export const memoryMechaConfigRepo: MechaConfigRepository = {
  async getConfigs(playerId) {
    return [...sharedMemoryDatabase.configs.values()]
      .filter((config) => config.playerId === playerId)
      .map((config) => ({ ...config }));
  },

  async createConfig(playerId, name, frame, weapon, core, module) {
    const now = new Date().toISOString();
    const config: MechaConfig = {
      id: crypto.randomUUID(), playerId, name, frame, weapon, core, module,
      isActive: 0, createdAt: now, updatedAt: now,
    };
    sharedMemoryDatabase.configs.set(config.id, config);
    return { ...config };
  },

  async updateConfig(id, playerId, updates) {
    const config = sharedMemoryDatabase.configs.get(id);
    if (!config || config.playerId !== playerId) return null;
    const defined = Object.fromEntries(Object.entries(updates).filter(([, value]) => value !== undefined));
    const next: MechaConfig = { ...config, ...defined, updatedAt: new Date().toISOString() };
    sharedMemoryDatabase.configs.set(id, next);
    return { ...next };
  },

  async activateConfig(id, playerId) {
    const target = sharedMemoryDatabase.configs.get(id);
    if (!target || target.playerId !== playerId) return null;
    const now = new Date().toISOString();
    for (const config of sharedMemoryDatabase.configs.values()) {
      if (config.playerId === playerId) {
        config.isActive = config.id === id ? 1 : 0;
        config.updatedAt = now;
      }
    }
    return { ...target };
  },

  async deleteConfig(id, playerId) {
    const config = sharedMemoryDatabase.configs.get(id);
    if (!config || config.playerId !== playerId) return false;
    return sharedMemoryDatabase.configs.delete(id);
  },

  async getActiveConfig(playerId) {
    const active = [...sharedMemoryDatabase.configs.values()]
      .find((config) => config.playerId === playerId && config.isActive === 1);
    return active ? { ...active } : null;
  },
};
