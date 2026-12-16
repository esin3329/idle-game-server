import { Hono } from 'hono';
import type { z } from 'zod';
import type { AppEnv } from '../../core/http/types.js';
import { validateJson } from '../../core/http/validate.js';
import { idempotencyGuard } from '../../shared/idempotency.js';
import { rateLimit } from '../../shared/rate-limit.js';
import { loginSchema, registerSchema, tokenSchema } from './schemas.js';
import { registerUser, loginUser, refreshTokens, revokeRefreshToken } from './service.js';

const authRoutes = new Hono<AppEnv>();

// ─── POST /auth/register ────────────────────────────

authRoutes.post('/auth/register', rateLimit(5, 60_000, { scope: 'ip' }), idempotencyGuard, validateJson(registerSchema), async (c) => {
  const { email, password, nickname } = c.get('parsedBody') as z.infer<typeof registerSchema>;
  const result = await registerUser(email, password, nickname);
  return c.json(result, 201);
});

// ─── POST /auth/login ───────────────────────────────

authRoutes.post('/auth/login', rateLimit(10, 60_000, { scope: 'ip' }), validateJson(loginSchema), async (c) => {
  const { email, password } = c.get('parsedBody') as z.infer<typeof loginSchema>;
  const result = await loginUser(email, password);
  return c.json(result);
});

// ─── POST /auth/refresh ─────────────────────────────

authRoutes.post('/auth/refresh', rateLimit(20, 60_000, { scope: 'ip' }), validateJson(tokenSchema), async (c) => {
  const { refreshToken } = c.get('parsedBody') as z.infer<typeof tokenSchema>;
  const tokens = await refreshTokens(refreshToken);
  return c.json(tokens);
});

// ─── POST /auth/logout ──────────────────────────────

authRoutes.post('/auth/logout', validateJson(tokenSchema), async (c) => {
  const { refreshToken } = c.get('parsedBody') as z.infer<typeof tokenSchema>;
  await revokeRefreshToken(refreshToken);
  return c.json({ status: 'ok' });
});

export default authRoutes;
