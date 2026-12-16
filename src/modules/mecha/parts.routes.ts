import { Hono } from 'hono';
import { jwtAuth } from '../../shared/jwt-auth.js';
import { idempotencyGuard } from '../../shared/idempotency.js';
import { validateJson } from '../../shared/validator.js';
import { playerIdForUser } from '../../shared/player-identity.js';
import { getPartsRepo, getMechaConfigRepo } from '../../provider.js';
import { ALL_PARTS, getFrame, getWeapon, getCore, getModule } from '../../data/parts.js';
import { NotFoundError } from '../../shared/errors.js';
import { partCodeSchema, type PartCodeInput } from './schemas.js';
import { createMechaService } from './service.js';

const service = createMechaService({ partsRepo: getPartsRepo, configRepo: getMechaConfigRepo });

const partsRoutes = new Hono<{ Variables: { userId: string; parsedBody: unknown } }>();

// ─── GET /parts — 전체 파츠 카탈로그 ───────────────

partsRoutes.get('/parts', (c) => c.json(ALL_PARTS));

// ─── GET /parts/my — 내 인벤토리 (JWT) ─────────────
// /parts/:code 보다 먼저 등록 (my를 code로 오인 방지)

partsRoutes.get('/parts/my', jwtAuth, async (c) => {
  const playerId = await playerIdForUser(c.get('userId'));
  return c.json(await service.getMyParts(playerId));
});

// ─── GET /parts/:code — 단일 파츠 정보 ─────────────

partsRoutes.get('/parts/:code', (c) => {
  const code = c.req.param('code')!;
  const frame = getFrame(code);
  if (frame) return c.json({ type: 'frame', ...frame });
  const weapon = getWeapon(code);
  if (weapon) return c.json({ type: 'weapon', ...weapon });
  const core = getCore(code);
  if (core) return c.json({ type: 'core', ...core });
  const mod = getModule(code);
  if (mod) return c.json({ type: 'module', ...mod });
  throw new NotFoundError('파츠');
});

// ─── POST /parts/equip (JWT) ────────────────────────

partsRoutes.post('/parts/equip', jwtAuth, idempotencyGuard, validateJson(partCodeSchema), async (c) => {
  const playerId = await playerIdForUser(c.get('userId'));
  const { partCode } = c.get('parsedBody') as PartCodeInput;
  return c.json(await service.equip(playerId, partCode));
});

// ─── POST /parts/upgrade (JWT) ──────────────────────

partsRoutes.post('/parts/upgrade', jwtAuth, idempotencyGuard, validateJson(partCodeSchema), async (c) => {
  const playerId = await playerIdForUser(c.get('userId'));
  const { partCode } = c.get('parsedBody') as PartCodeInput;
  return c.json(await service.upgrade(playerId, partCode));
});

export default partsRoutes;
