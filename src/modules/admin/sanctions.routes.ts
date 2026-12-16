import { Hono } from 'hono';
import type { AppEnv } from '../../core/http/types.js';
import type { Context } from 'hono';
import { getAdminRepo } from '../../provider.js';
import { AppError } from '../../shared/errors.js';
import { idempotencyGuard } from '../../shared/idempotency.js';
import { requirePermission } from '../../shared/jwt-auth.js';
import { auditLog } from '../../shared/logger.js';
import { parseAdminBody, reasonSchema, sanctionExpirySchema, sanctionSchema } from './schemas.js';
import { createSanction, hasAnyPermission, setUserSuspended } from './service.js';

const sanctionsRoutes = new Hono<AppEnv>();

async function changeSuspension(c: Context<AppEnv>, suspended: boolean) {
  const body = await parseAdminBody(c, reasonSchema);
  if (body instanceof Response) return body;
  const updated = await setUserSuspended(c.req.param('id')!, c.get('userId'), body.reason, suspended);
  if (!updated) return c.json({ error: '사용자를 찾을 수 없습니다.', code: 'NOT_FOUND' }, 404);
  return c.json({ status: suspended ? 'suspended' : 'active' });
}

sanctionsRoutes.put('/users/:id/suspend', idempotencyGuard, requirePermission('admin.sanctions.write'),
  (c) => changeSuspension(c, true));

sanctionsRoutes.put('/users/:id/unsuspend', idempotencyGuard, requirePermission('admin.sanctions.write'),
  (c) => changeSuspension(c, false));

sanctionsRoutes.get('/users/:id/sanctions', requirePermission('admin.sanctions.read'), async (c) => {
  const userId = c.req.param('id')!;
  const repo = await getAdminRepo();
  const sanctions = await repo.getUserSanctions(userId);
  return c.json({ sanctions });
});

sanctionsRoutes.post('/users/:id/sanctions', idempotencyGuard, async (c) => {
  if (!await hasAnyPermission(c.get('role'), ['admin.sanctions.write', 'admin.users.write'])) {
    throw new AppError('권한이 없습니다.', 403, 'FORBIDDEN');
  }
  const userId = c.req.param('id')!;
  const now = new Date();
  const body = await parseAdminBody(c, sanctionSchema);
  if (body instanceof Response) return body;

  const repo = await getAdminRepo();
  if (!await repo.getUserDetail(userId)) {
    return c.json({ error: '사용자를 찾을 수 없습니다.', code: 'NOT_FOUND' }, 404);
  }

  let expiresAt: Date | null = null;
  if (body.expiresAt) {
    const expiry = sanctionExpirySchema(now).safeParse(body.expiresAt);
    if (!expiry.success) {
      return c.json({ error: expiry.error.issues[0].message, code: 'BAD_REQUEST' }, 400);
    }
    expiresAt = expiry.data;
  }
  return c.json(await createSanction(userId, c.get('userId'), body, now, expiresAt), 201);
});

sanctionsRoutes.put('/users/:id/sanctions/:sanctionId/revoke', idempotencyGuard, requirePermission('admin.sanctions.write'), async (c) => {
  const sanctionId = c.req.param('sanctionId')!;
  const operatorId = c.get('userId');
  const body = await parseAdminBody(c, reasonSchema);
  if (body instanceof Response) return body;
  const { reason } = body;
  const repo = await getAdminRepo();
  await repo.revokeSanction(sanctionId, operatorId, reason);
  auditLog.info({ operatorId, sanctionId, reason, event: 'account.unsanctioned' });
  return c.json({ status: 'revoked' });
});

export default sanctionsRoutes;
