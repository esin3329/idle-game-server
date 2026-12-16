import { Hono } from 'hono';
import { idempotencyGuard } from '../../shared/idempotency.js';
import { jwtAuth } from '../../shared/jwt-auth.js';
import { getCraftingRepo } from '../../provider.js';
import { playerIdForUser } from '../../shared/player-identity.js';
import { createCraftingService } from './service.js';

const service = createCraftingService({ craftingRepo: getCraftingRepo });

const craftingRoutes = new Hono<{ Variables: { userId: string; idempotencyKey: string } }>();

// ─── GET /crafting/blueprints — 설계도 카탈로그 ──

craftingRoutes.get('/crafting/blueprints', (c) => c.json(service.getCatalog()));

// ─── GET /crafting/my-blueprints — 내 설계도 ─────

craftingRoutes.get('/crafting/my-blueprints', jwtAuth, async (c) => {
  const playerId = await playerIdForUser(c.get('userId'));
  return c.json(await service.getMyBlueprints(playerId));
});

// ─── GET /crafting/queue — 제작 대기열 ─────────

craftingRoutes.get('/crafting/queue', jwtAuth, async (c) => {
  const playerId = await playerIdForUser(c.get('userId'));
  return c.json(await service.getQueue(playerId));
});

// ─── POST /crafting/:blueprintCode/start — 제작 시작 ──

craftingRoutes.post('/crafting/:blueprintCode/start', jwtAuth, idempotencyGuard, async (c) => {
  const playerId = await playerIdForUser(c.get('userId'));
  const craft = await service.start(playerId, c.req.param('blueprintCode')!, c.get('idempotencyKey'));
  return c.json(craft, 201);
});

// ─── POST /crafting/:craftId/complete — 제작 완료 ──

craftingRoutes.post('/crafting/:craftId/complete', jwtAuth, idempotencyGuard, async (c) => {
  const playerId = await playerIdForUser(c.get('userId'));
  const result = await service.complete(playerId, c.req.param('craftId')!);
  return c.json({ message: '제작 완료!', partId: result.partId, partCode: result.partCode }, 200);
});

export default craftingRoutes;
