import { app } from './app.js';
import { getPath } from 'hono/utils/url';
import { validateProductionSecrets } from './shared/validate-secrets.js';
import { withPostgresConnection, getDb } from './db/postgres-connection.js';
import { processAiRun } from './ai/worker.js';
import { expireStaleAiRuns, listQueuedAiRunIds } from './ai/runs.js';
import { withRuntime } from './runtime.js';
import { logger } from './shared/logger.js';
import { STAGE_CACHE_HEADER, readStageCache, stageCacheKey, writeStageCache, type StageCacheContext } from './shared/stage-cache.js';
import { sql } from 'drizzle-orm';
import { z } from 'zod';

interface WorkerEnvironment {
  readonly ASSETS: Fetcher;
  readonly HYPERDRIVE?: Hyperdrive;
  readonly DATABASE_URL?: string;
  readonly AI_RUNS_QUEUE: Queue<{ readonly runId: string }>;
}
const queueMessage = z.object({ runId: z.string().uuid() });

function isStaticCatalog(path: string): boolean {
  if (path === '/api/parts/my') return false;
  return path === '/api/research'
    || path === '/api/crafting/blueprints'
    || /^\/api\/parts(?:\/[^/]+)?$/.test(path)
    || /^\/api\/upgrades(?:\/(?:group\/)?[^/]+)?$/.test(path)
    || /^\/api\/stages\/[^/]+\/bosses$/.test(path);
}

function databaseUrl(env: WorkerEnvironment): string {
  const url = env.HYPERDRIVE?.connectionString || env.DATABASE_URL;
  if (!url) throw new Error('HYPERDRIVE or DATABASE_URL must be configured');
  return url;
}
const worker = {
  async fetch(request: Request, env: WorkerEnvironment, ctx?: StageCacheContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    const isApi = path === '/api' || path.startsWith('/api/') || ['/health', '/health/live', '/ready', '/metrics'].includes(path);
    if (!isApi) return env.ASSETS.fetch(request);
    if (path === '/health' || path === '/health/live' || path === '/api/health') return app.fetch(request);
    try {
      validateProductionSecrets();
      const serve = () => withRuntime(env.AI_RUNS_QUEUE, async () => app.fetch(request));
      // Match Hono's decoded path so encoded spellings of /parts/my still require the DB.
      if (request.method === 'GET' && isStaticCatalog(getPath(request))) return await serve();

      const cacheKey = stageCacheKey(request);
      const cachedStagesBody = cacheKey ? await readStageCache(cacheKey) : undefined;
      if (cachedStagesBody !== undefined) {
        // HIT: DB 연결 없이 Hono를 통과시켜 미들웨어(헤더·로깅·메트릭)는 그대로 적용한다.
        const hit = await app.fetch(request, { cachedStagesBody });
        if (hit.status === 200) hit.headers.set(STAGE_CACHE_HEADER, 'HIT');
        return hit;
      }
      const response = await withPostgresConnection(databaseUrl(env), serve);
      if (cacheKey && response.status === 200) {
        response.headers.set(STAGE_CACHE_HEADER, 'MISS');
        await writeStageCache(cacheKey, response, ctx);
      }
      return response;
    } catch (error) {
      logger.error({ error: error instanceof Error ? error.message : String(error) }, 'Worker request failed');
      return Response.json({ error: '서버에 연결할 수 없습니다.', code: 'DATABASE_UNAVAILABLE' }, { status: 503 });
    }
  },
  async queue(batch: MessageBatch<unknown>, env: WorkerEnvironment): Promise<void> {
    for (const message of batch.messages) {
      const parsed = queueMessage.safeParse(message.body);
      if (!parsed.success) { message.ack(); continue; }
      await withPostgresConnection(databaseUrl(env), () => processAiRun(parsed.data.runId));
      message.ack();
    }
  },
  async scheduled(_event: ScheduledEvent, env: WorkerEnvironment): Promise<void> {
    await withPostgresConnection(databaseUrl(env), async () => {
      await expireStaleAiRuns();
      for (const runId of await listQueuedAiRunIds()) await env.AI_RUNS_QUEUE.send({ runId });
      await getDb().execute(sql`DELETE FROM game.request_idempotency WHERE expires_at <= CURRENT_TIMESTAMP`);
      await getDb().execute(sql`DELETE FROM game.request_rate_limits WHERE reset_at <= CURRENT_TIMESTAMP`);
    });
  },
};
export default worker;

