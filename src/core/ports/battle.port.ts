export interface BattleRepository {
  getStage(stageId: string): Promise<any>;
  getStages(): Promise<any[]>;
  getStageRewards(stageId: string): Promise<any[]>;
  getMechStats(playerId: string): Promise<any>;
  createMechStats(playerId: string, stats: any): Promise<void>;
  getActiveSanctions(playerId: string): Promise<any[]>;
  getActiveSessions(playerId: string): Promise<any[]>;
  abandonSession(sessionId: string): Promise<void>;
  createSession(session: any): Promise<void>;
  getSession(sessionId: string): Promise<any>;
  updateSession(sessionId: string, data: Record<string, unknown>): Promise<void>;
  saveBattleEvent(event: any): Promise<void>;
  getLastBattleEventSequence(sessionId: string): Promise<number>;
  getUpgradeOffers(sessionId: string): Promise<any[]>;
  saveUpgradeChoices(sessionId: string, level: number, choices: { slot: number; upgradeId: string }[], sessionUpdates: Record<string, unknown>): Promise<boolean>;
  selectUpgradeOffer(sessionId: string, level: number, upgradeId: string, sessionUpdates: Record<string, unknown>): Promise<boolean>;
  createBattleResult(result: any): Promise<void>;
  getBattleResult(sessionId: string): Promise<any>;
  getWalletBalance(playerId: string): Promise<any>;
  updateWalletElectricity(playerId: string, amount: number): Promise<void>;
  updateWalletScrap(playerId: string, amount: number): Promise<void>;
  insertCurrencyLedger(entry: any): Promise<void>;
  getPlayerRecord(playerId: string, stageId: string): Promise<any>;
  upsertPlayerRecord(record: any): Promise<void>;
  getPlayerStageProgress(playerId: string, stageId: string): Promise<any>;
  upsertPlayerStageProgress(progress: any): Promise<void>;
  createSecurityEvent(event: any): Promise<void>;
  /**
   * fn 내부의 쓰기를 하나의 단위로 묶는다. fn이 예외를 던지면 그 안의 쓰기는 모두 되돌린다.
   * (postgres: DB 트랜잭션/savepoint, json: 메모리·파일 스냅샷 복원)
   */
  runInTransaction<T>(fn: () => Promise<T>): Promise<T>;
}
