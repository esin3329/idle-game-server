import { Hono } from 'hono';
import type { AppEnv } from '../../core/http/types.js';
import { parseBoundedInt, parseOptionalDate } from '../../core/http/validate.js';
import { getAdminRepo } from '../../provider.js';
import { requirePermission } from '../../shared/jwt-auth.js';
import { auditLog } from '../../shared/logger.js';
import { parseAdminBody, securityReviewSchema } from './schemas.js';

const securityRoutes = new Hono<AppEnv>();

securityRoutes.get('/security-events', requirePermission('admin.security.read'), async (c) => {
  const limit = parseBoundedInt(c.req.query('limit'), 50, 1, 200);
  const offset = parseBoundedInt(c.req.query('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
  const startDate = parseOptionalDate(c.req.query('start'), 'start');
  const endDate = parseOptionalDate(c.req.query('end'), 'end');

  const repo = await getAdminRepo();
  const events = await repo.listSecurityEvents({
    limit,
    offset,
    eventType: c.req.query('eventType'),
    userId: c.req.query('userId'),
    severity: c.req.query('severity'),
    source: c.req.query('source'),
    startDate,
    endDate,
  });

  return c.json({ events, limit, offset });
});

securityRoutes.put('/security-events/:id/review', requirePermission('admin.security.write'), async (c) => {
  const eventId = c.req.param('id')!;
  const operatorId = c.get('userId');

  const body = await parseAdminBody(c, securityReviewSchema);
  if (body instanceof Response) return body;
  const { resolution, resolutionNote } = body;

  const repo = await getAdminRepo();
  const updated = await repo.reviewSecurityEvent(eventId, operatorId, resolution, resolutionNote ?? undefined);
  if (!updated) {
    return c.json({ error: '보안 이벤트를 찾을 수 없습니다.', code: 'NOT_FOUND' }, 404);
  }

  auditLog.info({ operatorId, eventId, resolution, event: 'security_event_reviewed' }, 'Security event reviewed');
  return c.json({ status: 'reviewed' });
});

export default securityRoutes;
