import { z } from 'zod';
import type { BattleEndReport, BattleEventReport } from './types.js';

const stageMessage = 'stageCode가 필요합니다.';
const upgradeMessage = 'selectedUpgradeCode가 필요합니다.';
const sequenceMessage = 'sequence가 필요합니다 (1 이상).';
const deltaMessage = 'killsDelta와 coreEnergyDelta는 숫자여야 합니다.';
const elapsedSeconds = z.number({ error: 'elapsedSeconds는 숫자여야 합니다.' });
const bossesMessage = 'bossDefeated는 문자열 배열이어야 합니다.';

export const startBattleSchema = z.object({
  stageCode: z.string({ error: stageMessage }).min(1, stageMessage),
}, { error: stageMessage });

export const selectUpgradeSchema = z.object({
  selectedUpgradeCode: z.string({ error: upgradeMessage }).min(1, upgradeMessage),
}, { error: upgradeMessage });

// Type-check the payload here. The service assigns the existing domain-specific
// error codes to impossible totals, timing, and boss reports.
export const battleProgressSchema = z.object({
  sequence: z.int({ error: sequenceMessage }).positive(sequenceMessage),
  killsDelta: z.number({ error: deltaMessage }),
  coreEnergyDelta: z.number({ error: deltaMessage }),
  elapsedSeconds,
  bossId: z.string({ error: 'bossId는 문자열이어야 합니다.' }).optional(),
}, { error: sequenceMessage }) satisfies z.ZodType<BattleEventReport>;

export const finishBattleSchema = z.object({
  totalKills: z.number({ error: 'totalKills는 숫자여야 합니다.' }),
  totalCoreEnergy: z.number({ error: 'totalCoreEnergy는 숫자여야 합니다.' }),
  bossDefeated: z.array(z.string({ error: bossesMessage }), { error: bossesMessage }),
  elapsedSeconds,
}, { error: '전투 종료 보고가 필요합니다.' }) satisfies z.ZodType<BattleEndReport>;
