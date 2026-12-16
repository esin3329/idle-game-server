/**
 * PostgreSQL 기반 연구 저장소
 */
import { eq, and, inArray, sql } from 'drizzle-orm';
import { getDb, withTransaction } from '../../core/db/postgres.js';
import { playerResearch, walletBalances, currencyLedger } from '../../db/postgres-schema.js';
import type { PlayerResearch } from '../../types.js';
import type { ResearchRepository } from '../../core/ports/research.port.js';
import { AppError } from '../../shared/errors.js';
import { researchLedgerKey } from '../../shared/research-ledger.js';
import { postgresTimestampToIso } from '../../db/postgres-timestamps.js';
import { applyResearchCost, planResearchLevelUp, requireResearchNode } from './service.js';

function rowToResearch(row: typeof playerResearch.$inferSelect): PlayerResearch {
  return {
    id: row.id, playerId: row.playerId, code: row.code,
    level: row.level, completed: row.completed as 0 | 1,
    createdAt: postgresTimestampToIso(row.createdAt),
    updatedAt: postgresTimestampToIso(row.updatedAt),
  };
}

export const postgresResearchRepo: ResearchRepository = {
  async getAll(playerId: string): Promise<PlayerResearch[]> {
    const rows = await getDb().select().from(playerResearch).where(eq(playerResearch.playerId, playerId));
    return rows.map(rowToResearch);
  },

  async get(playerId: string, code: string): Promise<PlayerResearch | null> {
    const rows = await getDb().select().from(playerResearch)
      .where(and(eq(playerResearch.playerId, playerId), eq(playerResearch.code, code)))
      .limit(1);
    return rows.length > 0 ? rowToResearch(rows[0]) : null;
  },

  async levelUp(playerId: string, code: string, requestKey: string) {
    const node = requireResearchNode(code);

    // Joins the outer request/idempotency transaction when present (no nested SAVEPOINT).
    return withTransaction(async () => {
      const tx = getDb();
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`research:${playerId}:${code}`}, 0))`);
      const wallets = await tx.select().from(walletBalances)
        .where(eq(walletBalances.playerId, playerId))
        .limit(1)
        .for('update');
      if (wallets.length === 0) throw new AppError('지갑을 찾을 수 없습니다.', 404, 'WALLET_NOT_FOUND');
      const wallet = wallets[0];

      const allResearch = await tx.select().from(playerResearch).where(eq(playerResearch.playerId, playerId));
      const plan = planResearchLevelUp(node, allResearch);
      const ledgerKeys = plan.currencies.map((currency) => researchLedgerKey(playerId, requestKey, code, currency));
      if (ledgerKeys.length > 0) {
        const previousEntries = await tx.select({ id: currencyLedger.id }).from(currencyLedger)
          .where(inArray(currencyLedger.idempotencyKey, ledgerKeys));
        if (previousEntries.length > 0) throw new AppError('연구 비용 요청이 이미 처리되었습니다.', 409, 'IDEMPOTENCY_CONFLICT');
      }

      const { electricity, scrap } = applyResearchCost({ electricity: wallet.electricity, scrap: wallet.scrap }, plan);

      const now = new Date();
      await tx.update(walletBalances)
        .set({ electricity, balance: electricity, scrap, updatedAt: now })
        .where(eq(walletBalances.playerId, playerId));

      for (let index = 0; index < plan.currencies.length; index += 1) {
        const currency = plan.currencies[index];
        await tx.insert(currencyLedger).values({
          id: crypto.randomUUID(),
          playerId,
          userId: wallet.userId,
          currency,
          amount: -plan.cost[currency]!,
          balanceAfter: currency === 'electricity' ? electricity : scrap,
          source: 'research',
          reason: `${node.name} Lv.${plan.nextLevel}`,
          referenceType: 'research',
          referenceId: code,
          idempotencyKey: ledgerKeys[index],
          requestHash: '',
          createdAt: now,
        });
      }

      const record = allResearch.find((item) => item.code === code);
      const nowIso = postgresTimestampToIso(now);
      let research: PlayerResearch;
      if (record) {
        research = { ...rowToResearch(record), level: plan.nextLevel, completed: plan.completed, updatedAt: nowIso };
        await tx.update(playerResearch)
          .set({ level: plan.nextLevel, completed: plan.completed, updatedAt: now })
          .where(eq(playerResearch.id, record.id));
      } else {
        research = {
          id: crypto.randomUUID(), playerId, code, level: plan.nextLevel,
          completed: plan.completed, createdAt: nowIso, updatedAt: nowIso,
        };
        await tx.insert(playerResearch).values({
          id: research.id, playerId, code, level: plan.nextLevel,
          completed: plan.completed, createdAt: now, updatedAt: now,
        });
      }

      return { research, cost: plan.cost };
    });
  },

  async reset(playerId: string): Promise<void> {
    await getDb().delete(playerResearch).where(eq(playerResearch.playerId, playerId));
  },
};
