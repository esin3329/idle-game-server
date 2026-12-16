/**
 * Economy(지갑) 서비스 — 저장소를 DI로 주입받는 순수 서비스.
 */
import type {
  WalletRepository,
  BalanceResult,
  LedgerEntry,
  AdjustBalanceParams,
  TransactionRunner,
} from '../../core/ports/economy.port.js';

export interface EconomyServiceDeps {
  walletRepo: WalletRepository;
  /** Atomic runner (Postgres `withTransaction`); defaults to a direct call. */
  transaction?: TransactionRunner;
}

export interface EconomyService {
  getBalance(playerId: string): Promise<BalanceResult | null>;
  getBalances(playerIds: string[]): Promise<BalanceResult[]>;
  adjustBalance(params: AdjustBalanceParams): Promise<{ balanceAfter: number; success: boolean }>;
  updateEps(playerId: string, newEps: number): Promise<void>;
  updateLastClaimedAt(playerId: string, claimedAt: Date | string): Promise<void>;
  getLedger(playerId: string, limit?: number): Promise<LedgerEntry[]>;
  /** Runs `fn` atomically using the injected transaction runner. */
  atomically<T>(fn: () => Promise<T>): Promise<T>;
}

export const runDirect: TransactionRunner = (fn) => fn();

export function createEconomyService(deps: EconomyServiceDeps): EconomyService {
  const { walletRepo } = deps;
  const transaction = deps.transaction ?? runDirect;
  return {
    getBalance: (playerId) => walletRepo.getBalance(playerId),
    getBalances: (playerIds) => walletRepo.getBalances(playerIds),
    adjustBalance: (params) => walletRepo.adjustBalance(params),
    updateEps: (playerId, newEps) => walletRepo.updateEps(playerId, newEps),
    updateLastClaimedAt: (playerId, claimedAt) =>
      walletRepo.updateLastClaimedAt(playerId, typeof claimedAt === 'string' ? claimedAt : claimedAt.toISOString()),
    getLedger: (playerId, limit = 50) => walletRepo.getLedger(playerId, limit),
    atomically: (fn) => transaction(fn),
  };
}
