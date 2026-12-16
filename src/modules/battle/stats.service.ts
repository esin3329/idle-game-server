import { getPartsRepo, getResearchRepo } from '../../provider.js';
import { logger } from '../../shared/logger.js';
import { computeBattleLoadoutStats, DEFAULT_MECH_STATS } from '../../shared/mecha-stats.js';
import type { BattleLoadoutStats, MechaStatSnapshot } from '../../shared/mecha-stats.js';
import type { EquipSlot, PlayerPart, PlayerResearch } from '../../types.js';

export function parseJsonObject<T extends object>(value: unknown): T {
  if (typeof value === 'string') return JSON.parse(value || '{}') as T;
  return (value ?? {}) as T;
}

export function parseStatSnapshot(session: { statSnapshot?: unknown }): MechaStatSnapshot {
  const snap = parseJsonObject<Partial<MechaStatSnapshot>>(session.statSnapshot);
  return {
    attackPower: snap.attackPower || DEFAULT_MECH_STATS.attackPower,
    attackSpeed: snap.attackSpeed || DEFAULT_MECH_STATS.attackSpeed,
    moveSpeed: snap.moveSpeed || DEFAULT_MECH_STATS.moveSpeed,
    dashCooldown: snap.dashCooldown || DEFAULT_MECH_STATS.dashCooldown,
    ultimatePower: snap.ultimatePower || DEFAULT_MECH_STATS.ultimatePower,
    ultimateCooldown: snap.ultimateCooldown || DEFAULT_MECH_STATS.ultimateCooldown,
    maxHp: snap.maxHp || DEFAULT_MECH_STATS.maxHp,
  };
}

/** 플레이어의 장착 파츠·연구를 반영한 전투 스탯. 파츠/연구 저장소 조회 실패 시 baseStats 로 대체한다. */
export async function getPlayerBattleStats(playerId: string, mechStats?: Partial<MechaStatSnapshot> | null): Promise<BattleLoadoutStats> {
  const baseStats = parseStatSnapshot({ statSnapshot: mechStats ?? {} });
  let equipped: EquipSlot | null = null;
  let inventory: PlayerPart[] = [];
  let research: PlayerResearch[] = [];
  try {
    const partsRepo = await getPartsRepo();
    [equipped, inventory] = await Promise.all([partsRepo.getEquipped(playerId), partsRepo.getInventory(playerId)]);
  } catch (err) {
    logger.warn({ playerId, err, event: 'battle_parts_unavailable' }, 'Parts lookup failed; using base stats');
  }
  try {
    research = await (await getResearchRepo()).getAll(playerId);
  } catch (err) {
    logger.warn({ playerId, err, event: 'battle_research_unavailable' }, 'Research lookup failed; using base stats');
  }
  return computeBattleLoadoutStats(baseStats, equipped, inventory, research);
}
