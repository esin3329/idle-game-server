import { Hono } from 'hono';
import type { AppEnv } from '../../core/http/types.js';
import { parseBoundedInt, parseOptionalDate } from '../../core/http/validate.js';
import { getAdminRepo } from '../../provider.js';
import { requirePermission } from '../../shared/jwt-auth.js';

const auditRoutes = new Hono<AppEnv>();

auditRoutes.get('/audit-logs', requirePermission('admin.audit_logs.read'), async (c) => {
  const limit = parseBoundedInt(c.req.query('limit'), 50, 1, 200);
  const offset = parseBoundedInt(c.req.query('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
  const startDate = parseOptionalDate(c.req.query('start'), 'start');
  const endDate = parseOptionalDate(c.req.query('end'), 'end');

  const repo = await getAdminRepo();
  const logs = await repo.listAuditLogs({
    limit,
    offset,
    action: c.req.query('action'),
    operatorId: c.req.query('operator_id'),
    targetId: c.req.query('target_id'),
    startDate,
    endDate,
  });

  return c.json({ logs, limit, offset });
});

export default auditRoutes;
