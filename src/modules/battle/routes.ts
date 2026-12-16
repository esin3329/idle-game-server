import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppEnv } from '../../core/http/types.js';
import { AppError } from '../../shared/errors.js';
import { idempotencyGuard } from '../../shared/idempotency.js';
import { jwtAuth } from '../../shared/jwt-auth.js';
import { logger } from '../../shared/logger.js';
import { rateLimit } from '../../shared/rate-limit.js';
import { endBattleSession } from './finish.service.js';
import { abandonBattleSession, getBattleSession, reportBattleEvent } from './progress.service.js';
import { battleProgressSchema, finishBattleSchema, selectUpgradeSchema, startBattleSchema } from './schemas.js';
import { startBattleSession } from './start.service.js';
import { offerBattleUpgrades, selectUpgrade } from './upgrade.service.js';

const battleRoutes = new Hono<AppEnv>();

battleRoutes.post('/battles/start', jwtAuth, idempotencyGuard, async (c) => {
  const body = startBattleSchema.safeParse(await c.req.json());
  if (!body.success) return c.json({ error: body.error.issues[0].message, code: 'BAD_REQUEST' }, 400);
  return c.json(await startBattleSession(c.get('userId'), body.data.stageCode), 201);
});

battleRoutes.get('/battles/:sessionId', jwtAuth, async (c) => {
  return c.json(await getBattleSession(c.req.param('sessionId')!, c.get('userId')));
});

// Successful retries must reach the idempotency cache before the rate limiter.
battleRoutes.post(
  '/battles/:sessionId/progress',
  jwtAuth,
  idempotencyGuard,
  rateLimit(5, 1000),
  bodyLimit({ maxSize: 4 * 1024 }),
  async (c) => {
    const body = battleProgressSchema.safeParse(await c.req.json());
    if (!body.success) return c.json({ error: body.error.issues[0].message, code: 'BAD_REQUEST' }, 400);
    return c.json(await reportBattleEvent(c.req.param('sessionId')!, c.get('userId'), body.data));
  },
);

battleRoutes.post('/battles/:sessionId/upgrades/offer', jwtAuth, idempotencyGuard, async (c) => {
  return c.json(await offerBattleUpgrades(c.req.param('sessionId')!, c.get('userId')));
});

battleRoutes.post('/battles/:sessionId/upgrades/select', jwtAuth, idempotencyGuard, async (c) => {
  const body = selectUpgradeSchema.safeParse(await c.req.json());
  if (!body.success) return c.json({ error: body.error.issues[0].message, code: 'BAD_REQUEST' }, 400);
  try {
    return c.json(await selectUpgrade(c.req.param('sessionId')!, c.get('userId'), body.data.selectedUpgradeCode));
  } catch (err) {
    // The generated offer must be available on retry despite this 400 response.
    if (err instanceof AppError && err.code === 'CHOICES_GENERATED') {
      c.set('commitOnError', true);
      const requestId = c.get('requestId') || c.res.headers.get('X-Request-Id');
      return c.json({ error: err.message, code: err.code, ...(requestId ? { requestId } : {}) }, 400);
    }
    throw err;
  }
});

battleRoutes.post('/battles/:sessionId/abandon', jwtAuth, idempotencyGuard, async (c) => {
  await abandonBattleSession(c.req.param('sessionId')!, c.get('userId'));
  return c.json({ status: 'abandoned' });
});

battleRoutes.post(
  '/battles/:sessionId/finish',
  jwtAuth,
  idempotencyGuard,
  rateLimit(1, 5000),
  async (c) => {
    const sessionId = c.req.param('sessionId')!;
    const userId = c.get('userId');
    const body = finishBattleSchema.safeParse(await c.req.json());
    if (!body.success) return c.json({ error: body.error.issues[0].message, code: 'BAD_REQUEST' }, 400);
    const result = await endBattleSession(sessionId, userId, body.data);
    logger.info({ userId, sessionId, reward: result.reward, event: 'battle_complete' }, 'Battle finished');
    return c.json(result);
  },
);

export default battleRoutes;
