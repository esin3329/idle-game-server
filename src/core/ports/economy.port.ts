export interface WalletBalance {
  id: string;
  playerId: string;
  userId: string;
  currency?: string;
  electricity: number;
  electricityPerSecond: number;
  scrap?: number;
  balance: number;
  lastClaimedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface BalanceResult {
  playerId: string;
  currency: string;
  balance: number;
  scrap: number;
  electricityPerSecond: number;
  lastClaimedAt: string;
}

export interface LedgerEntry {
  id: string;
  playerId: string;
  currency: string;
  amount: number;
  balanceAfter: number;
  source: string;
  createdAt: string;
}

export interface AdjustBalanceParams {
  playerId: string;
  amount: number;
  source: string;
  idempotencyKey: string;
  currency?: string;
  reason?: string;
  referenceType?: string;
  referenceId?: string;
}

export interface WalletRepository {
  getBalance(playerId: string): Promise<BalanceResult | null>;
  getBalances(playerIds: string[]): Promise<BalanceResult[]>;
  adjustBalance(params: AdjustBalanceParams): Promise<{ balanceAfter: number; success: boolean }>;
  updateEps(playerId: string, newEps: number): Promise<void>;
  updateLastClaimedAt(playerId: string, claimedAt: string): Promise<void>;
  getLedger(playerId: string, limit?: number): Promise<LedgerEntry[]>;
}

/** Runs `fn` atomically (Postgres: `withTransaction`; JSON/memory: direct call). */
export type TransactionRunner = <T>(fn: () => Promise<T>) => Promise<T>;
