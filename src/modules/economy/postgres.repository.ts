/**
 * PostgreSQL 기반 Wallet 저장소
 *
 * wallet_balances + currency_ledger 를 PostgreSQL 트랜잭션으로 처리.
 * adjustBalance는 원자적 잔액 증감 + 원장 기록을 `withTransaction`으로 수행한다.
 * 이미 추적 중인 트랜잭션(예: claim/upgrade 서비스) 안에서는 중첩 SAVEPOINT 없이 합류한다.
 */
import { desc, eq, inArray, or, sql } from 'drizzle-orm';
import { getDb, withTransaction } from '../../core/db/postgres.js';
import { walletBalances, currencyLedger } from '../../db/postgres-schema.js';
import type { WalletRepository, BalanceResult, LedgerEntry, AdjustBalanceParams } from '../../core/ports/economy.port.js';
import { AppError } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { postgresTimestampToIso, toPostgresDate } from '../../db/postgres-timestamps.js';

type WalletRow = typeof walletBalances.$inferSelect;

function toBalanceResult(w: WalletRow): BalanceResult {
  return {
    playerId: w.playerId,
    currency: w.currency,
    balance: w.electricity,
    scrap: w.scrap,
    electricityPerSecond: w.electricityPerSecond,
    lastClaimedAt: postgresTimestampToIso(w.lastClaimedAt),
  };
}

const ownsWallet = (playerId: string) =>
  or(eq(walletBalances.playerId, playerId), eq(walletBalances.userId, playerId));

export const postgresWalletRepo: WalletRepository = {
  async getBalance(playerId: string): Promise<BalanceResult | null> {
    const db = getDb();
    const rows = await db.select().from(walletBalances).where(ownsWallet(playerId)).limit(1);
    return rows.length === 0 ? null : toBalanceResult(rows[0]);
  },

  async getBalances(playerIds: string[]): Promise<BalanceResult[]> {
    if (playerIds.length === 0) return [];
    const db = getDb();
    const rows = await db.select().from(walletBalances).where(inArray(walletBalances.playerId, playerIds));
    return rows.map(toBalanceResult);
  },

  async adjustBalance(params: AdjustBalanceParams): Promise<{ balanceAfter: number; success: boolean }> {
    const { playerId, amount, source, idempotencyKey, currency = 'electricity', reason = '', referenceType = '', referenceId = '' } = params;
    if (!idempotencyKey) throw new AppError('멱등성 키가 필요합니다.', 400, 'MISSING_IDEMPOTENCY_KEY');

    return withTransaction(async () => {
      const tx = getDb();
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${idempotencyKey}, 0))`);
      // 1. 멱등성 검사
      const existing = await tx.select().from(currencyLedger)
        .where(eq(currencyLedger.idempotencyKey, idempotencyKey))
        .limit(1);
      if (existing.length > 0) {
        const entry = existing[0];
        if ((entry.playerId !== playerId && entry.userId !== playerId)
          || entry.amount !== amount || entry.currency !== currency || entry.source !== source
          || entry.reason !== reason || entry.referenceType !== referenceType || entry.referenceId !== referenceId) {
          throw new AppError('동일한 키가 다른 재화 요청에 사용되었습니다.', 409, 'IDEMPOTENCY_CONFLICT');
        }
        return { balanceAfter: entry.balanceAfter, success: false };
      }

      // 2. 현재 잔액 조회 (행 잠금)
      const rows = await tx.select().from(walletBalances).where(ownsWallet(playerId)).limit(1).for('update');
      if (rows.length === 0) {
        throw new AppError('지갑을 찾을 수 없습니다.', 404, 'WALLET_NOT_FOUND');
      }

      const wallet = rows[0];
      const currentBalance = currency === 'scrap' ? wallet.scrap : wallet.electricity;
      const balanceAfter = currentBalance + amount;

      if (balanceAfter < 0) {
        throw new AppError('잔액이 부족합니다.', 400, 'INSUFFICIENT_BALANCE');
      }

      // 3. 잔액 갱신
      const setData: Record<string, unknown> = { updatedAt: new Date() };
      if (currency === 'scrap') {
        setData.scrap = balanceAfter;
      } else {
        setData.electricity = balanceAfter;
        setData.balance = balanceAfter;
      }
      await tx.update(walletBalances).set(setData).where(ownsWallet(playerId));

      // 4. 원장 기록
      await tx.insert(currencyLedger).values({
        id: crypto.randomUUID(),
        playerId: wallet.playerId,
        userId: wallet.userId,
        currency,
        amount,
        balanceAfter,
        source,
        reason,
        referenceType,
        referenceId,
        idempotencyKey,
        requestHash: '',
        createdAt: new Date(),
      });

      logger.info({ playerId, amount, balanceAfter, source, event: 'balance_adjust' }, 'Balance adjusted');
      return { balanceAfter, success: true };
    });
  },

  async updateEps(playerId: string, newEps: number): Promise<void> {
    const db = getDb();
    await db.update(walletBalances)
      .set({ electricityPerSecond: newEps, updatedAt: new Date() })
      .where(ownsWallet(playerId));
  },

  async updateLastClaimedAt(playerId: string, claimedAt: string): Promise<void> {
    const db = getDb();
    await db.update(walletBalances)
      .set({ lastClaimedAt: toPostgresDate(claimedAt), updatedAt: new Date() })
      .where(ownsWallet(playerId));
  },

  async getLedger(playerId: string, limit = 50): Promise<LedgerEntry[]> {
    const db = getDb();
    const rows = await db.select().from(currencyLedger)
      .where(eq(currencyLedger.playerId, playerId))
      .orderBy(desc(currencyLedger.createdAt), desc(currencyLedger.id))
      .limit(limit);
    return rows.map((r) => ({
      id: r.id,
      playerId: r.playerId,
      currency: r.currency,
      amount: r.amount,
      balanceAfter: r.balanceAfter,
      source: r.source,
      createdAt: postgresTimestampToIso(r.createdAt),
    }));
  },
};
