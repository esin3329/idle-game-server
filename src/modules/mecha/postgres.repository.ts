/**
 * PostgreSQL 기반 파츠 / 메카 구성 저장소
 */
import { eq, and, sql } from 'drizzle-orm';
import { getDb, withTransaction } from '../../core/db/postgres.js';
import { partsInventory, equipSlots, mechaConfigs, itemLedger, playerProfiles } from '../../db/postgres-schema.js';
import type { PlayerPart, EquipSlot, MechaConfig } from '../../types.js';
import type { PartsRepository, MechaConfigRepository } from '../../core/ports/mecha.port.js';
import { postgresTimestampToIso } from '../../db/postgres-timestamps.js';
import { resolveLedgerUserId } from './service.js';

function rowToPart(row: typeof partsInventory.$inferSelect): PlayerPart {
  return {
    id: row.id, playerId: row.playerId,
    partCode: row.partCode, partType: row.partType as PlayerPart['partType'],
    level: row.level, equipped: row.equipped as 0 | 1,
    createdAt: postgresTimestampToIso(row.createdAt),
  };
}

function rowToEquip(row: typeof equipSlots.$inferSelect): EquipSlot {
  return {
    id: row.id, playerId: row.playerId, frame: row.frame, weapon: row.weapon,
    core: row.core, module: row.module,
    updatedAt: postgresTimestampToIso(row.updatedAt),
  };
}

/** Looks up player_profiles.user_id for a player (null for legacy players without a profile row). */
export async function findProfileUserId(playerId: string): Promise<string | null> {
  const rows = await getDb().select({ userId: playerProfiles.userId }).from(playerProfiles)
    .where(eq(playerProfiles.playerId, playerId))
    .limit(1);
  return rows[0]?.userId ?? null;
}

export const postgresPartsRepo: PartsRepository = {
  async getInventory(playerId: string): Promise<PlayerPart[]> {
    const rows = await getDb().select().from(partsInventory)
      .where(eq(partsInventory.playerId, playerId));
    return rows.map(rowToPart);
  },

  async hasPart(playerId: string, partCode: string): Promise<boolean> {
    const rows = await getDb().select({ id: partsInventory.id }).from(partsInventory)
      .where(and(eq(partsInventory.playerId, playerId), eq(partsInventory.partCode, partCode)))
      .limit(1);
    return rows.length > 0;
  },

  async grantPart(playerId: string, partCode: string, partType: string): Promise<PlayerPart> {
    return withTransaction(async () => {
      const db = getDb();
      const now = new Date();
      const id = crypto.randomUUID();
      const userId = await resolveLedgerUserId(playerId, findProfileUserId);
      await db.insert(partsInventory).values({
        id, playerId, partCode, partType,
        level: 1, equipped: 0, createdAt: now,
      });
      // 아이템 원장 기록 (user_id는 player_profiles 기준)
      await db.insert(itemLedger).values({
        id: crypto.randomUUID(), playerId, userId,
        itemType: 'part', itemId: partCode, quantity: 1,
        source: 'grant', referenceType: 'part', referenceId: id,
        idempotencyKey: id, createdAt: now,
      });
      return { id, playerId, partCode, partType: partType as PlayerPart['partType'], level: 1, equipped: 0, createdAt: postgresTimestampToIso(now) };
    });
  },

  async equipPart(playerId: string, partCode: string, partType: string): Promise<void> {
    await withTransaction(async () => {
      const db = getDb();
      // 같은 타입 기존 장착 해제
      await db.update(partsInventory)
        .set({ equipped: 0 })
        .where(and(eq(partsInventory.playerId, playerId), eq(partsInventory.partType, partType)));

      // 새 파츠 장착
      await db.update(partsInventory)
        .set({ equipped: 1 })
        .where(and(eq(partsInventory.playerId, playerId), eq(partsInventory.partCode, partCode)));

      // equip_slots 갱신
      const now = new Date();
      const existing = await db.select({ playerId: equipSlots.playerId }).from(equipSlots)
        .where(eq(equipSlots.playerId, playerId)).limit(1);

      const updateData: Record<string, unknown> = { updatedAt: now };
      updateData[partType] = partCode;

      if (existing.length > 0) {
        await db.update(equipSlots).set(updateData).where(eq(equipSlots.playerId, playerId));
      } else {
        await db.insert(equipSlots).values({
          id: playerId, playerId, frame: 'medium_frame', weapon: 'machine_gun',
          core: 'assault_core', module: 'power_module',
          ...updateData, updatedAt: now,
        } as typeof equipSlots.$inferInsert);
      }
    });
  },

  async getEquipped(playerId: string): Promise<EquipSlot | null> {
    const rows = await getDb().select().from(equipSlots).where(eq(equipSlots.playerId, playerId)).limit(1);
    return rows.length > 0 ? rowToEquip(rows[0]) : null;
  },

  async upgradePart(playerId: string, partCode: string): Promise<PlayerPart> {
    const db = getDb();
    const rows = await db.select().from(partsInventory)
      .where(and(eq(partsInventory.playerId, playerId), eq(partsInventory.partCode, partCode)))
      .limit(1);
    if (rows.length === 0) throw new Error('Part not found');
    const updated = await db.update(partsInventory)
      .set({ level: sql`${partsInventory.level} + 1` })
      .where(eq(partsInventory.id, rows[0].id)).returning();
    return rowToPart(updated[0]);
  },
};

// ─── MechaConfigRepository ─────────────────────────

function rowToConfig(row: typeof mechaConfigs.$inferSelect): MechaConfig {
  return {
    id: row.id, playerId: row.playerId, name: row.name,
    frame: row.frame, weapon: row.weapon, core: row.core, module: row.module,
    isActive: row.isActive as 0 | 1,
    createdAt: postgresTimestampToIso(row.createdAt),
    updatedAt: postgresTimestampToIso(row.updatedAt),
  };
}

export const postgresMechaConfigRepo: MechaConfigRepository = {
  async getConfigs(playerId: string): Promise<MechaConfig[]> {
    const rows = await getDb().select().from(mechaConfigs).where(eq(mechaConfigs.playerId, playerId));
    return rows.map(rowToConfig);
  },

  async createConfig(playerId: string, name: string, frame: string, weapon: string, core: string, module: string): Promise<MechaConfig> {
    const now = new Date();
    const id = crypto.randomUUID();
    await getDb().insert(mechaConfigs).values({ id, playerId, name, frame, weapon, core, module, isActive: 0, createdAt: now, updatedAt: now });
    return { id, playerId, name, frame, weapon, core, module, isActive: 0, createdAt: postgresTimestampToIso(now), updatedAt: postgresTimestampToIso(now) };
  },

  async updateConfig(id: string, playerId: string, updates: Partial<Omit<MechaConfig, 'id' | 'playerId' | 'createdAt'>>): Promise<MechaConfig | null> {
    const db = getDb();
    const ownerFilter = and(eq(mechaConfigs.id, id), eq(mechaConfigs.playerId, playerId));
    const setData: Record<string, unknown> = { updatedAt: new Date() };
    if (updates.name !== undefined) setData.name = updates.name;
    if (updates.frame !== undefined) setData.frame = updates.frame;
    if (updates.weapon !== undefined) setData.weapon = updates.weapon;
    if (updates.core !== undefined) setData.core = updates.core;
    if (updates.module !== undefined) setData.module = updates.module;
    if (updates.isActive !== undefined) setData.isActive = updates.isActive;
    const updated = await db.update(mechaConfigs).set(setData).where(ownerFilter).returning();
    return updated.length > 0 ? rowToConfig(updated[0]) : null;
  },

  async activateConfig(id: string, playerId: string): Promise<MechaConfig | null> {
    return withTransaction(async () => {
      const db = getDb();
      // Serialize activations per player: locking only the target row deadlocks when two
      // concurrent activations each bulk-deactivate the other's locked row.
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'mecha-config:' + playerId}, 0))`);
      const target = await db.select({ playerId: mechaConfigs.playerId }).from(mechaConfigs)
        .where(eq(mechaConfigs.id, id)).limit(1).for('update');
      if (target.length === 0 || target[0].playerId !== playerId) return null;
      const now = new Date();
      // 전체 비활성화 후 대상 활성화
      await db.update(mechaConfigs).set({ isActive: 0, updatedAt: now }).where(eq(mechaConfigs.playerId, playerId));
      const updated = await db.update(mechaConfigs).set({ isActive: 1, updatedAt: now })
        .where(and(eq(mechaConfigs.id, id), eq(mechaConfigs.playerId, playerId))).returning();
      return updated.length > 0 ? rowToConfig(updated[0]) : null;
    });
  },

  async deleteConfig(id: string, playerId: string): Promise<boolean> {
    const deleted = await getDb().delete(mechaConfigs)
      .where(and(eq(mechaConfigs.id, id), eq(mechaConfigs.playerId, playerId)))
      .returning({ id: mechaConfigs.id });
    return deleted.length > 0;
  },

  async getActiveConfig(playerId: string): Promise<MechaConfig | null> {
    const rows = await getDb().select().from(mechaConfigs)
      .where(and(eq(mechaConfigs.playerId, playerId), eq(mechaConfigs.isActive, 1))).limit(1);
    return rows.length > 0 ? rowToConfig(rows[0]) : null;
  },
};
