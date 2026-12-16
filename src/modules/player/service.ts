/**
 * Player 서비스 — 저장소/트랜잭션을 DI로 주입받는 순수 비즈니스 로직.
 *
 * routes.ts 는 provider.ts 로 활성 저장소(JSON/Postgres)를 해석해 주입하고,
 * 단위 테스트는 memory.repository.ts 구현체를 직접 주입한다.
 */
import type { Player } from '../../types.js';
import type { PlayerRepository, PlayerRankingEntry } from '../../core/ports/player.port.js';
import type { WalletRepository, TransactionRunner } from '../../core/ports/economy.port.js';
import type { ResearchRepository } from '../../core/ports/research.port.js';
import type { AuthRepository } from '../../core/ports/auth.port.js';
import { NotFoundError, InsufficientResourceError, AppError } from '../../shared/errors.js';
import {
  calculateProduction,
  calcResearchBonus,
  calcUpgradeCost,
  DEFAULT_RESEARCH_BONUS,
  GAME,
  type ResearchBonus,
} from '../../shared/game-math.js';
import { logger as defaultLogger } from '../../shared/logger.js';
import { createEconomyService } from '../economy/service.js';
import { toPublicPlayerDto } from './dto.js';
import type {
  PublicPlayer,
  ClaimResponse,
  UpgradeResponse,
  ClaimPreviewResponse,
  UpgradeInfoResponse,
  IdleRewardsResponse,
  WalletResponse,
} from './dto.js';
import { applyPagination, type Pagination } from './schemas.js';

type Lazy<T> = T | (() => Promise<T>);

export type ResearchLookup = Pick<ResearchRepository, 'getAll'>;
export type ProfileLookup = Pick<AuthRepository, 'findProfileByUserId'>;

export interface PlayerServiceDeps {
  playerRepo: PlayerRepository;
  walletRepo: WalletRepository;
  /** Research levels for bonuses; failures fall back to `DEFAULT_RESEARCH_BONUS`. */
  researchRepo?: Lazy<ResearchLookup>;
  /** Required for `getWallet(userId)`. */
  authRepo?: Lazy<ProfileLookup>;
  /** Atomic runner (Postgres `withTransaction`); defaults to a direct call. */
  transaction?: TransactionRunner;
  logger?: Pick<typeof defaultLogger, 'info'>;
}

export interface PlayerService {
  createPlayer(nickname: string): Promise<PublicPlayer>;
  getPlayer(id: string): Promise<Player>;
  listPlayers(page?: Pagination): Promise<PublicPlayer[]>;
  findByNickname(nickname: string): Promise<Player | undefined>;
  getClaimPreview(id: string): Promise<ClaimPreviewResponse>;
  claim(id: string, idempotencyKey: string): Promise<ClaimResponse>;
  getUpgradeInfo(id: string): Promise<UpgradeInfoResponse>;
  upgrade(id: string, idempotencyKey: string): Promise<UpgradeResponse>;
  getIdleRewards(id: string): Promise<IdleRewardsResponse>;
  getWallet(userId: string): Promise<WalletResponse>;
  getRankings(page?: Pagination): Promise<PlayerRankingEntry[]>;
}

async function resolveLazy<T>(value: Lazy<T> | undefined): Promise<T | undefined> {
  if (value === undefined) return undefined;
  return typeof value === 'function' ? (value as () => Promise<T>)() : value;
}

const walletNotFound = () => new AppError('지갑을 찾을 수 없습니다.', 404, 'WALLET_NOT_FOUND');

export function createPlayerService(deps: PlayerServiceDeps): PlayerService {
  const { playerRepo, walletRepo } = deps;
  const log = deps.logger ?? defaultLogger;
  const economy = createEconomyService({ walletRepo, transaction: deps.transaction });

  /** Player 저장 모델 + 지갑(잔액/EPS/lastClaimedAt) 병합 */
  async function requirePlayer(id: string): Promise<Player> {
    const player = await playerRepo.getPlayer(id);
    if (!player) throw new NotFoundError('플레이어');
    const wallet = await economy.getBalance(id);
    if (!wallet) throw walletNotFound();
    return {
      ...player,
      electricity: wallet.balance,
      electricityPerSecond: wallet.electricityPerSecond,
      lastClaimedAt: wallet.lastClaimedAt,
    };
  }

  async function playersWithWallet(page?: Pagination): Promise<Player[]> {
    if (playerRepo.listWithWallets) {
      return playerRepo.listWithWallets(page);
    }
    const players = await playerRepo.getAllPlayers();
    const balances = await economy.getBalances(players.map((player) => player.id));
    const balancesByPlayerId = new Map(balances.map((balance) => [balance.playerId, balance]));
    const merged = players.map((player) => {
      const balance = balancesByPlayerId.get(player.id);
      if (!balance) throw walletNotFound();
      return {
        ...player,
        electricity: balance.balance,
        electricityPerSecond: balance.electricityPerSecond,
        lastClaimedAt: balance.lastClaimedAt,
      };
    });
    return applyPagination(merged, page);
  }

  async function getResearchBonus(playerId: string): Promise<ResearchBonus> {
    try {
      const researchRepo = await resolveLazy(deps.researchRepo);
      if (!researchRepo) return DEFAULT_RESEARCH_BONUS;
      const allResearch = await researchRepo.getAll(playerId);
      const level = (code: string) => allResearch.find((r) => r.code === code)?.level || 0;
      return calcResearchBonus(
        level('prod_passive'),
        level('prod_cap'),
        level('util_idle_reward'),
        level('prod_eff_1'),
        level('prod_eff_2'),
        level('util_claim_bonus'),
        level('econ_upgrade_discount_1'),
        level('econ_upgrade_discount_2'),
      );
    } catch {
      return DEFAULT_RESEARCH_BONUS;
    }
  }

  async function findByNickname(nickname: string): Promise<Player | undefined> {
    if (playerRepo.findByNickname) return playerRepo.findByNickname(nickname);
    const allPlayers = await playerRepo.getAllPlayers();
    return allPlayers.find((p) => p.nickname === nickname);
  }

  async function productionFor(id: string) {
    const player = await requirePlayer(id);
    const researchBonus = await getResearchBonus(id);
    const production = calculateProduction(player.lastClaimedAt, player.electricityPerSecond, researchBonus);
    return { player, production };
  }

  return {
    findByNickname,

    async createPlayer(nickname) {
      if (await findByNickname(nickname)) {
        throw new AppError('이미 사용 중인 닉네임입니다.', 409, 'NICKNAME_CONFLICT');
      }
      const now = new Date().toISOString();
      const player = await playerRepo.createPlayer({
        id: crypto.randomUUID(),
        nickname,
        apiKey: crypto.randomUUID(),
        electricity: 0,
        electricityPerSecond: GAME.BASE_ELECTRICITY_PER_SECOND,
        lastClaimedAt: now,
        createdAt: now,
        updatedAt: now,
      });
      return toPublicPlayerDto(player);
    },

    getPlayer: requirePlayer,

    async listPlayers(page) {
      const players = await playersWithWallet(page);
      return players.map(toPublicPlayerDto);
    },

    async getClaimPreview(id) {
      const { player, production } = await productionFor(id);
      return {
        pending: production.produced,
        elapsedSeconds: production.elapsed,
        maxCapped: production.maxCapped,
        electricityPerSecond: player.electricityPerSecond,
      };
    },

    async claim(id, idempotencyKey) {
      const { player, production } = await productionFor(id);
      const { elapsed: elapsedSeconds, produced, maxCapped } = production;

      if (elapsedSeconds <= 0) {
        return { player: toPublicPlayerDto(player), claimed: 0, elapsedSeconds: 0, maxCapped: false };
      }

      const nowISO = new Date().toISOString();
      const adjusted = await economy.atomically(async () => {
        const result = await economy.adjustBalance({
          playerId: id,
          amount: produced,
          source: 'claim',
          idempotencyKey,
          currency: 'electricity',
          reason: '방치 생산 수집',
          referenceType: 'player',
          referenceId: id,
        });
        if (!result.success) throw new AppError('이미 처리된 청구 요청입니다.', 409, 'DUPLICATE_REQUEST');
        await economy.updateLastClaimedAt(id, nowISO);
        return result;
      });

      log.info({ playerId: id, claimed: produced, elapsed: elapsedSeconds, event: 'claim' });

      return {
        player: toPublicPlayerDto({ ...player, electricity: adjusted.balanceAfter, lastClaimedAt: nowISO }),
        claimed: produced,
        elapsedSeconds,
        maxCapped,
      };
    },

    async getUpgradeInfo(id) {
      const player = await requirePlayer(id);
      const cost = calcUpgradeCost(player.electricityPerSecond, await getResearchBonus(id));
      return {
        currentElectricityPerSecond: player.electricityPerSecond,
        nextElectricityPerSecond: player.electricityPerSecond + 1,
        cost,
        canAfford: player.electricity >= cost,
      };
    },

    async upgrade(id, idempotencyKey) {
      const player = await requirePlayer(id);
      const cost = calcUpgradeCost(player.electricityPerSecond, await getResearchBonus(id));
      if (player.electricity < cost) {
        throw new InsufficientResourceError('전기', cost, player.electricity);
      }

      const nextEps = player.electricityPerSecond + 1;
      const adjusted = await economy.atomically(async () => {
        const result = await economy.adjustBalance({
          playerId: id,
          amount: -cost,
          source: 'upgrade',
          idempotencyKey,
          currency: 'electricity',
          reason: 'EPS 업그레이드 비용',
          referenceType: 'player',
          referenceId: id,
        });
        if (!result.success) throw new AppError('이미 처리된 업그레이드 요청입니다.', 409, 'DUPLICATE_REQUEST');
        await economy.updateEps(id, nextEps);
        return result;
      });

      log.info({ playerId: id, cost, newEps: nextEps, event: 'upgrade' });

      return {
        player: toPublicPlayerDto({ ...player, electricity: adjusted.balanceAfter, electricityPerSecond: nextEps }),
        cost,
        newElectricityPerSecond: nextEps,
      };
    },

    async getIdleRewards(id) {
      const { player, production } = await productionFor(id);
      const elapsedSeconds = production.elapsed;
      const hours = Math.floor(elapsedSeconds / 3600);
      const minutes = Math.floor((elapsedSeconds % 3600) / 60);
      const seconds = elapsedSeconds % 60;
      return {
        offlineTime: `${hours}h ${minutes}m ${seconds}s`,
        pendingReward: production.produced,
        electricityPerSecond: player.electricityPerSecond,
        maxCapped: production.maxCapped,
        maxIdleHours: GAME.MAX_IDLE_SECONDS / 3600,
      };
    },

    async getWallet(userId) {
      const authRepo = await resolveLazy(deps.authRepo);
      const profile = authRepo ? await authRepo.findProfileByUserId(userId) : undefined;
      if (!profile) throw new NotFoundError('플레이어');
      const balance = await economy.getBalance(profile.playerId);
      if (!balance) throw new NotFoundError('지갑');
      return {
        playerId: profile.playerId,
        electricity: balance.balance,
        scrap: balance.scrap,
        electricityPerSecond: balance.electricityPerSecond,
      };
    },

    async getRankings(page) {
      if (playerRepo.listRankings) {
        return playerRepo.listRankings({ ...page, maxIdleSeconds: GAME.MAX_IDLE_SECONDS });
      }
      // Fallback (e.g. JSON mode): legacy in-memory calculation, stable sort by totalWealth DESC.
      const players = await playersWithWallet();
      const rankings = players
        .map((player) => {
          const { produced: pending } = calculateProduction(player.lastClaimedAt, player.electricityPerSecond);
          return {
            id: player.id,
            nickname: player.nickname,
            electricity: player.electricity,
            electricityPerSecond: player.electricityPerSecond,
            totalWealth: player.electricity + pending,
          };
        })
        .sort((a, b) => b.totalWealth - a.totalWealth);
      return applyPagination(rankings, page);
    },
  };
}
