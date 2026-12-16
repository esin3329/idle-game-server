import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { AppEnv } from '../../core/http/types.js';
import { operatorAuth } from '../../shared/jwt-auth.js';
import { logger } from '../../shared/logger.js';
import { usesSupabaseAuth } from '../../shared/supabase-auth.js';
import aiRoutes from './ai.routes.js';
import auditRoutes from './audit.routes.js';
import grantsRoutes from './grants.routes.js';
import operatorsRoutes from './operators.routes.js';
import sanctionsRoutes from './sanctions.routes.js';
import securityRoutes from './security.routes.js';
import usersRoutes from './users.routes.js';

const localOrigins = ['http://localhost:3000', 'http://127.0.0.1:3000'];

function parseOrigins(value: string | undefined): string[] {
  return value?.split(',').map((origin) => origin.trim()).filter(Boolean) ?? [];
}

export function resolveAdminCorsOrigins(): string[] {
  const admin = parseOrigins(process.env.ADMIN_CORS_ORIGIN);
  const origins = admin.length ? admin : parseOrigins(process.env.CORS_ORIGIN);
  if (!origins.length || process.env.NODE_ENV !== 'production') origins.push(...localOrigins);
  return [...new Set(origins)];
}

const adminRoutes = new Hono<AppEnv>();

adminRoutes.use('/admin/*', cors({
  origin: (origin, c) => {
    if (resolveAdminCorsOrigins().includes(origin)) return origin;
    // A broader application-wide CORS policy must not grant admin access.
    c.res.headers.delete('Access-Control-Allow-Origin');
    return null;
  },
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
  maxAge: 3600,
}));

adminRoutes.use('/admin/*', operatorAuth);

adminRoutes.get('/admin/health', (c) => {
  const userId = c.get('userId');
  const role = c.get('role');
  logger.info({ userId, role, event: 'admin_health' }, 'Admin health check');
  return c.json({ status: 'ok', userId, role, authProvider: usesSupabaseAuth() ? 'supabase' : 'local' });
});

adminRoutes.route('/admin', usersRoutes);
adminRoutes.route('/admin', sanctionsRoutes);
adminRoutes.route('/admin', grantsRoutes);
adminRoutes.route('/admin', operatorsRoutes);
adminRoutes.route('/admin', securityRoutes);
adminRoutes.route('/admin', auditRoutes);
adminRoutes.route('/admin', aiRoutes);

export default adminRoutes;
