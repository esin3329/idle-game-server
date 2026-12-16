import type {
  BattleRepository, BattleStage, PlayerStageProgressRecord, PlayerStageRecord,
} from '../../core/ports/battle.port.js';
import { STAGES, getStage, getStageBosses, parseStageJsonArray, requiredStageIdFor } from '../../data/stages.js';
import { BATTLE_POLICY } from '../../shared/battle-policy.js';

function stageBosses(stageId: string) {
  return getStageBosses(stageId).map(boss => ({
    code: boss.code, name: boss.name, description: boss.description,
    hp: boss.hp, attackPower: boss.attackPower, patterns: boss.patterns,
    scrapBonus: boss.scrapBonus,
  }));
}

function indexByStage<T extends { playerId: string; stageId: string }>(rows: T[], playerId: string) {
  const index = new Map<string, T>();
  for (const row of rows) {
    // A canonical row wins even when its clear count is zero or it was returned first.
    if (row.playerId === playerId || !index.has(row.stageId)) index.set(row.stageId, row);
  }
  return index;
}

// Compatibility for external implementations of the original, single-row port.
async function legacyRows<T extends PlayerStageProgressRecord | PlayerStageRecord>(
  stageIds: Set<string>,
  playerIds: string[],
  get: (playerId: string, stageId: string) => Promise<T | null>,
): Promise<T[]> {
  const rows = await Promise.all([...stageIds].map(async stageId => {
    for (const id of playerIds) {
      const row = await get(id, stageId).catch(() => null);
      if (row) return row;
    }
    return null;
  }));
  return rows.filter(row => row !== null);
}

export async function listStages(repo: BattleRepository, playerId: string | null, userId: string | null) {
  const dbStages = await repo.getStages();
  const stages: BattleStage[] = [...(dbStages.length ? dbStages : STAGES)].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
  let progressByStage = new Map<string, PlayerStageProgressRecord>();
  let recordsByStage = new Map<string, PlayerStageRecord>();

  if (playerId && userId) {
    const ids = playerId === userId ? [playerId] : [playerId, userId];
    const required = new Set(stages.map(s => requiredStageIdFor(s.entryRequirement)).filter(id => id !== null));
    const [progress, records] = await Promise.all([
      repo.listPlayerStageProgress
        ? repo.listPlayerStageProgress(ids).catch(() => [])
        : legacyRows(new Set([...stages.map(s => s.id), ...required]), ids, repo.getPlayerStageProgress.bind(repo)),
      repo.listPlayerRecords
        ? repo.listPlayerRecords(ids).catch(() => [])
        : legacyRows(required, ids, repo.getPlayerRecord.bind(repo)),
    ]);
    progressByStage = indexByStage(progress, playerId);
    recordsByStage = indexByStage(records, playerId);
  }

  return stages.map(s => {
    const staticStage = getStage(s.id);
    const requiredStageId = requiredStageIdFor(s.entryRequirement);
    const enabled = s.enabled === undefined ? true : Boolean(s.enabled);
    const progress = progressByStage.get(s.id);
    const unlocked = !requiredStageId || s.sequence === 1
      || Boolean(progress?.unlockedAt)
      || Boolean(progressByStage.get(requiredStageId)?.firstClearedAt)
      || (recordsByStage.get(requiredStageId)?.totalClears ?? 0) > 0;

    return {
      id: s.id, name: s.name, description: s.description,
      sequence: s.sequence, durationSeconds: s.durationSeconds,
      recommendedPower: s.recommendedPower,
      enemySet: parseStageJsonArray<string>(s.enemySet, staticStage?.enemySet ?? []),
      bossTimings: parseStageJsonArray<number>(s.bossTimings, staticStage?.bossTimings ?? []),
      maxKills: s.maxKills ?? staticStage?.maxKills ?? BATTLE_POLICY.DEFAULT_MAX_KILLS,
      maxCoreEnergy: s.maxCoreEnergy ?? staticStage?.maxCoreEnergy ?? BATTLE_POLICY.DEFAULT_MAX_CORE_ENERGY,
      corePerKill: s.corePerKill ?? staticStage?.corePerKill ?? BATTLE_POLICY.DEFAULT_CORE_PER_KILL,
      scrapPerKill: s.scrapPerKill ?? staticStage?.scrapPerKill ?? BATTLE_POLICY.DEFAULT_SCRAP_PER_KILL,
      entryRequirement: s.entryRequirement,
      enabled,
      bosses: stageBosses(s.id),
      unlocked,
      canEnter: enabled && unlocked,
      progress: progress ? {
        firstClearedAt: progress.firstClearedAt,
        clearCount: progress.clearCount ?? 0,
        bestClearTimeMs: progress.bestClearTimeMs,
        highestBossSequence: progress.highestBossSequence ?? 0,
      } : null,
    };
  });
}

export async function stageDetails(repo: BattleRepository, stageId: string) {
  const staticStage = getStage(stageId);
  const stage = await repo.getStage(stageId) ?? staticStage;
  if (!stage) return null;
  return {
    ...stage,
    enemySet: parseStageJsonArray<string>(stage.enemySet, staticStage?.enemySet ?? []),
    bossTimings: parseStageJsonArray<number>(stage.bossTimings, staticStage?.bossTimings ?? []),
    bosses: stageBosses(stageId),
  };
}

export async function stageRequirements(repo: BattleRepository, stageId: string) {
  const stages = await repo.getStages();
  const stage = stages.find(s => s.id === stageId) ?? getStage(stageId);
  if (!stage) return null;

  const requirements: Record<string, unknown>[] = [];

  // 1. 이전 스테이지 클리어 조건
  const requiredStageId = requiredStageIdFor(stage.entryRequirement);
  if (requiredStageId) {
    const prevStage = stages.find(s => s.id === requiredStageId) ?? getStage(requiredStageId);
    requirements.push({
      type: 'prev_stage_clear',
      label: '이전 스테이지 클리어',
      required: requiredStageId,
      requiredName: prevStage?.name || requiredStageId,
    });
  }

  // 2. 권장 전투력
  if (stage.recommendedPower) {
    requirements.push({
      type: 'recommended_power',
      label: '권장 전투력',
      required: stage.recommendedPower,
    });
  }

  // 3. 장비 장착 (옵션)
  requirements.push({
    type: 'equip',
    label: '프레임/무기/코어/모듈 장착',
    optional: true,
  });

  return { stageId: stage.id, name: stage.name, requirements };
}
