import { getBattleRepo } from '../../provider.js';
import { BATTLE_POLICY as P } from '../../shared/battle-policy.js';
import { AppError } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { enrichUpgradeChoice } from '../../shared/mecha-stats.js';
import type { EnrichedUpgradeChoice, LoadoutSnapshot, MechaStatSnapshot, ResearchSnapshot } from '../../shared/mecha-stats.js';
import { parseJsonObject } from './stats.service.js';
import type { BattleEventReport, BattleSessionState, UpgradeChoice } from './types.js';
import { canOfferUpgrade, findPendingOffer } from './upgrade.service.js';
import {
  assertActiveSession, BattleRejection, logRejection, validateProgress, validateProgressTime,
} from './validator.js';

export async function reportBattleEvent(sessionId: string, userId: string, event: BattleEventReport): Promise<{
  accepted: boolean;
  battleLevel: number;
  upgradesAvailable: boolean;
  pendingOffer: EnrichedUpgradeChoice | null;
}> {
  const repo = await getBattleRepo();
  const session = await repo.getSession(sessionId);
  assertActiveSession(session, userId);

  const stageDef = await repo.getStage(session.stageId);
  if (!stageDef) throw new AppError('스테이지를 찾을 수 없습니다.', 404, 'STAGE_NOT_FOUND');

  const expectedSequence = await repo.getLastBattleEventSequence(sessionId) + 1;
  if (event.sequence !== expectedSequence) {
    throw new AppError('전투 이벤트 순서가 일치하지 않습니다.', 409, 'INVALID_EVENT_SEQUENCE');
  }

  let progress;
  try {
    validateProgressTime(session, stageDef, event);
    const sanctions = await repo.getActiveSanctions(userId);
    if (sanctions.some(sanction => sanction.type === 'battle_restriction')) {
      throw new AppError('전투 이용이 제한된 계정입니다.', 403, 'BATTLE_RESTRICTED');
    }
    progress = validateProgress(session, stageDef, event);
  } catch (err) {
    if (err instanceof BattleRejection) await logRejection(repo, session, err);
    throw err;
  }

  const { elapsedMs, newKills, newCore, sessionApplied, sessionBosses } = progress;
  const newScrap = (session.scrapAccumulated || 0) + event.killsDelta * (stageDef.scrapPerKill || P.DEFAULT_SCRAP_PER_KILL);
  const newLevel = session.battleLevel || 1;
  const pendingOffer = findPendingOffer(JSON.parse(session.offeredChoices || '[]'), sessionApplied);
  const upgradesAvailable = pendingOffer !== undefined || canOfferUpgrade(newCore, newLevel, stageDef);

  await repo.updateSession(sessionId, {
    killsReported: newKills, totalKills: newKills,
    coreEnergy: newCore, currentCoreEnergy: newCore,
    scrapAccumulated: newScrap, scrapEarnedInSession: newScrap,
    bossDefeated: JSON.stringify(sessionBosses), highestBossSequence: sessionBosses.length,
    lastEventAt: new Date(), currentElapsedMs: elapsedMs,
  });
  await repo.saveBattleEvent({
    id: crypto.randomUUID(), battleSessionId: sessionId,
    sequence: event.sequence, eventType: event.bossId ? 'boss_kill' : 'progress',
    elapsedMs, payload: JSON.stringify(event), createdAt: new Date(),
  });
  return { accepted: true, battleLevel: newLevel, upgradesAvailable, pendingOffer: pendingOffer ? enrichUpgradeChoice(pendingOffer) : null };
}

export async function abandonBattleSession(sessionId: string, userId: string): Promise<void> {
  const repo = await getBattleRepo();
  const session = await repo.getSession(sessionId);
  if (!session || session.userId !== userId) throw new AppError('세션을 찾을 수 없습니다.', 404, 'SESSION_NOT_FOUND');
  await repo.updateSession(sessionId, { status: 'abandoned', endTime: new Date(), completedAt: new Date(), resultCode: 'abandon' });
  logger.info({ sessionId, userId, event: 'battle_abandon' }, 'Battle abandoned');
}

export async function getBattleSession(sessionId: string, userId: string): Promise<BattleSessionState> {
  const repo = await getBattleRepo();
  const session = await repo.getSession(sessionId);
  if (!session || session.userId !== userId) throw new AppError('세션을 찾을 수 없습니다.', 404, 'SESSION_NOT_FOUND');
  const applied: string[] = JSON.parse(session.upgradesApplied || '[]');
  const offers: UpgradeChoice[] = JSON.parse(session.offeredChoices || '[]');
  const bosses: string[] = JSON.parse(session.bossDefeated || '[]');
  const statSnap: MechaStatSnapshot = JSON.parse(session.statSnapshot || '{}');

  return {
    id: session.id, playerId: session.playerId, userId: session.userId,
    stageId: session.stageId, status: session.status,
    coreEnergy: session.coreEnergy || 0, battleLevel: session.battleLevel || 1,
    killsReported: session.killsReported || 0, scrapAccumulated: session.scrapAccumulated || 0,
    upgradesApplied: applied, offeredChoices: offers,
    bossDefeated: bosses, highestBossSequence: session.highestBossSequence || 0,
    statSnapshot: statSnap,
    loadoutSnapshot: parseJsonObject<LoadoutSnapshot>(session.loadoutSnapshot),
    researchSnapshot: parseJsonObject<ResearchSnapshot>(session.researchSnapshot),
    sessionSeed: session.sessionSeed || '',
    contentVersion: session.contentVersion || P.CONTENT_VERSION,
    startTime: session.startTime instanceof Date ? session.startTime.toISOString() : session.startTime,
    expiresAt: session.expiresAt instanceof Date ? session.expiresAt.toISOString() : (session.expiresAt ?? null) as string,
  };
}
