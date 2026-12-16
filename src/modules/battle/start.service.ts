import type { BattleRepository } from '../../core/ports/battle.port.js';
import { requiredStageIdFor } from '../../data/stages.js';
import { getBattleRepo } from '../../provider.js';
import { BATTLE_POLICY as P } from '../../shared/battle-policy.js';
import { AppError } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { DEFAULT_MECH_STATS } from '../../shared/mecha-stats.js';
import { playerIdForUser } from '../../shared/player-identity.js';
import { getPlayerBattleStats } from './stats.service.js';
import type { BattleSessionState } from './types.js';

async function getProgressForUser(repo: BattleRepository, playerId: string, userId: string, stageId: string) {
  const byPlayer = await repo.getPlayerStageProgress(playerId, stageId);
  if (byPlayer || playerId === userId) return byPlayer;
  return repo.getPlayerStageProgress(userId, stageId);
}

async function getRecordForUser(repo: BattleRepository, playerId: string, userId: string, stageId: string) {
  const byPlayer = await repo.getPlayerRecord(playerId, stageId);
  if (byPlayer || playerId === userId) return byPlayer;
  return repo.getPlayerRecord(userId, stageId);
}

export async function startBattleSession(userId: string, stageCode: string): Promise<BattleSessionState> {
  const playerId = await playerIdForUser(userId);
  const repo = await getBattleRepo();

  // 스테이지 조회
  const stages = await repo.getStages();
  const stageDef = stages.find(s => s.id === stageCode || s.name === stageCode);
  if (!stageDef) throw new AppError('존재하지 않는 스테이지입니다.', 404, 'STAGE_NOT_FOUND');
  if (stageDef.enabled === false || stageDef.enabled === 0) throw new AppError('비활성화된 스테이지입니다.', 400, 'STAGE_DISABLED');

  // ─── 출격 조건 검증 ───────────────────────────
  // 1. entryRequirement: 이전 스테이지 클리어 또는 해금 기록 확인
  const requiredStageId = requiredStageIdFor(stageDef.entryRequirement);
  if (requiredStageId) {
    const [currentProgress, prevProgress, prevRecord] = await Promise.all([
      getProgressForUser(repo, playerId, userId, stageDef.id),
      getProgressForUser(repo, playerId, userId, requiredStageId),
      getRecordForUser(repo, playerId, userId, requiredStageId),
    ]);
    const isUnlocked = Boolean(currentProgress?.unlockedAt)
      || Boolean(prevProgress?.firstClearedAt)
      || (prevRecord?.totalClears || 0) > 0;
    if (!isUnlocked) {
      throw new AppError(
        `이전 스테이지(${requiredStageId})를 클리어해야 합니다.`,
        400, 'STAGE_LOCKED',
      );
    }
  }

  // Reuse the same stats for the recommended-power warning and the snapshot.
  let mechStats = await repo.getMechStats(playerId);
  if (!mechStats) {
    mechStats = { ...DEFAULT_MECH_STATS };
    await repo.createMechStats(playerId, mechStats);
  } else if (stageDef.recommendedPower) {
    const playerPower = (mechStats.attackPower || DEFAULT_MECH_STATS.attackPower) * 10;
    if (playerPower < stageDef.recommendedPower * 0.7) {
      logger.warn({
        playerId, stageId: stageDef.id, playerPower, recommended: stageDef.recommendedPower, event: 'battle_low_power',
      }, 'Player power below 70% of recommended');
    }
  }

  // 제재 확인
  const sanctions = await repo.getActiveSanctions(userId);
  if (sanctions.some(sanction => sanction.type === 'suspension' || sanction.type === 'battle_restriction')) {
    throw new AppError('전투 이용이 제한된 계정입니다.', 403, 'BATTLE_RESTRICTED');
  }

  // 기존 활성 세션 정리
  const activeSessions = await repo.getActiveSessions(playerId);
  for (const s of activeSessions) {
    await repo.abandonSession(s.id);
  }

  // 세션 생성
  const sessionId = crypto.randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + stageDef.durationSeconds * 1000 + P.SESSION_EXPIRY_GRACE_SECONDS * 1000);
  const sessionSeed = Math.floor(Math.random() * 2147483647);

  const { statSnapshot, loadoutSnapshot, researchSnapshot, baseStats } = await getPlayerBattleStats(playerId, mechStats);

  await repo.createSession({
    id: sessionId, playerId, userId, stageId: stageDef.id,
    status: 'active', coreEnergy: 0, currentCoreEnergy: 0,
    battleLevel: 1, currentLevel: 1, killsReported: 0, totalKills: 0,
    scrapAccumulated: 0, scrapEarnedInSession: 0,
    upgradesApplied: '[]', offeredChoices: '[]',
    bossDefeated: '[]', highestBossSequence: 0,
    statSnapshot: JSON.stringify(statSnapshot),
    loadoutSnapshot: JSON.stringify(loadoutSnapshot),
    researchSnapshot: JSON.stringify(researchSnapshot),
    baseStatsSnapshot: JSON.stringify(baseStats),
    sessionSeed: String(sessionSeed), randomSeed: String(sessionSeed),
    contentVersion: stageDef.contentVersion || P.CONTENT_VERSION,
    startTime: now, startedAt: now, lastEventAt: now,
    expiresAt, currentElapsedMs: 0,
    resultCode: null, rewardScrap: 0,
    createdAt: now, updatedAt: now,
  });

  logger.info({ sessionId, playerId, stageId: stageDef.id, event: 'battle_start' }, 'Battle started');

  return {
    id: sessionId, playerId, userId, stageId: stageDef.id,
    status: 'active', coreEnergy: 0, battleLevel: 1,
    killsReported: 0, scrapAccumulated: 0,
    upgradesApplied: [], offeredChoices: [],
    bossDefeated: [], highestBossSequence: 0,
    statSnapshot, loadoutSnapshot, researchSnapshot, sessionSeed: String(sessionSeed),
    contentVersion: stageDef.contentVersion || P.CONTENT_VERSION,
    startTime: now.toISOString(), expiresAt: expiresAt.toISOString(),
  };
}
