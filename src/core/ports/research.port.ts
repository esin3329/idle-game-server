import type { PlayerResearch } from '../../types.js';

export interface ResearchRepository {
  /** 플레이어의 모든 연구 상태 조회 */
  getAll(playerId: string): Promise<PlayerResearch[]>;
  /** 특정 연구 조회 */
  get(playerId: string, code: string): Promise<PlayerResearch | null>;
  /** 비용 차감과 연구 레벨업을 하나의 저장소 트랜잭션으로 처리 */
  levelUp(playerId: string, code: string, idempotencyKey: string): Promise<{
    research: PlayerResearch;
    cost: { electricity?: number; scrap?: number };
  }>;
  /** 연구 초기화 (모든 연구 level=0) */
  reset(playerId: string): Promise<void>;
}
