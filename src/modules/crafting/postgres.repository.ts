/**
 * PostgreSQL 기반 제작(Crafting) 저장소
 */
import { eq, and, inArray, sql } from 'drizzle-orm';
import { getDb, withTransaction } from '../../core/db/postgres.js';
import {
  playerBlueprints, craftingQueue, itemLedger, partsInventory, walletBalances, currencyLedger, playerProfiles,
} from '../../db/postgres-schema.js';
import type { PlayerBlueprint, PartCrafting } from '../../types.js';
import type { CraftingRepository } from '../../core/ports/crafting.port.js';
import { AppError } from '../../shared/errors.js';
import { craftingCurrencyLedgerKey, craftingItemLedgerKey, craftingRequestKey } from '../../shared/crafting-ledger.js';
import { postgresTimestampToIso, toPostgresDate } from '../../db/postgres-timestamps.js';
import {
  assertCraftCompletable, assertCraftMaterials, assertPartNotOwned, getPartMaterials,
  requireBlueprint, requireBlueprintForResult, resolveLedgerUserId,
} from './service.js';

function rowToBp(row: typeof playerBlueprints.$inferSelect): PlayerBlueprint {
  return { id: row.id, playerId: row.playerId, blueprintCode: row.blueprintCode, acquiredAt: postgresTimestampToIso(row.acquiredAt) };
}

function rowToCraft(row: typeof craftingQueue.$inferSelect): PartCrafting {
  return {
    id: row.id, playerId: row.playerId, resultCode: row.resultCode,
    materials: row.materials, startedAt: postgresTimestampToIso(row.startedAt),
    completesAt: postgresTimestampToIso(row.completesAt),
    completed: row.completed as 0 | 1, createdAt: postgresTimestampToIso(row.createdAt),
  };
}

/** Looks up player_profiles.user_id for a player (null for legacy players without a profile row). */
async function findProfileUserId(playerId: string): Promise<string | null> {
  const rows = await getDb().select({ userId: playerProfiles.userId }).from(playerProfiles)
    .where(eq(playerProfiles.playerId, playerId))
    .limit(1);
  return rows[0]?.userId ?? null;
}

export const postgresCraftingRepo: CraftingRepository = {
  async getBlueprints(playerId: string): Promise<PlayerBlueprint[]> {
    const rows = await getDb().select().from(playerBlueprints).where(eq(playerBlueprints.playerId, playerId));
    return rows.map(rowToBp);
  },

  async hasBlueprint(playerId: string, blueprintCode: string): Promise<boolean> {
    const rows = await getDb().select({ id: playerBlueprints.id }).from(playerBlueprints)
      .where(and(eq(playerBlueprints.playerId, playerId), eq(playerBlueprints.blueprintCode, blueprintCode)))
      .limit(1);
    return rows.length > 0;
  },

  async grantBlueprint(playerId: string, blueprintCode: string): Promise<PlayerBlueprint> {
    return withTransaction(async () => {
      const db = getDb();
      const now = new Date();
      const id = crypto.randomUUID();
      const userId = await resolveLedgerUserId(playerId, findProfileUserId);
      await db.insert(playerBlueprints).values({ id, playerId, blueprintCode, acquiredAt: now });
      // 아이템 원장 기록 (user_id는 player_profiles 기준)
      await db.insert(itemLedger).values({
        id: crypto.randomUUID(), playerId, userId,
        itemType: 'blueprint', itemId: blueprintCode, quantity: 1,
        source: 'drop', referenceType: 'blueprint', referenceId: id,
        idempotencyKey: id, createdAt: now,
      });
      return { id, playerId, blueprintCode, acquiredAt: postgresTimestampToIso(now) };
    });
  },

  async getQueue(playerId: string): Promise<PartCrafting[]> {
    const rows = await getDb().select().from(craftingQueue).where(eq(craftingQueue.playerId, playerId));
    return rows.map(rowToCraft);
  },

  async startCraft(playerId: string, blueprintCode: string, requestKey: string): Promise<PartCrafting> {
    const bpData = requireBlueprint(blueprintCode);
    const idempotencyKey = craftingRequestKey(playerId, requestKey);

    // Joins the outer request/idempotency transaction when present (no nested SAVEPOINT).
    return withTransaction(async () => {
      const tx = getDb();
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`craft:${idempotencyKey}`}, 0))`);
      const existing = await tx.select().from(craftingQueue)
        .where(eq(craftingQueue.idempotencyKey, idempotencyKey))
        .limit(1);
      if (existing.length > 0) {
        if (existing[0].playerId !== playerId || existing[0].resultCode !== bpData.partCode) {
          throw new AppError('동일한 키가 다른 제작 요청에 사용되었습니다.', 409, 'IDEMPOTENCY_CONFLICT');
        }
        return rowToCraft(existing[0]);
      }

      const wallets = await tx.select().from(walletBalances)
        .where(eq(walletBalances.playerId, playerId))
        .limit(1)
        .for('update');
      if (wallets.length === 0) throw new AppError('지갑을 찾을 수 없습니다.', 404, 'WALLET_NOT_FOUND');
      const wallet = wallets[0];

      const blueprints = await tx.select({ id: playerBlueprints.id }).from(playerBlueprints)
        .where(and(eq(playerBlueprints.playerId, playerId), eq(playerBlueprints.blueprintCode, blueprintCode)))
        .limit(1)
        .for('update');
      if (blueprints.length === 0) throw new AppError('설계도를 보유하지 않았습니다.', 400, 'BLUEPRINT_NOT_OWNED');

      const outputPart = await tx.select({ id: partsInventory.id }).from(partsInventory)
        .where(and(eq(partsInventory.playerId, playerId), eq(partsInventory.partCode, bpData.partCode)))
        .limit(1)
        .for('update');
      assertPartNotOwned(outputPart.length > 0);

      const partCodes = getPartMaterials(bpData).map(([code]) => code);
      const partRows = partCodes.length > 0
        ? await tx.select().from(partsInventory)
            .where(and(eq(partsInventory.playerId, playerId), inArray(partsInventory.partCode, partCodes)))
            .for('update')
        : [];
      const partsByCode = new Map(partRows.map((part) => [part.partCode, part]));
      const { partMaterials, scrapCost } = assertCraftMaterials(bpData, partsByCode, wallet.scrap);

      const now = new Date();
      const id = crypto.randomUUID();
      const completesAt = new Date(now.getTime() + bpData.craftSeconds * 1000);
      const scrapAfter = wallet.scrap - scrapCost;
      if (scrapCost > 0) {
        await tx.update(walletBalances)
          .set({ scrap: scrapAfter, updatedAt: now })
          .where(eq(walletBalances.playerId, playerId));
        await tx.insert(currencyLedger).values({
          id: crypto.randomUUID(),
          playerId,
          userId: wallet.userId,
          currency: 'scrap',
          amount: -scrapCost,
          balanceAfter: scrapAfter,
          source: 'craft',
          reason: `${blueprintCode} 제작 비용`,
          referenceType: 'craft',
          referenceId: id,
          idempotencyKey: craftingCurrencyLedgerKey(idempotencyKey, 'scrap'),
          requestHash: '',
          createdAt: now,
        });
      }

      for (const [partCode] of partMaterials) {
        const part = partsByCode.get(partCode)!;
        await tx.delete(partsInventory).where(eq(partsInventory.id, part.id));
        await tx.insert(itemLedger).values({
          id: crypto.randomUUID(),
          playerId,
          userId: wallet.userId,
          itemType: 'part',
          itemId: partCode,
          quantity: -1,
          source: 'craft_consume',
          referenceType: 'craft',
          referenceId: id,
          idempotencyKey: craftingItemLedgerKey(idempotencyKey, partCode),
          createdAt: now,
        });
      }

      const materials = JSON.stringify(bpData.materials);
      await tx.insert(craftingQueue).values({
        id, playerId, resultCode: bpData.partCode, materials,
        startedAt: now, completesAt, completed: 0, createdAt: now, idempotencyKey,
      });
      return {
        id, playerId, resultCode: bpData.partCode, materials,
        startedAt: postgresTimestampToIso(now), completesAt: postgresTimestampToIso(completesAt),
        completed: 0, createdAt: postgresTimestampToIso(now),
      };
    });
  },

  async completeCraft(playerId: string, craftId: string): Promise<{ partId: string; partCode: string }> {
    return withTransaction(async () => {
      const tx = getDb();
      const rows = await tx.select().from(craftingQueue)
        .where(eq(craftingQueue.id, craftId))
        .limit(1)
        .for('update');
      const craft = rows[0];
      assertCraftCompletable(craft ? { ...craft, completesAt: toPostgresDate(craft.completesAt) } : undefined, playerId);

      const blueprint = requireBlueprintForResult(craft.resultCode);
      const existingPart = await tx.select({ id: partsInventory.id }).from(partsInventory)
        .where(and(eq(partsInventory.playerId, playerId), eq(partsInventory.partCode, craft.resultCode)))
        .limit(1)
        .for('update');
      assertPartNotOwned(existingPart.length > 0);
      const wallets = await tx.select({ userId: walletBalances.userId }).from(walletBalances)
        .where(eq(walletBalances.playerId, playerId))
        .limit(1);
      if (wallets.length === 0) throw new AppError('지갑을 찾을 수 없습니다.', 404, 'WALLET_NOT_FOUND');

      const now = new Date();
      const partId = crypto.randomUUID();
      await tx.insert(partsInventory).values({
        id: partId, playerId, partCode: craft.resultCode, partType: blueprint.partType,
        level: 1, equipped: 0, createdAt: now,
      });
      await tx.insert(itemLedger).values({
        id: crypto.randomUUID(),
        playerId,
        userId: wallets[0].userId,
        itemType: 'part',
        itemId: craft.resultCode,
        quantity: 1,
        source: 'craft',
        referenceType: 'craft',
        referenceId: craftId,
        idempotencyKey: craftingItemLedgerKey(craftId, craft.resultCode),
        createdAt: now,
      });
      await tx.update(craftingQueue)
        .set({ completed: 1 })
        .where(and(eq(craftingQueue.id, craftId), eq(craftingQueue.playerId, playerId), eq(craftingQueue.completed, 0)));

      return { partId, partCode: craft.resultCode };
    });
  },

  async getCompletable(playerId: string): Promise<PartCrafting[]> {
    const now = Date.now();
    const rows = await getDb().select().from(craftingQueue)
      .where(and(eq(craftingQueue.playerId, playerId), eq(craftingQueue.completed, 0)));
    return rows.filter((row) => toPostgresDate(row.completesAt).getTime() <= now).map(rowToCraft);
  },
};
