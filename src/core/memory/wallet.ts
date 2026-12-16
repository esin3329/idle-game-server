/**
 * Shared in-memory wallet / currency-ledger operations.
 *
 * Kept in core so economy, admin grants, research, crafting, and battle rewards all
 * mutate the same wallet and ledger tables with the same idempotency and ordering rules.
 */
import type { WalletBalance, CurrencyLedger } from '../../types.js';
import type {
  AdjustBalanceParams, BalanceResult, LedgerEntry, WalletBalance as WalletBalanceInput,
} from '../ports/economy.port.js';
import { AppError } from '../../shared/errors.js';
import { findWalletRecord, type MemoryDatabase } from './database.js';

export { findWalletRecord } from './database.js';

export function toBalanceResult(wallet: WalletBalance): BalanceResult {
  return {
    playerId: wallet.playerId,
    currency: wallet.currency,
    balance: wallet.electricity,
    scrap: wallet.scrap,
    electricityPerSecond: wallet.electricityPerSecond,
    lastClaimedAt: wallet.lastClaimedAt,
  };
}

export function createWalletRecord(wallet: WalletBalanceInput): WalletBalance {
  return {
    ...wallet,
    currency: wallet.currency ?? 'electricity',
    scrap: wallet.scrap ?? 0,
    balance: wallet.balance ?? wallet.electricity,
  };
}

export function memoryCreateWallet(db: MemoryDatabase, wallet: WalletBalanceInput): WalletBalance {
  const stored = createWalletRecord(wallet);
  db.wallets.set(stored.id, stored);
  return { ...stored };
}

/** Creates a minimal wallet when battle rewards or test helpers refer to a player without one. */
export function ensureMemoryWallet(
  db: MemoryDatabase,
  playerId: string,
  overrides: { userId?: string; electricity?: number; electricityPerSecond?: number; scrap?: number } = {},
): WalletBalance {
  const existing = findWalletRecord(db, playerId);
  if (existing) return existing;
  const now = new Date().toISOString();
  const wallet: WalletBalance = {
    id: crypto.randomUUID(),
    playerId,
    userId: overrides.userId ?? playerId,
    currency: 'electricity',
    electricity: overrides.electricity ?? 0,
    electricityPerSecond: overrides.electricityPerSecond ?? 1,
    scrap: overrides.scrap ?? 0,
    balance: overrides.electricity ?? 0,
    lastClaimedAt: now,
    createdAt: now,
    updatedAt: now,
  };
  db.wallets.set(wallet.id, wallet);
  return wallet;
}

export function memoryGetBalance(db: MemoryDatabase, playerId: string): BalanceResult | null {
  const wallet = findWalletRecord(db, playerId);
  return wallet ? toBalanceResult(wallet) : null;
}

export function memoryGetBalances(db: MemoryDatabase, playerIds: string[]): BalanceResult[] {
  const requested = new Set(playerIds);
  return [...db.wallets.values()]
    .filter((wallet) => requested.has(wallet.playerId))
    .map(toBalanceResult);
}

export function memoryAdjustBalance(
  db: MemoryDatabase,
  params: AdjustBalanceParams,
  now: () => Date = () => new Date(),
): { balanceAfter: number; success: boolean } {
  const { playerId, amount, source, idempotencyKey, currency = 'electricity', reason = '', referenceType = '', referenceId = '' } = params;
  if (!idempotencyKey) throw new AppError('멱등성 키가 필요합니다.', 400, 'MISSING_IDEMPOTENCY_KEY');

  const existing = db.currencyLedger.find((entry) => entry.idempotencyKey === idempotencyKey);
  if (existing) {
    const sameRequest = (existing.playerId === playerId || existing.userId === playerId)
      && existing.amount === amount && existing.currency === currency && existing.source === source
      && existing.reason === reason && existing.referenceType === referenceType && existing.referenceId === referenceId;
    if (!sameRequest) throw new AppError('동일한 키가 다른 재화 요청에 사용되었습니다.', 409, 'IDEMPOTENCY_CONFLICT');
    return { balanceAfter: existing.balanceAfter, success: false };
  }

  const wallet = findWalletRecord(db, playerId);
  if (!wallet) throw new AppError('지갑을 찾을 수 없습니다.', 404, 'WALLET_NOT_FOUND');

  const currentBalance = currency === 'scrap' ? wallet.scrap : wallet.electricity;
  const balanceAfter = currentBalance + amount;
  if (balanceAfter < 0) throw new AppError('잔액이 부족합니다.', 400, 'INSUFFICIENT_BALANCE');

  const timestamp = now().toISOString();
  if (currency === 'scrap') {
    wallet.scrap = balanceAfter;
  } else {
    wallet.electricity = balanceAfter;
    wallet.balance = balanceAfter;
  }
  wallet.updatedAt = timestamp;

  const entry: CurrencyLedger = {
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
    createdAt: timestamp,
  };
  db.currencyLedger.push(entry);
  return { balanceAfter, success: true };
}

export function memoryUpdateEps(db: MemoryDatabase, playerId: string, newEps: number, now: () => Date = () => new Date()): void {
  const wallet = findWalletRecord(db, playerId);
  if (!wallet) return;
  wallet.electricityPerSecond = newEps;
  wallet.updatedAt = now().toISOString();
}

export function memoryUpdateLastClaimedAt(db: MemoryDatabase, playerId: string, claimedAt: string, now: () => Date = () => new Date()): void {
  const wallet = findWalletRecord(db, playerId);
  if (!wallet) return;
  wallet.lastClaimedAt = claimedAt;
  wallet.updatedAt = now().toISOString();
}

export function memoryGetLedger(db: MemoryDatabase, playerId: string, limit = 50): LedgerEntry[] {
  return db.currencyLedger
    .filter((entry) => entry.playerId === playerId)
    .sort((a, b) => (a.createdAt === b.createdAt ? b.id.localeCompare(a.id) : b.createdAt.localeCompare(a.createdAt)))
    .slice(0, limit)
    .map((entry) => ({
      id: entry.id,
      playerId: entry.playerId,
      currency: entry.currency,
      amount: entry.amount,
      balanceAfter: entry.balanceAfter,
      source: entry.source,
      createdAt: entry.createdAt,
    }));
}
