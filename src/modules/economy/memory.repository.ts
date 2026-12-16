/**
 * 순수 인메모리 Wallet 저장소 (파일 I/O 없음)
 *
 * 서비스 단위 테스트에서 DI로 주입하기 위한 구현체.
 * 기본 인스턴스(`memoryWalletRepo`)는 `resetAllMemoryStores()`로 초기화된다.
 */
import type { WalletBalance, CurrencyLedger } from '../../types.js';
import type {
  WalletRepository,
  BalanceResult,
  LedgerEntry,
  AdjustBalanceParams,
  WalletBalance as WalletBalanceInput,
} from '../../core/ports/economy.port.js';
import { registerMemoryReset } from '../../core/testing/memory-registry.js';
import { AppError } from '../../shared/errors.js';

export interface MemoryWalletRepository extends WalletRepository {
  /** Seed/create a wallet row (used by the memory player repository on player creation). */
  createWallet(wallet: WalletBalanceInput): Promise<WalletBalance>;
  /** Raw ledger rows in insertion order (test inspection). */
  listLedgerRows(): CurrencyLedger[];
  reset(): void;
}

export interface MemoryWalletRepositoryOptions {
  /** Clock used for ledger `createdAt` (defaults to `new Date()`). */
  now?: () => Date;
}

function toBalanceResult(w: WalletBalance): BalanceResult {
  return {
    playerId: w.playerId,
    currency: w.currency,
    balance: w.electricity,
    scrap: w.scrap,
    electricityPerSecond: w.electricityPerSecond,
    lastClaimedAt: w.lastClaimedAt,
  };
}

export function createMemoryWalletRepository(options: MemoryWalletRepositoryOptions = {}): MemoryWalletRepository {
  const now = options.now ?? (() => new Date());
  const wallets = new Map<string, WalletBalance>();
  let ledger: CurrencyLedger[] = [];

  const findWallet = (playerId: string): WalletBalance | undefined => {
    for (const w of wallets.values()) {
      if (w.playerId === playerId || w.userId === playerId) return w;
    }
    return undefined;
  };

  return {
    async createWallet(wallet) {
      const stored: WalletBalance = { ...wallet, currency: wallet.currency ?? 'electricity', scrap: wallet.scrap ?? 0 };
      wallets.set(stored.id, stored);
      return { ...stored };
    },

    listLedgerRows() {
      return ledger.map((entry) => ({ ...entry }));
    },

    reset() {
      wallets.clear();
      ledger = [];
    },

    async getBalance(playerId) {
      const wallet = findWallet(playerId);
      return wallet ? toBalanceResult(wallet) : null;
    },

    async getBalances(playerIds) {
      const requested = new Set(playerIds);
      return Array.from(wallets.values())
        .filter((w) => requested.has(w.playerId))
        .map(toBalanceResult);
    },

    async adjustBalance(params: AdjustBalanceParams) {
      const { playerId, amount, source, idempotencyKey, currency = 'electricity', reason = '', referenceType = '', referenceId = '' } = params;
      if (!idempotencyKey) throw new AppError('멱등성 키가 필요합니다.', 400, 'MISSING_IDEMPOTENCY_KEY');

      const existing = ledger.find((entry) => entry.idempotencyKey === idempotencyKey);
      if (existing) {
        const sameRequest = (existing.playerId === playerId || existing.userId === playerId)
          && existing.amount === amount && existing.currency === currency && existing.source === source
          && existing.reason === reason && existing.referenceType === referenceType && existing.referenceId === referenceId;
        if (!sameRequest) throw new AppError('동일한 키가 다른 재화 요청에 사용되었습니다.', 409, 'IDEMPOTENCY_CONFLICT');
        return { balanceAfter: existing.balanceAfter, success: false };
      }

      const wallet = findWallet(playerId);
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

      ledger.push({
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
      });
      return { balanceAfter, success: true };
    },

    async updateEps(playerId, newEps) {
      const wallet = findWallet(playerId);
      if (!wallet) return;
      wallet.electricityPerSecond = newEps;
      wallet.updatedAt = now().toISOString();
    },

    async updateLastClaimedAt(playerId, claimedAt) {
      const wallet = findWallet(playerId);
      if (!wallet) return;
      wallet.lastClaimedAt = claimedAt;
      wallet.updatedAt = now().toISOString();
    },

    async getLedger(playerId, limit = 50): Promise<LedgerEntry[]> {
      // Mirrors Postgres: ORDER BY created_at DESC, id DESC LIMIT n
      return ledger
        .filter((entry) => entry.playerId === playerId)
        .sort((a, b) => (a.createdAt === b.createdAt ? b.id.localeCompare(a.id) : b.createdAt.localeCompare(a.createdAt)))
        .slice(0, limit)
        .map((r) => ({
          id: r.id,
          playerId: r.playerId,
          currency: r.currency,
          amount: r.amount,
          balanceAfter: r.balanceAfter,
          source: r.source,
          createdAt: r.createdAt,
        }));
    },
  };
}

/** Default process-wide memory wallet store (reset via `resetAllMemoryStores()`). */
export const memoryWalletRepo: MemoryWalletRepository = createMemoryWalletRepository();
registerMemoryReset('economy', () => memoryWalletRepo.reset());
