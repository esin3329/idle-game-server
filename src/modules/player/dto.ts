/**
 * Player 모듈 응답 DTO — 레거시 `src/dto.ts` 계약을 그대로 유지한다.
 */
export { toPublicPlayerDto } from '../../dto.js';
export type { PublicPlayer, ClaimResponse, UpgradeResponse } from '../../dto.js';
export type { PlayerRankingEntry } from '../../core/ports/player.port.js';

export interface ClaimPreviewResponse {
  pending: number;
  elapsedSeconds: number;
  maxCapped: boolean;
  electricityPerSecond: number;
}

export interface UpgradeInfoResponse {
  currentElectricityPerSecond: number;
  nextElectricityPerSecond: number;
  cost: number;
  canAfford: boolean;
}

export interface IdleRewardsResponse {
  offlineTime: string;
  pendingReward: number;
  electricityPerSecond: number;
  maxCapped: boolean;
  maxIdleHours: number;
}

export interface WalletResponse {
  playerId: string;
  electricity: number;
  scrap: number;
  electricityPerSecond: number;
}
