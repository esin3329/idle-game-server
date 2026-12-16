import type { BattleRepository, BattleSessionRecord, BattleStage } from '../../core/ports/battle.port.js';
import { getBoss, parseStageJsonArray } from '../../data/stages.js';
import { BATTLE_POLICY as P } from '../../shared/battle-policy.js';
import { AppError } from '../../shared/errors.js';
import { auditLog } from '../../shared/logger.js';
import { applyBattleUpgrades } from '../../shared/mecha-stats.js';
import { parseStatSnapshot } from './stats.service.js';
import type { BattleEndReport, BattleEventReport } from './types.js';

export class BattleRejection extends AppError {
  constructor(message: string, code: string, readonly detail: Record<string, unknown>) {
    super(message, 400, code);
  }
}

export async function logRejection(
  repo: BattleRepository, session: BattleSessionRecord, { code, detail }: BattleRejection,
): Promise<void> {
  const { id: sessionId, userId, playerId } = session;
  auditLog.warn({ sessionId, userId, playerId, code, ...detail, event: 'battle_rejected' }, `Battle rejected: ${code}`);
  try {
    const now = new Date();
    const serialized = JSON.stringify(detail);
    await repo.createSecurityEvent({
      id: crypto.randomUUID(), eventType: 'battle_rejected', userId, playerId,
      sessionId, code, severity: 'warn', source: 'battle',
      // security_events.detail is limited to 1000 characters, even for invalid reports.
      detail: serialized.length <= 1000 ? serialized : JSON.stringify({ truncated: true }),
      occurredAt: now, createdAt: now,
    });
  } catch (err) {
    // Audit failures must not mask the original rejection.
    auditLog.warn({ sessionId, code, err, event: 'battle_audit_failed' }, 'Failed to persist battle rejection');
  }
}

export function assertActiveSession(
  session: BattleSessionRecord | null, userId: string, missingMessage = '전투 세션을 찾을 수 없습니다.',
): asserts session is BattleSessionRecord {
  if (!session) throw new AppError(missingMessage, 404, 'SESSION_NOT_FOUND');
  if (session.userId !== userId) throw new AppError('권한이 없습니다.', 403, 'FORBIDDEN');
  if (session.status !== 'active') throw new AppError('세션이 활성 상태가 아닙니다.', 400, 'SESSION_NOT_ACTIVE');
  if (session.expiresAt === null || new Date(session.expiresAt).getTime() < Date.now()) throw new AppError('세션이 만료되었습니다.', 400, 'SESSION_EXPIRED');
}

export function validateProgressTime(session: BattleSessionRecord, stageDef: BattleStage, event: BattleEventReport) {
  const startedAt = new Date(session.startTime).getTime();
  const serverElapsedSeconds = Math.floor((Date.now() - startedAt) / 1000);
  if (!Number.isSafeInteger(event.sequence) || event.sequence < 1 ||
      !Number.isSafeInteger(event.elapsedSeconds) || event.elapsedSeconds < Math.floor((session.currentElapsedMs || 0) / 1000) ||
      event.elapsedSeconds > serverElapsedSeconds + P.SERVER_TIME_SKEW_SECONDS || event.elapsedSeconds > stageDef.durationSeconds + P.SESSION_EXPIRY_GRACE_SECONDS) {
    throw new BattleRejection('서버가 확인한 경과 시간이 부족합니다.', 'TIME_OUT_OF_RANGE', { elapsed: event.elapsedSeconds, serverElapsedSeconds });
  }
}

export function validateProgress(session: BattleSessionRecord, stageDef: BattleStage, event: BattleEventReport) {
  const elapsedMs = event.elapsedSeconds * 1000;
  const newKills = (session.killsReported || 0) + event.killsDelta;
  const sessionApplied: string[] = JSON.parse(session.upgradesApplied || '[]');
  const effectiveAttackSpeed = applyBattleUpgrades(parseStatSnapshot(session), sessionApplied).attackSpeed;
  const maxKills = Math.floor(elapsedMs / effectiveAttackSpeed * 2);
  if (!Number.isSafeInteger(event.killsDelta) || event.killsDelta < 0 || newKills > maxKills || newKills > stageDef.maxKills) {
    throw new BattleRejection('처치 수가 허용 범위를 벗어났습니다.', 'KILLS_OUT_OF_RANGE', { reported: event.killsDelta, total: newKills, max: maxKills });
  }

  const newCore = (session.coreEnergy || 0) + event.coreEnergyDelta;
  const maxCoreEnergy = event.killsDelta * (stageDef.corePerKill || P.DEFAULT_CORE_PER_KILL);
  if (!Number.isSafeInteger(event.coreEnergyDelta) || event.coreEnergyDelta < 0 ||
      event.coreEnergyDelta > maxCoreEnergy || newCore > stageDef.maxCoreEnergy) {
    throw new BattleRejection('Core Energy가 허용 범위를 벗어났습니다.', 'CORE_ENERGY_OUT_OF_RANGE', { reported: event.coreEnergyDelta, max: maxCoreEnergy });
  }

  const sessionBosses: string[] = JSON.parse(session.bossDefeated || '[]');
  if (event.bossId !== undefined) {
    const timings = parseStageJsonArray<number>(stageDef.bossTimings);
    const nextTiming = timings[sessionBosses.length];
    if (typeof event.bossId !== 'string' || event.bossId.length < 1 || event.bossId.length > 50 ||
        !getBoss(event.bossId) || sessionBosses.includes(event.bossId) ||
        !nextTiming || Math.abs(event.elapsedSeconds - nextTiming) > P.BOSS_TIMING_TOLERANCE_SECONDS) {
      throw new BattleRejection('보스 처치 순서 또는 시간이 일치하지 않습니다.', 'BOSS_TIMING_MISMATCH', { elapsed: event.elapsedSeconds, expected: nextTiming });
    }
  }
  if (event.bossId) sessionBosses.push(event.bossId);
  return { elapsedMs, newKills, newCore, sessionApplied, sessionBosses };
}

export function validateFinish(session: BattleSessionRecord, stageDef: BattleStage, report: BattleEndReport) {
  const now = Date.now();
  const serverElapsedSeconds = Math.floor((now - new Date(session.startTime).getTime()) / 1000);
  const sessionElapsedSeconds = Math.floor((session.currentElapsedMs || 0) / 1000);
  if (!Number.isSafeInteger(report.elapsedSeconds) ||
      report.elapsedSeconds < P.MIN_FINISH_DURATION_SECONDS ||
      report.elapsedSeconds < sessionElapsedSeconds ||
      report.elapsedSeconds > serverElapsedSeconds + P.SERVER_TIME_SKEW_SECONDS ||
      report.elapsedSeconds > stageDef.durationSeconds + P.FINISH_TIME_TOLERANCE_SECONDS) {
    throw new BattleRejection('경과 시간이 허용 범위를 벗어났습니다.', 'TIME_OUT_OF_RANGE', { elapsed: report.elapsedSeconds, serverElapsedSeconds });
  }

  if (!Number.isSafeInteger(report.totalKills) || report.totalKills !== (session.killsReported || 0) ||
      report.totalKills > stageDef.maxKills) {
    throw new BattleRejection('최종 처치 수가 전투 기록과 일치하지 않습니다.', 'FINAL_KILLS_MISMATCH', { reported: report.totalKills, expected: session.killsReported });
  }

  if (!Number.isSafeInteger(report.totalCoreEnergy) || report.totalCoreEnergy !== (session.coreEnergy || 0) ||
      report.totalCoreEnergy > stageDef.maxCoreEnergy) {
    throw new BattleRejection('Core Energy가 전투 기록과 일치하지 않습니다.', 'CORE_ENERGY_MISMATCH', { reported: report.totalCoreEnergy, expected: session.coreEnergy });
  }

  const sessionBosses: string[] = JSON.parse(session.bossDefeated || '[]');
  const bossTimings = parseStageJsonArray<number>(stageDef.bossTimings);
  const expectedBossCount = bossTimings.length;
  const reportedBosses = report.bossDefeated;
  if (!Array.isArray(reportedBosses) ||
      reportedBosses.length !== sessionBosses.length ||
      reportedBosses.some((bossId, index) => bossId !== sessionBosses[index]) ||
      sessionBosses.length !== expectedBossCount) {
    throw new BattleRejection('보스 처치 순서가 전투 기록과 일치하지 않습니다.', 'BOSS_MISMATCH', { reported: reportedBosses, expected: sessionBosses, required: expectedBossCount });
  }
  return sessionBosses.length;
}

export function mulberry32(seed: number): () => number {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

export function seededWeightedChoice(seed: number, items: { weight: number }[]): number {
  const rng = mulberry32(seed);
  const totalWeight = items.reduce((s, i) => s + i.weight, 0);
  let roll = rng() * totalWeight;
  for (let i = 0; i < items.length; i++) {
    roll -= items[i].weight;
    if (roll <= 0) return i;
  }
  return items.length - 1;
}
