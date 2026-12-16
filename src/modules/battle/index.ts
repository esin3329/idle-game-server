export { default as battleRoutes } from './routes.js';
export { default as upgradesRoutes } from './upgrades.routes.js';
export { startBattleSession } from './start.service.js';
export { reportBattleEvent, abandonBattleSession, getBattleSession } from './progress.service.js';
export { offerBattleUpgrades, selectUpgrade } from './upgrade.service.js';
export { endBattleSession } from './finish.service.js';
export { getPlayerBattleStats } from './stats.service.js';
export type {
  BattleSessionState, UpgradeChoice, BattleEventReport, BattleEndReport, BattleReward,
  SelectedUpgradeInfo, SelectUpgradeResult,
} from './types.js';
