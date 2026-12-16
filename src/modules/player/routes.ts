/**
 * Player / Economy HTTP 라우트 (`/api/players*`, `/api/wallet`, `/api/rankings`)
 *
 * provider.ts 로 활성 저장소(JSON 또는 Postgres)를 해석해 서비스에 주입한다.
 */
import { Hono } from 'hono';
import { jwtAuth } from '../../shared/jwt-auth.js';
import { idempotencyGuard } from '../../shared/idempotency.js';
import { rateLimit } from '../../shared/rate-limit.js';
import { requirePlayerOwnership } from '../../shared/player-identity.js';
import { getRepo, getWalletRepo, getAuthRepo, getResearchRepo, getWalletRepoMode } from '../../provider.js';
import type { TransactionRunner } from '../../core/ports/economy.port.js';
import { createPlayerService, type PlayerService } from './service.js';
import { toPublicPlayerDto } from './dto.js';
import { createPlayerSchema, parseOptionalPagination, validateJson, validatePlayerId } from './schemas.js';

type PlayerRouteEnv = {
  Variables: {
    parsedBody: { nickname: string };
    userId: string;
    idempotencyKey: string;
  };
};

/** Postgres: `withTransaction` (joins an outer tracked TX); JSON: direct call. */
const transaction: TransactionRunner = async (fn) => {
  if (getWalletRepoMode() !== 'postgres') return fn();
  const { withTransaction } = await import('../../core/db/postgres.js');
  return withTransaction(fn);
};

async function playerService(): Promise<PlayerService> {
  const [playerRepo, walletRepo] = await Promise.all([getRepo(), getWalletRepo()]);
  return createPlayerService({
    playerRepo,
    walletRepo,
    researchRepo: getResearchRepo,
    authRepo: getAuthRepo,
    transaction,
  });
}

export const playerRoutes = new Hono<PlayerRouteEnv>();

// ─── 플레이어 ──────────────────────────────────────

playerRoutes.post('/players', validateJson(createPlayerSchema), async (c) => {
  const { nickname } = c.get('parsedBody');
  const created = await (await playerService()).createPlayer(nickname);
  return c.json(created, 201);
});

playerRoutes.get('/players/:id', validatePlayerId, async (c) => {
  const player = await (await playerService()).getPlayer(c.req.param('id')!);
  return c.json(toPublicPlayerDto(player));
});

playerRoutes.get('/players', async (c) => {
  const page = parseOptionalPagination(c.req.query('limit'), c.req.query('offset'));
  return c.json(await (await playerService()).listPlayers(page));
});

// ─── Claim ─────────────────────────────────────────
// NOTE: idempotencyGuard 를 rateLimit 보다 앞에 둔다. 같은 Idempotency-Key 재시도(Unity 클라이언트 재전송)는
// 캐시된 응답을 재생해야 하며 429 로 막히면 안 된다 (integration.test.ts / security.test.ts 계약).

playerRoutes.post('/players/:id/claim', validatePlayerId, jwtAuth, idempotencyGuard, rateLimit(1, 1000), async (c) => {
  const id = await requirePlayerOwnership(c.get('userId'), c.req.param('id')!);
  return c.json(await (await playerService()).claim(id, c.get('idempotencyKey')));
});

playerRoutes.get('/players/:id/claim', validatePlayerId, async (c) => {
  return c.json(await (await playerService()).getClaimPreview(c.req.param('id')!));
});

// ─── 업그레이드 ────────────────────────────────────

playerRoutes.get('/players/:id/upgrade', validatePlayerId, async (c) => {
  return c.json(await (await playerService()).getUpgradeInfo(c.req.param('id')!));
});

playerRoutes.post('/players/:id/upgrade', validatePlayerId, jwtAuth, idempotencyGuard, rateLimit(2, 1000), async (c) => {
  const id = await requirePlayerOwnership(c.get('userId'), c.req.param('id')!);
  return c.json(await (await playerService()).upgrade(id, c.get('idempotencyKey')));
});

// ─── 방치 보상 ─────────────────────────────────────

playerRoutes.get('/players/:id/idle-rewards', validatePlayerId, async (c) => {
  return c.json(await (await playerService()).getIdleRewards(c.req.param('id')!));
});

// ─── 지갑 ──────────────────────────────────────────

playerRoutes.get('/wallet', jwtAuth, async (c) => {
  return c.json(await (await playerService()).getWallet(c.get('userId')));
});

// ─── 랭킹 ──────────────────────────────────────────

playerRoutes.get('/rankings', async (c) => {
  const page = parseOptionalPagination(c.req.query('limit'), c.req.query('offset'));
  return c.json(await (await playerService()).getRankings(page));
});

export default playerRoutes;
