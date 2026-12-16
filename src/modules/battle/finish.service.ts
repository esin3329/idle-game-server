import { randomBlueprintByDropWeight } from '../../data/crafting.js';
import { getNextStageId } from '../../data/stages.js';
import { getBattleRepo, getCraftingRepo } from '../../provider.js';
import { BATTLE_POLICY as P } from '../../shared/battle-policy.js';
import { AppError } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { calcBattleScrapReward } from '../../shared/mecha-stats.js';
import type { ResearchSnapshot } from '../../shared/mecha-stats.js';
import { parseJsonObject } from './stats.service.js';
import type { BattleEndReport, BattleReward, UpgradeChoice } from './types.js';
import { findPendingOffer } from './upgrade.service.js';
import { BattleRejection, logRejection, mulberry32, validateFinish } from './validator.js';

export async function endBattleSession(sessionId: string, userId: string, report: BattleEndReport): Promise<BattleReward & { reward: BattleReward }> {
  const repo = await getBattleRepo();
  const session = await repo.getSession(sessionId);
  if (!session) throw new AppError('세션을 찾을 수 없습니다.', 404, 'SESSION_NOT_FOUND');
  if (session.userId !== userId) throw new AppError('권한이 없습니다.', 403, 'FORBIDDEN');

  if (session.status !== 'active') throw new AppError('세션이 활성 상태가 아닙니다.', 409, 'SESSION_NOT_ACTIVE');
  await repo.updateSession(sessionId, { status: 'completing' });

  try {
    const stageDef = await repo.getStage(session.stageId);
    if (!stageDef) throw new AppError('스테이지 정보를 찾을 수 없습니다.', 404, 'STAGE_NOT_FOUND');
    const bossSequence = validateFinish(session, stageDef, report);

    const sanctions = await repo.getActiveSanctions(userId);
    if (sanctions.some(sanction => sanction.type === 'reward_restriction')) {
      throw new AppError('계정의 보상 수령이 제한되어 있습니다.', 403, 'REWARD_RESTRICTED');
    }

    const appliedUpgrades: string[] = JSON.parse(session.upgradesApplied || '[]');
    const offers: UpgradeChoice[] = JSON.parse(session.offeredChoices || '[]');
    const hasPending = findPendingOffer(offers, appliedUpgrades) !== undefined;
    if (hasPending) {
      throw new AppError('선택하지 않은 강화가 있습니다.', 400, 'PENDING_UPGRADES');
    }

    const existingResult = await repo.getBattleResult(sessionId);
    if (existingResult) {
      throw new AppError('이미 종료된 전투입니다.', 409, 'ALREADY_FINISHED');
    }

    // ═══════════════════════════════════════════════
    // 보상 계산
    // ═══════════════════════════════════════════════
    const scrapPerKill = stageDef.scrapPerKill || P.DEFAULT_SCRAP_PER_KILL;
    const scrapReward = calcBattleScrapReward(report.totalKills, scrapPerKill, parseJsonObject<ResearchSnapshot>(session.researchSnapshot));

    // ─── 사전 조회·검증 (쓰기 이전에 끝내 고아 battleResult 방지) ───
    const existingRecord = await repo.getPlayerRecord(session.playerId, stageDef.id);
    const isFirstClear = !existingRecord || (existingRecord.totalClears || 0) === 0;
    const existingProgress = await repo.getPlayerStageProgress(session.playerId, stageDef.id);

    const wallet = scrapReward > 0 ? await repo.getWalletBalance(session.playerId) : null;
    if (scrapReward > 0 && !wallet) throw new AppError('지갑을 찾을 수 없습니다.', 404, 'WALLET_NOT_FOUND');

    const allStages = await repo.getStages();
    const nextStageId =
      allStages.find(s => s.sequence === (stageDef.sequence ?? 0) + 1)?.id
      ?? getNextStageId(stageDef.id);
    const needsNextUnlock = nextStageId
      ? !(await repo.getPlayerStageProgress(session.playerId, nextStageId))
      : false;

    // ─── 설계도 보상 (sessionSeed 기반 결정론) ──────────
    const dropSeed = ((parseInt(session.sessionSeed || '0', 10) || 0) ^ 0x9e3779b9) >>> 0;
    const dropRng = mulberry32(dropSeed);
    let blueprintCode: string | undefined;
    if (isFirstClear) {
      // 첫 클리어: 확정 설계도 (stage_04 코어/요새 = 희귀, else 랜덤)
      if (stageDef.id === 'stage_04_core' || stageDef.id === 'stage_04_fortress') {
        blueprintCode = randomBlueprintByDropWeight('rare', dropRng).code;
      } else {
        blueprintCode = randomBlueprintByDropWeight(undefined, dropRng).code;
      }
    } else if (dropRng() < 0.15) {
      // 일반 클리어: 15% 확률로 랜덤 설계도
      blueprintCode = randomBlueprintByDropWeight(undefined, dropRng).code;
    }

    const craftRepo = await getCraftingRepo();
    if (blueprintCode && await craftRepo.hasBlueprint(session.playerId, blueprintCode)) {
      blueprintCode = undefined;
    }

    const rewards: BattleReward = {
      scrap: scrapReward,
      blueprint: blueprintCode,
    };

    // 멱등성 키: 전투 세션 ID 기반 (중복 실행 방지)
    const idempotencyKey = `battle-${sessionId}`;
    const clearedAt = new Date();
    const clearTimeMs = report.elapsedSeconds * 1000;
    const bestClearTimeMs = existingProgress?.bestClearTimeMs != null
      ? Math.min(existingProgress.bestClearTimeMs, clearTimeMs)
      : clearTimeMs;

    // ─── 쓰기 구간 ──────────────────────────────
    // repo.runInTransaction: postgres는 DB 트랜잭션(요청 트랜잭션 안에서는 savepoint),
    // json은 메모리·파일 스냅샷 복원으로 중간 실패 시 모든 쓰기를 되돌린다.
    // 지갑 지급은 멱등 키가 있어 재시도해도 한 번만 반영된다.
    const commitRewards = async (): Promise<void> => {
      await repo.upsertPlayerRecord({
        id: existingRecord?.id || crypto.randomUUID(), playerId: session.playerId,
        stageId: stageDef.id, bestClearTimeSec: report.elapsedSeconds,
        bestKillCount: report.totalKills, totalClears: (existingRecord?.totalClears || 0) + 1,
        firstClearedAt: isFirstClear ? clearedAt : existingRecord.firstClearedAt,
        lastClearedAt: clearedAt, createdAt: existingRecord?.createdAt || clearedAt, updatedAt: clearedAt,
      });

      await repo.upsertPlayerStageProgress({
        id: existingProgress?.id || crypto.randomUUID(),
        playerId: session.playerId,
        userId,
        stageId: stageDef.id,
        unlockedAt: existingProgress?.unlockedAt || clearedAt,
        firstClearedAt: existingProgress?.firstClearedAt || clearedAt,
        bestClearTimeMs,
        highestBossSequence: Math.max(existingProgress?.highestBossSequence || 0, bossSequence),
        clearCount: (existingProgress?.clearCount || 0) + 1,
        createdAt: existingProgress?.createdAt || clearedAt,
        updatedAt: clearedAt,
      });

      if (nextStageId && needsNextUnlock) {
        await repo.upsertPlayerStageProgress({
          id: crypto.randomUUID(),
          playerId: session.playerId,
          userId,
          stageId: nextStageId,
          unlockedAt: clearedAt,
          firstClearedAt: null,
          bestClearTimeMs: null,
          highestBossSequence: 0,
          clearCount: 0,
          createdAt: clearedAt,
          updatedAt: clearedAt,
        });
      }

      await repo.createBattleResult({
        id: crypto.randomUUID(), battleSessionId: sessionId,
        userId, result: 'clear', isFirstClear: isFirstClear ? 1 : 0,
        verifiedElapsedMs: clearTimeMs,
        verifiedKills: report.totalKills,
        verifiedBossSequence: bossSequence,
        scrapReward, rewardSummary: JSON.stringify(rewards),
        finalizedAt: new Date(), createdAt: new Date(),
      });

      if (scrapReward > 0 && wallet) {
        const balanceAfter = (wallet.scrap || 0) + scrapReward;
        await repo.updateWalletScrap(session.playerId, balanceAfter);
        await repo.insertCurrencyLedger({
          id: crypto.randomUUID(), playerId: session.playerId, userId,
          currency: 'scrap', amount: scrapReward,
          balanceAfter,
          source: 'battle', reason: '전투 보상',
          referenceType: 'battle_session', referenceId: sessionId,
          idempotencyKey: idempotencyKey + '-scrap',
          createdAt: new Date(),
        });
      }

      await repo.updateSession(sessionId, {
        status: 'completed', endTime: new Date(),
        completedAt: new Date(), resultCode: 'clear',
        rewardScrap: scrapReward,
      });

      // JSON 모드는 설계도 지급을 스냅샷으로 되돌릴 수 없으므로 마지막 쓰기로 둔다
      if (blueprintCode) {
        await craftRepo.grantBlueprint(session.playerId, blueprintCode);
      }
    };

    await repo.runInTransaction(commitRewards);
    if (blueprintCode) {
      logger.info({ playerId: session.playerId, blueprintCode, sessionId, event: 'battle_blueprint_drop' }, 'Blueprint dropped');
    }

    logger.info({ sessionId, playerId: session.playerId, scrapReward, blueprintCode, isFirstClear, event: 'battle_end' }, 'Battle ended');
    return { ...rewards, reward: rewards };
  } catch (err) {
    if (err instanceof BattleRejection) await logRejection(repo, session, err);
    await repo.updateSession(sessionId, { status: 'active', endTime: null, completedAt: null });
    throw err;
  }
}
