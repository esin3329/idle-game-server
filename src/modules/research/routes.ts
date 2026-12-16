import { Hono } from 'hono';
import { jwtAuth } from '../../shared/jwt-auth.js';
import { getResearchRepo } from '../../provider.js';
import { idempotencyGuard } from '../../shared/idempotency.js';
import { playerIdForUser } from '../../shared/player-identity.js';
import { logger } from '../../shared/logger.js';
import { createResearchService } from './service.js';

const service = createResearchService({ researchRepo: getResearchRepo });

const researchRoutes = new Hono<{ Variables: { userId: string; idempotencyKey: string } }>();

// ─── GET /research — 연구 트리 전체 조회 ──────────

researchRoutes.get('/research', (c) => c.json(service.getCatalog()));

// ─── GET /research/my — 내 연구 현황 (JWT) ────────

researchRoutes.get('/research/my', jwtAuth, async (c) => {
  const playerId = await playerIdForUser(c.get('userId'));
  return c.json(await service.getMyTree(playerId));
});

// ─── POST /research/:code/levelup — 연구 레벨업 ───

researchRoutes.post('/research/:code/levelup', jwtAuth, idempotencyGuard, async (c) => {
  const userId = c.get('userId');
  const playerId = await playerIdForUser(userId);
  const code = c.req.param('code')!;
  const result = await service.levelUp(playerId, code, c.get('idempotencyKey'));

  logger.info({ userId, playerId, code, level: result.research.level, cost: result.cost, event: 'research_levelup' }, 'Research level up');

  return c.json(result);
});

// ─── POST /research/reset — 연구 초기화 (JWT) ────

researchRoutes.post('/research/reset', jwtAuth, idempotencyGuard, async (c) => {
  const playerId = await playerIdForUser(c.get('userId'));
  await service.reset(playerId);
  return c.json({ status: 'ok' });
});

export default researchRoutes;
