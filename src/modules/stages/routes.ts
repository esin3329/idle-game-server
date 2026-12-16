import { Hono } from 'hono';
import type { AppVariables } from '../../core/http/types.js';
import { getStageBosses } from '../../data/stages.js';
import { getBattleRepo } from '../../provider.js';
import { jwtAuth } from '../../shared/jwt-auth.js';
import { playerIdForUser } from '../../shared/player-identity.js';
import type { StageCacheBindings } from '../../shared/stage-cache.js';
import { listStages, stageDetails, stageRequirements } from './service.js';

const stagesRoutes = new Hono<{ Variables: Pick<AppVariables, 'userId'> }>();

stagesRoutes.get('/stages', async (c) => {
  const cached = (c.env as StageCacheBindings | undefined)?.cachedStagesBody;
  if (cached !== undefined) return c.body(cached, 200, { 'Content-Type': 'application/json' });

  const authHeader = c.req.header('Authorization');
  let userId: string | null = null;

  if (authHeader?.startsWith('Bearer ')) {
    try {
      await jwtAuth(c, async () => { userId = c.get('userId'); });
    } catch { /* Public catalog is also available without valid credentials. */ }
  }

  const playerId = userId ? await playerIdForUser(userId) : null;
  return c.json(await listStages(await getBattleRepo(), playerId, userId));
});

stagesRoutes.get('/stages/:id', async (c) => {
  const stage = await stageDetails(await getBattleRepo(), c.req.param('id'));
  if (!stage) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  return c.json(stage);
});

stagesRoutes.get('/stages/:id/bosses', (c) => c.json(getStageBosses(c.req.param('id'))));

stagesRoutes.get('/stages/:id/requirements', async (c) => {
  const details = await stageRequirements(await getBattleRepo(), c.req.param('id'));
  if (!details) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  return c.json(details);
});

export default stagesRoutes;
