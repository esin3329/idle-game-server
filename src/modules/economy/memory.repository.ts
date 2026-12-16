/**
 * Pure in-memory Wallet repository backed by the shared memory database tables.
 *
 * `createMemoryWalletRepository()` without a database creates isolated state for DI tests.
 * The default `memoryWalletRepo` uses `sharedMemoryDatabase` so every module shares one wallet
 * and currency ledger.
 */
import type { CurrencyLedger } from '../../types.js';
import type { WalletRepository, BalanceResult, LedgerEntry, AdjustBalanceParams } from '../../core/ports/economy.port.js';
import { createMemoryDatabase, sharedMemoryDatabase, type MemoryDatabase } from '../../core/memory/database.js';
import {
  createWalletRecord, memoryAdjustBalance, memoryGetBalance, memoryGetBalances,
  memoryGetLedger, memoryUpdateEps, memoryUpdateLastClaimedAt,
} from '../../core/memory/wallet.js';

export interface MemoryWalletRepository extends WalletRepository {
  /** Seed/create a wallet row (used by the memory player repository on player creation). */
  createWallet(wallet: import('../../core/ports/economy.port.js').WalletBalance): Promise<import('../../types.js').WalletBalance>;
  /** Raw ledger rows in insertion order (test inspection). */
  listLedgerRows(): CurrencyLedger[];
  reset(): void;
}

export interface MemoryWalletRepositoryOptions {
  /** Clock used for ledger `createdAt` (defaults to `new Date()`). */
  now?: () => Date;
  /** Shared database to operate on; omitted creates isolated state. */
  database?: MemoryDatabase;
}

function createWalletRepository(db: MemoryDatabase, now: () => Date): MemoryWalletRepository {
  return {
    async createWallet(wallet) {
      const stored = createWalletRecord(wallet);
      db.wallets.set(stored.id, stored);
      return { ...stored };
    },

    listLedgerRows() {
      return db.currencyLedger.map((entry) => ({ ...entry }));
    },

    reset() {
      db.wallets.clear();
      db.currencyLedger.length = 0;
    },

    async getBalance(playerId): Promise<BalanceResult | null> {
      return memoryGetBalance(db, playerId);
    },

    async getBalances(playerIds) {
      return memoryGetBalances(db, playerIds);
    },

    async adjustBalance(params: AdjustBalanceParams) {
      return memoryAdjustBalance(db, params, now);
    },

    async updateEps(playerId, newEps) {
      memoryUpdateEps(db, playerId, newEps, now);
    },

    async updateLastClaimedAt(playerId, claimedAt) {
      memoryUpdateLastClaimedAt(db, playerId, claimedAt, now);
    },

    async getLedger(playerId, limit = 50): Promise<LedgerEntry[]> {
      return memoryGetLedger(db, playerId, limit);
    },
  };
}

export function createMemoryWalletRepository(options: MemoryWalletRepositoryOptions = {}): MemoryWalletRepository {
  return createWalletRepository(options.database ?? createMemoryDatabase(), options.now ?? (() => new Date()));
}

/** Default process-wide memory wallet store (reset via `resetAllMemoryStores()`). */
export const memoryWalletRepo: MemoryWalletRepository = createWalletRepository(sharedMemoryDatabase, () => new Date());

export function resetMemoryWalletStores(): void {
  sharedMemoryDatabase.wallets.clear();
  sharedMemoryDatabase.currencyLedger.length = 0;
}
