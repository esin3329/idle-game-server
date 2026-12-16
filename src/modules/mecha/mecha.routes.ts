import { Hono } from 'hono';
import { jwtAuth } from '../../shared/jwt-auth.js';
import { validateJson } from '../../shared/validator.js';
import { getMechaConfigRepo, getPartsRepo, getBattleRepo } from '../../provider.js';
import { playerIdForUser } from '../../shared/player-identity.js';
import { getPlayerBattleStats } from '../../shared/battle-session.js';
import { createConfigSchema, updateConfigSchema, type CreateConfigInput, type UpdateConfigInput } from './schemas.js';
import { createMechaService } from './service.js';

const service = createMechaService({ partsRepo: getPartsRepo, configRepo: getMechaConfigRepo });

const mechaRoutes = new Hono<{ Variables: { userId: string; parsedBody: unknown } }>();

// ─── GET /mecha/configs ─────────────────────────────

mechaRoutes.get('/mecha/configs', jwtAuth, async (c) => {
  const playerId = await playerIdForUser(c.get('userId'));
  return c.json(await service.listConfigs(playerId));
});

// ─── POST /mecha/configs ────────────────────────────

mechaRoutes.post('/mecha/configs', jwtAuth, validateJson(createConfigSchema), async (c) => {
  const playerId = await playerIdForUser(c.get('userId'));
  const config = await service.createConfig(playerId, c.get('parsedBody') as CreateConfigInput);
  return c.json(config, 201);
});

// ─── PUT /mecha/configs/:id ─────────────────────────

mechaRoutes.put('/mecha/configs/:id', jwtAuth, validateJson(updateConfigSchema), async (c) => {
  const playerId = await playerIdForUser(c.get('userId'));
  const config = await service.updateConfig(playerId, c.req.param('id')!, c.get('parsedBody') as UpdateConfigInput);
  return c.json(config);
});

// ─── POST /mecha/configs/:id/activate ───────────────

mechaRoutes.post('/mecha/configs/:id/activate', jwtAuth, async (c) => {
  const playerId = await playerIdForUser(c.get('userId'));
  return c.json(await service.activateConfig(playerId, c.req.param('id')!));
});

// ─── DELETE /mecha/configs/:id ──────────────────────

mechaRoutes.delete('/mecha/configs/:id', jwtAuth, async (c) => {
  const playerId = await playerIdForUser(c.get('userId'));
  await service.deleteConfig(playerId, c.req.param('id')!);
  return c.json({ status: 'ok' });
});

// ─── GET /mecha/parts — 보유 파츠 상세 조회 ─────

mechaRoutes.get('/mecha/parts', jwtAuth, async (c) => {
  const playerId = await playerIdForUser(c.get('userId'));
  return c.json(await service.getPartDetails(playerId, c.req.query('type')));
});

// ─── GET /mecha/stats — 장착 파츠·연구 반영 전투 스탯 ─────

mechaRoutes.get('/mecha/stats', jwtAuth, async (c) => {
  const playerId = await playerIdForUser(c.get('userId'));
  const mechStats = await (await getBattleRepo()).getMechStats(playerId);
  return c.json(await getPlayerBattleStats(playerId, mechStats));
});

export default mechaRoutes;
