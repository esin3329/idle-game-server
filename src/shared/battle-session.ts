export {
  startBattleSession, reportBattleEvent, offerBattleUpgrades, selectUpgrade, endBattleSession,
  abandonBattleSession, getBattleSession, getPlayerBattleStats,
} from '../modules/battle/index.js';
export type {
  BattleSessionState, UpgradeChoice, BattleEventReport, BattleEndReport, BattleReward,
  SelectedUpgradeInfo, SelectUpgradeResult,
} from '../modules/battle/index.js';
