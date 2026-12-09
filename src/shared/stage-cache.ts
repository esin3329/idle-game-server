/**
 * 비인증 GET /api/stages 응답 본문의 Cloudflare Cache API 캐시.
 * 본문만 저장한다. CORS·보안·요청 ID 헤더는 HIT에서도 Hono 미들웨어가 요청마다 새로 만든다.
 */
import { logger } from './logger.js';

const TTL_SECONDS = 30;
const IO_TIMEOUT_MS = 250;
const PATH = '/api/stages';
// 공개 /api/stages용 CDN 규칙과 섞이지 않는 내부 전용 키. 저장 본문 형식이 바뀌면 버전을 올린다.
const KEY_PATH = '/__worker-cache/stages/v1';

export const STAGE_CACHE_HEADER = 'X-Stage-Cache';

/** HIT일 때 Worker가 Hono에 넘기는 요청 단위 바인딩 */
export interface StageCacheBindings {
  readonly cachedStagesBody?: string;
}

export interface StageCacheContext {
  waitUntil(promise: Promise<unknown>): void;
}

// DOM lib의 CacheStorage에는 Workers 전용 `default`가 없고, Node에는 caches 자체가 없을 수 있다.
function edgeCache() {
  return (globalThis as { caches?: { default?: {
    match(key: Request): Promise<Response | undefined>;
    put(key: Request, response: Response): Promise<void>;
  } } }).caches?.default;
}

/** 캐시 I/O가 실패하거나 지연돼도 요청은 DB 경로로 계속 진행한다. */
async function bounded<T>(operation: () => Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), IO_TIMEOUT_MS); }),
    ]);
  } catch (error) {
    logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'Stage cache I/O failed');
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** 캐시 대상이 아니면 null. 라우트가 쿼리를 쓰지 않으므로 키에서 제외한다. */
export function stageCacheKey(request: Request): Request | null {
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.pathname !== PATH || request.headers.has('Authorization')) return null;
  return new Request(new URL(KEY_PATH, url.origin));
}

/** 저장된 헤더(Date·Age·Cache-Control 등)는 버리고 본문만 돌려준다. */
export async function readStageCache(key: Request): Promise<string | undefined> {
  const cache = edgeCache();
  if (!cache) return undefined;
  return bounded(async () => {
    const hit = await cache.match(key);
    return hit?.status === 200 ? hit.text() : undefined;
  });
}

export async function writeStageCache(key: Request, response: Response, ctx?: StageCacheContext): Promise<void> {
  const cache = edgeCache();
  if (!cache) return;
  const write = bounded(() => cache.put(key, new Response(response.clone().body, {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${TTL_SECONDS}` },
  })));
  if (ctx) ctx.waitUntil(write);
  else await write;
}
