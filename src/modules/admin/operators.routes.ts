import { Hono } from 'hono';
import type { AppEnv } from '../../core/http/types.js';
import { getAdminRepo } from '../../provider.js';
import { idempotencyGuard } from '../../shared/idempotency.js';
import { requirePermission } from '../../shared/jwt-auth.js';
import { usesSupabaseAuth } from '../../shared/supabase-auth.js';
import { createOperatorSchema, operatorRoleSchema, parseAdminBody } from './schemas.js';
import { createOperator, isAdminRole, updateOperatorRole } from './service.js';

const operatorsRoutes = new Hono<AppEnv>();

operatorsRoutes.post('/operators', idempotencyGuard, requirePermission('admin.operators.manage'), async (c) => {
  if (!isAdminRole(c.get('role'))) {
    return c.json({ error: '운영자 생성은 admin만 가능합니다.', code: 'FORBIDDEN' }, 403);
  }
  if (usesSupabaseAuth()) {
    return c.json({
      error: 'Supabase Auth 사용 시 운영자 계정은 Supabase에서 먼저 생성해야 하며, 이 API로는 만들 수 없습니다.',
      code: 'SUPABASE_AUTH_OPERATOR_CREATE_UNSUPPORTED',
    }, 501);
  }

  const body = await parseAdminBody(c, createOperatorSchema);
  if (body instanceof Response) return body;
  return c.json(await createOperator(c.get('userId'), body), 201);
});

operatorsRoutes.get('/operators', requirePermission('admin.operators.read'), async (c) => {
  const repo = await getAdminRepo();
  const operators = await repo.listOperators();
  return c.json({ operators });
});

operatorsRoutes.put('/operators/:id/role', idempotencyGuard, requirePermission('admin.operators.manage'), async (c) => {
  if (!isAdminRole(c.get('role'))) {
    return c.json({ error: '역할 변경은 admin만 가능합니다.', code: 'FORBIDDEN' }, 403);
  }
  const body = await parseAdminBody(c, operatorRoleSchema);
  if (body instanceof Response) return body;
  return c.json(await updateOperatorRole(c.req.param('id')!, c.get('userId'), body));
});

export default operatorsRoutes;
