import type { BattleRepository, BattleSessionRecord, BattleUpgradeOption } from '../../core/ports/battle.port.js';
import { ALL_UPGRADES, getUpgrade } from '../../data/upgrades.js';
import { getBattleRepo } from '../../provider.js';
import { BATTLE_POLICY as P } from '../../shared/battle-policy.js';
import { AppError } from '../../shared/errors.js';
import { applyBattleUpgrades, enrichUpgradeChoice } from '../../shared/mecha-stats.js';
import type { EnrichedUpgradeChoice, LoadoutSnapshot } from '../../shared/mecha-stats.js';
import { parseJsonObject, parseStatSnapshot } from './stats.service.js';
import type { SelectUpgradeResult, UpgradeChoice } from './types.js';
import { assertActiveSession, seededWeightedChoice } from './validator.js';

export async function offerBattleUpgrades(sessionId: string, userId: string): Promise<{ offer: EnrichedUpgradeChoice; battleLevel: number; applied: string[] }> {
  const repo = await getBattleRepo();
  const session = await repo.getSession(sessionId);
  assertActiveSession(session, userId);

  const stageDef = await repo.getStage(session.stageId);
  if (!stageDef) throw new AppError('스테이지를 찾을 수 없습니다.', 404, 'STAGE_NOT_FOUND');

  const applied: string[] = JSON.parse(session.upgradesApplied || '[]');
  const offers: UpgradeChoice[] = JSON.parse(session.offeredChoices || '[]');
  const existing = findPendingOffer(offers, applied);
  if (existing) {
    return { offer: enrichUpgradeChoice(existing), battleLevel: session.battleLevel || 1, applied };
  }

  if (!canOfferUpgrade(session.coreEnergy || 0, session.battleLevel || 1, stageDef)) {
    throw new AppError('강화를 선택할 수 있는 상태가 아닙니다.', 400, 'UPGRADE_NOT_AVAILABLE');
  }

  const { offer } = await createUpgradeOffer(repo, session, applied, offers);
  return { offer: enrichUpgradeChoice(offer), battleLevel: offer.level, applied };
}

export async function selectUpgrade(sessionId: string, userId: string, selectedUpgradeCode: string): Promise<SelectUpgradeResult> {
  const repo = await getBattleRepo();
  const session = await repo.getSession(sessionId);
  assertActiveSession(session, userId, '세션을 찾을 수 없습니다.');

  const applied: string[] = JSON.parse(session.upgradesApplied || '[]');
  const offers: UpgradeChoice[] = JSON.parse(session.offeredChoices || '[]');
  const pendingOffer = findPendingOffer(offers, applied);

  if (!pendingOffer) {
    // 레벨업 조건(코어 에너지) 없이 호출해 선택지를 무한 생성하는 것을 차단한다.
    const stageDef = await repo.getStage(session.stageId);
    if (!stageDef) throw new AppError('스테이지를 찾을 수 없습니다.', 404, 'STAGE_NOT_FOUND');
    if (!canOfferUpgrade(session.coreEnergy || 0, session.battleLevel || 1, stageDef)) {
      throw new AppError('강화를 선택할 수 있는 상태가 아닙니다.', 400, 'UPGRADE_NOT_AVAILABLE');
    }
    await createUpgradeOffer(repo, session, applied, offers);
    throw new AppError('선택지가 생성되었습니다. 다시 요청해주세요.', 400, 'CHOICES_GENERATED');
  }

  const upgrade = getUpgrade(selectedUpgradeCode);
  if (!upgrade || !pendingOffer.options.some((option) => option.upgradeId === selectedUpgradeCode)) {
    throw new AppError('유효하지 않은 선택입니다.', 400, 'INVALID_CHOICE');
  }

  const stageDef = await repo.getStage(session.stageId);
  const nextApplied = [...applied, selectedUpgradeCode];
  const selected = await repo.selectUpgradeOffer(sessionId, pendingOffer.level, selectedUpgradeCode, {
    upgradesApplied: JSON.stringify(nextApplied),
    currentCoreEnergy: Math.max(0, (session.currentCoreEnergy || 0) - (stageDef?.corePerLevel || P.DEFAULT_CORE_PER_LEVEL)),
  });
  if (!selected) throw new AppError('이미 처리된 강화 선택입니다.', 409, 'UPGRADE_ALREADY_SELECTED');

  return {
    applied: nextApplied,
    offeredChoices: offers,
    effectiveStats: applyBattleUpgrades(parseStatSnapshot(session), nextApplied, parseJsonObject<LoadoutSnapshot>(session.loadoutSnapshot)),
    selectedUpgrade: {
      id: upgrade.id, name: upgrade.name, description: upgrade.description,
      category: upgrade.category, tier: upgrade.tier, effects: upgrade.effects,
    },
  };
}

/** 선택하지 않은(적용된 옵션이 없는) 첫 번째 강화 제안 */
export function findPendingOffer(offers: UpgradeChoice[], applied: string[]): UpgradeChoice | undefined {
  return offers.find((offer) => !offer.options.some((option) => applied.includes(option.upgradeId)));
}

/** 누적 core energy 가 다음 레벨 문턱을 넘었고 최대 레벨 미만인지 */
export function canOfferUpgrade(coreEnergy: number, battleLevel: number, stageDef: { corePerLevel?: number; maxCoreEnergy?: number }): boolean {
  const corePerLevel = stageDef.corePerLevel || P.DEFAULT_CORE_PER_LEVEL;
  return coreEnergy >= battleLevel * corePerLevel
    && battleLevel < (stageDef.maxCoreEnergy || P.DEFAULT_MAX_CORE_ENERGY) / corePerLevel;
}

/**
 * 다음 레벨 강화 선택지를 시드 기반으로 생성·저장한다 (select/offer 공용).
 * 동시 요청으로 이미 저장된 경우 저장된 제안을 그대로 돌려준다.
 */
async function createUpgradeOffer(
  repo: BattleRepository,
  session: BattleSessionRecord,
  applied: string[],
  offers: UpgradeChoice[],
): Promise<{ offer: UpgradeChoice; offers: UpgradeChoice[] }> {
  const newLevel = (session.battleLevel || 1) + 1;
  const seed = parseInt(session.sessionSeed || '0') + newLevel * 1000 + (session.killsReported || 0);
  const available = ALL_UPGRADES.filter((upgrade) => {
    if (applied.includes(upgrade.id)) return false;
    const parentTier = upgrade.tier > 1
      ? ALL_UPGRADES.find((candidate) => candidate.group === upgrade.group && candidate.tier === upgrade.tier - 1)
      : null;
    return !parentTier || applied.includes(parentTier.id);
  });
  const chosen: BattleUpgradeOption[] = [];
  for (let slot = 0; slot < P.UPGRADE_CHOICES_PER_LEVEL && available.length > 0; slot += 1) {
    const idx = seededWeightedChoice(seed + slot, available);
    chosen.push({ slot, upgradeId: available[idx].id });
    available.splice(idx, 1);
  }
  if (chosen.length === 0) {
    throw new AppError('더 이상 선택할 수 있는 강화가 없습니다.', 409, 'NO_UPGRADES_AVAILABLE');
  }

  const offer: UpgradeChoice = { level: newLevel, options: chosen };
  const nextOffers = [...offers, offer];
  const saved = await repo.saveUpgradeChoices(session.id, newLevel, chosen, {
    battleLevel: newLevel,
    currentLevel: newLevel,
    offeredChoices: JSON.stringify(nextOffers),
  });
  if (saved) return { offer, offers: nextOffers };

  const latest = await repo.getSession(session.id);
  const latestOffers: UpgradeChoice[] = JSON.parse(latest?.offeredChoices || '[]');
  const pending = findPendingOffer(latestOffers, JSON.parse(latest?.upgradesApplied || '[]'));
  if (!pending) throw new AppError('강화 선택지를 저장하지 못했습니다.', 409, 'UPGRADE_OFFER_CONFLICT');
  return { offer: pending, offers: latestOffers };
}
