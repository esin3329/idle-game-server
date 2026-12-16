import { Hono } from 'hono';
import type { AppEnv } from '../../core/http/types.js';
import { parseBoundedInt } from '../../core/http/validate.js';
import { getAdminRepo } from '../../provider.js';
import { idempotencyGuard } from '../../shared/idempotency.js';
import { requirePermission } from '../../shared/jwt-auth.js';
import { grantSchema, parseAdminBody } from './schemas.js';
import { canGrant, createGrant } from './service.js';

const grantsRoutes = new Hono<AppEnv>();

grantsRoutes.post('/users/:id/grants', idempotencyGuard, requirePermission('admin.grants.low'), async (c) => {
  const targetUserId = c.req.param('id')!;
  const body = await parseAdminBody(c, grantSchema);
  if (body instanceof Response) return body;

  if (!await canGrant(c.get('role'), body.amount)) {
    return c.json({ error: '고액 지급은 관리자 권한이 필요합니다.', code: 'FORBIDDEN' }, 403);
  }
  const repo = await getAdminRepo();
  if (!await repo.getUserDetail(targetUserId)) {
    return c.json({ error: '대상 사용자를 찾을 수 없습니다.', code: 'NOT_FOUND' }, 404);
  }
  return c.json(await createGrant(targetUserId, c.get('userId'), c.get('idempotencyKey'), body), 201);
});

grantsRoutes.get('/grants', requirePermission('admin.grants.read'), async (c) => {
  const repo = await getAdminRepo();
  const limit = parseBoundedInt(c.req.query('limit'), 50, 1, 200);
  const offset = parseBoundedInt(c.req.query('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
  const targetUserId = c.req.query('userId');
  const grants = await repo.listGrants(limit, offset, targetUserId);
  return c.json({ grants, limit, offset });
});

export default grantsRoutes;
