process.env.DB_DRIVER = 'json';

import { describe, expect, it, vi } from 'vitest';
import { getMetrics, resetMetrics } from '../shared/metrics.js';

const { default: worker } = await import('../worker.js');

function environment(fetchService?: ReturnType<typeof vi.fn>) {
  return {
    ASSETS: { fetch: vi.fn(async () => new Response('asset')) },
    AI_RUNS_QUEUE: { send: vi.fn() },
    ...(fetchService && { FASTAPI_STAGES: { fetch: fetchService } }),
  } as any;
}

describe('FastAPI stages gateway', () => {
  it('dispatches an anonymous exact GET with query through Hono middleware without a database connection', async () => {
    resetMetrics();
    const fetchService = vi.fn(async () => Response.json([{ id: 'fastapi' }]));
    const request = new Request('https://game.example/api/stages?test=1', {
      headers: { Origin: 'http://localhost:5173', 'X-Request-Id': 'client-id' },
    });
    const response = await worker.fetch(request, environment(fetchService));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ id: 'fastapi' }]);
    expect(fetchService).toHaveBeenCalledOnce();
    expect(fetchService.mock.calls[0][0]).toBe(request);
    expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-request-id')).toBe('client-id');
    expect(getMetrics()).toMatchObject({ requests: { total: 1 }, statusCodes: { '2xx': 1 }, topPaths: { '/api/stages': 1 } });
  });

  it('keeps the default and every non-target request on the existing path', async () => {
    const fetchService = vi.fn(async () => Response.json({ unexpected: true }));
    const disabled = await worker.fetch(new Request('https://game.example/api/stages'), environment());
    expect(disabled.status).toBe(503);
    for (const [path, init] of [
      ['/api/stages', { headers: { Authorization: '' } }],
      ['/api/stages', { headers: { Authorization: 'Bearer token' } }],
      ['/api/stages/', {}], ['/api/stages/one', {}],
      ['/api/stages', { method: 'HEAD' }], ['/api/stages', { method: 'OPTIONS' }],
      ['/api/stages', { method: 'POST' }],
    ] as const) {
      const response = await worker.fetch(new Request(`https://game.example${path}`, init), environment(fetchService));
      expect(response.status).toBe(503);
    }
    expect(fetchService).not.toHaveBeenCalled();
  });

  it('returns the existing 503 contract on service exceptions and preserves service failures', async () => {
    resetMetrics();
    const fetchService = vi.fn().mockRejectedValueOnce(new Error('service unavailable'))
      .mockResolvedValueOnce(Response.json({ code: 'DATABASE_UNAVAILABLE' }, { status: 503 }));
    for (let i = 0; i < 2; i++) {
      const response = await worker.fetch(new Request('https://game.example/api/stages', {
        headers: { Origin: 'http://localhost:5173', 'X-Request-Id': 'failure-id' },
      }), environment(fetchService));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
      expect(response.headers.get('x-request-id')).toBe('failure-id');
      expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    }
    expect(fetchService).toHaveBeenCalledTimes(2);
    expect(getMetrics()).toMatchObject({ requests: { total: 2 }, statusCodes: { '5xx': 2 } });
  });

  it('validates production secrets before dispatching', async () => {
    const fetchService = vi.fn(async () => Response.json([]));
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('JWT_ACCESS_SECRET', '');
    vi.stubEnv('JWT_REFRESH_SECRET', '');
    try {
      const response = await worker.fetch(new Request('https://game.example/api/stages'), environment(fetchService));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
      expect(fetchService).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
