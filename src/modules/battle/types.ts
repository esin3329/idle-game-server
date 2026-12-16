import type { BattleUpgradeOption } from '../../core/ports/battle.port.js';
import type { UpgradeStatEffect } from '../../data/upgrades.js';
import type {
  MechaStatSnapshot, EffectiveBattleStats, LoadoutSnapshot, ResearchSnapshot,
} from '../../shared/mecha-stats.js';

export interface BattleSessionState {
  id: string; playerId: string; userId: string; stageId: string;
  status: string; coreEnergy: number; battleLevel: number;
  killsReported: number; scrapAccumulated: number;
  upgradesApplied: string[]; offeredChoices: UpgradeChoice[];
  bossDefeated: string[]; highestBossSequence: number;
  statSnapshot: MechaStatSnapshot;
  loadoutSnapshot: LoadoutSnapshot; researchSnapshot: ResearchSnapshot;
  sessionSeed: string; contentVersion: string;
  startTime: string; endTime?: string; expiresAt: string;
  reward?: BattleReward;
}

export interface UpgradeChoice {
  level: number; options: BattleUpgradeOption[];
}

export interface BattleEventReport {
  sequence: number; killsDelta: number; coreEnergyDelta: number; bossId?: string;
  elapsedSeconds: number;
}

export interface BattleEndReport {
  totalKills: number; totalCoreEnergy: number;
  bossDefeated: string[]; elapsedSeconds: number;
}

export interface BattleReward {
  scrap: number; blueprint?: string; part?: string;
}

export interface SelectedUpgradeInfo {
  id: string; name: string; description: string; category: string; tier: number;
  effects: UpgradeStatEffect;
}

export interface SelectUpgradeResult {
  applied: string[]; offeredChoices: UpgradeChoice[];
  effectiveStats: EffectiveBattleStats; selectedUpgrade: SelectedUpgradeInfo;
}
