/**
 * 재화(Wallet) 서비스 — 레거시 함수형 API
 *
 * getWalletRepo()로 PostgreSQL/JSON 저장소를 자동 선택해 economy 모듈 서비스에 위임한다.
 */
import { getWalletRepo, getWalletRepoMode } from '../provider.js';
import type { BalanceResult, LedgerEntry } from '../core/ports/economy.port.js';
import { createEconomyService, type EconomyService } from '../modules/economy/service.js';

async function economy(): Promise<EconomyService> {
  return createEconomyService({ walletRepo: await getWalletRepo() });
}

/** 잔액 조회 */
export async function getBalance(playerId: string): Promise<BalanceResult | null> {
  return (await economy()).getBalance(playerId);
}

/**
 * 원자적 잔액 증감 + 원장 기록
 *
 * PostgreSQL 모드: 트랜잭션 (SELECT FOR UPDATE → UPDATE → INSERT), 외부 TX가 있으면 합류
 * JSON 모드: 순차 저장 (멱등성 키로 중복 방지)
 */
export async function adjustBalance(
  playerId: string,
  amount: number,
  source: string,
  idempotencyKey: string,
  currency = 'electricity',
  reason = '',
  referenceType = '',
  referenceId = '',
): Promise<{ balanceAfter: number; success: boolean }> {
  return (await economy()).adjustBalance({ playerId, amount, source, idempotencyKey, currency, reason, referenceType, referenceId });
}

/** EPS 갱신 (업그레이드) */
export async function updateEps(playerId: string, newEps: number): Promise<void> {
  return (await economy()).updateEps(playerId, newEps);
}

/** lastClaimedAt 갱신 */
export async function updateLastClaimedAt(playerId: string, claimedAt: Date): Promise<void> {
  return (await economy()).updateLastClaimedAt(playerId, claimedAt.toISOString());
}

/** 원장 조회 */
export async function getLedger(playerId: string, limit = 50): Promise<LedgerEntry[]> {
  return (await economy()).getLedger(playerId, limit);
}

/** 현재 저장소 모드 (디버깅용) */
export function getMode(): string {
  return getWalletRepoMode();
}
