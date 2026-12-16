/**
 * 익명 GET /api/stages 의 Cloudflare Cache API(caches.default) 계약 테스트.
 * 실제 worker.fetch 를 호출하고, 캐시·PostgreSQL 연결·스테이지 저장소만 대체한다. 외부 요청은 없다.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { Client } from 'pg';

const ENV_KEYS = ['DB_DRIVER', 'CORS_ORIGIN'] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const ORIGIN_A = 'https://a.example.test';
const ORIGIN_B = 'https://b.example.test';
// app.ts 는 import 시점에 CORS_ORIGIN 을 읽는다.
process.env.DB_DRIVER = 'memory';
process.env.CORS_ORIGIN = `${ORIGIN_A},${ORIGIN_B}`;

const { default: worker } = await import('../worker.js');
const { memoryBattleRepo } = await import('../modules/battle/memory.repository.js');
const { resetAllRepos } = await import('../provider.js');
const { STAGES } = await import('../data/stages.js');

const CATALOG_URL = 'https://game.example.test/api/stages';
const START = new Date('2026-01-01T00:00:00.000Z').getTime();

type CacheKey = Request | URL | string;
interface Entry {
  readonly body: ArrayBuffer;
  readonly status: number;
  readonly headers: [string, string][];
  readonly expiresAt: number;
}

/**
 * caches.default 의 가상 구현. 본문을 실제로 소비해 저장하고 match 마다 새 Response 를 만든다.
 * 만료는 저장된 응답의 s-maxage / max-age / Expires 를 따른다. 만료 정보가 없으면 영구 보관하므로
 * TTL 을 빠뜨린 구현은 만료 테스트에서 실패한다.
 */
function createVirtualCache() {
  const entries = new Map<string, Entry>();
  const keyOf = (key: CacheKey) => new URL(key instanceof Request ? key.url : key).href;
  const methodOf = (key: CacheKey) => (key instanceof Request ? key.method : 'GET');

  function expiryOf(headers: Headers): number {
    const cacheControl = headers.get('Cache-Control') ?? '';
    const ttl = /(?:^|,)\s*s-maxage\s*=\s*(\d+)/i.exec(cacheControl)
      ?? /(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(cacheControl);
    if (ttl) return Date.now() + Number(ttl[1]) * 1000;
    const expires = Date.parse(headers.get('Expires') ?? '');
    return Number.isNaN(expires) ? Number.POSITIVE_INFINITY : expires;
  }

  return {
    match: vi.fn(async (key: CacheKey): Promise<Response | undefined> => {
      if (methodOf(key) !== 'GET') return undefined;
      const entry = entries.get(keyOf(key));
      if (!entry) return undefined;
      if (Date.now() >= entry.expiresAt) {
        entries.delete(keyOf(key));
        return undefined;
      }
      return new Response(entry.body.slice(0), { status: entry.status, headers: entry.headers });
    }),
    put: vi.fn(async (key: CacheKey, response: Response): Promise<void> => {
      if (methodOf(key) !== 'GET') throw new TypeError('Cannot cache non-GET request');
      if (response.status === 206) throw new TypeError('Cannot cache partial response');
      if (response.headers.get('Vary') === '*') throw new TypeError('Cannot cache Vary: * response');
      const body = await response.arrayBuffer();
      if (response.headers.has('Set-Cookie')) return;
      if (/\b(?:private|no-store|no-cache)\b/i.test(response.headers.get('Cache-Control') ?? '')) return;
      entries.set(keyOf(key), {
        body,
        status: response.status,
        headers: [...response.headers],
        expiresAt: expiryOf(response.headers),
      });
    }),
    delete: vi.fn(async (key: CacheKey): Promise<boolean> => entries.delete(keyOf(key))),
  };
}

let cache: ReturnType<typeof createVirtualCache>;
let catalogName: string;
let getStages: MockInstance<typeof memoryBattleRepo.getStages>;
let connect: ReturnType<typeof vi.fn>;
let background: Promise<unknown>[];

const env = {
  ASSETS: { fetch: vi.fn(async () => new Response('static asset')) },
  // pg Client.connect/end 를 대체하므로 이 주소로는 접속하지 않는다.
  DATABASE_URL: 'postgres://stub:stub@127.0.0.1:1/stub',
  AI_RUNS_QUEUE: { send: vi.fn() },
} as any;

const ctx = {
  waitUntil: (promise: Promise<unknown>) => { background.push(promise.catch(() => {})); },
  passThroughOnException: () => {},
};

// 구현의 optional ctx 인자 유무와 무관하게 컴파일되도록 시그니처를 넓힌다.
const workerFetch = worker.fetch as (request: Request, env: unknown, ctx?: unknown) => Promise<Response>;

async function send(init: RequestInit = {}, url = CATALOG_URL, context: unknown = ctx): Promise<Response> {
  const response = await workerFetch(new Request(url, init), env, context ?? undefined);
  await Promise.all(background.splice(0));
  return response;
}

const get = (headers: Record<string, string> = {}) => send({ headers });
const cacheStatus = (response: Response) => response.headers.get('X-Stage-Cache');
const advanceTo = (elapsedMs: number) => vi.setSystemTime(START + elapsedMs);

async function namesOf(response: Response): Promise<string[]> {
  expect(response.status).toBe(200);
  return ((await response.json()) as { name: string }[]).map((stage) => stage.name);
}

async function expectCatalog(response: Response, status: 'MISS' | 'HIT', name: string): Promise<void> {
  expect(cacheStatus(response)).toBe(status);
  expect(await namesOf(response)).toEqual([name]);
}

function expectNoSharedCachingLeak(response: Response): void {
  const cacheControl = response.headers.get('Cache-Control') ?? '';
  expect(cacheControl).not.toMatch(/\bpublic\b/i);
  expect(cacheControl).not.toMatch(/(?:s-maxage|max-age)\s*=\s*[1-9]/i);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  process.env.DB_DRIVER = 'memory';
  resetAllRepos();
  background = [];
  cache = createVirtualCache();
  vi.stubGlobal('caches', { default: cache });
  connect = vi.fn(async () => {});
  vi.spyOn(Client.prototype, 'connect').mockImplementation(connect as any);
  vi.spyOn(Client.prototype, 'end').mockImplementation((async () => {}) as any);
  catalogName = 'catalog-v1';
  getStages = vi.spyOn(memoryBattleRepo, 'getStages')
    .mockImplementation(async () => [{ ...STAGES[0]!, name: catalogName }]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

afterAll(() => {
  resetAllRepos();
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

describe('익명 스테이지 카탈로그 캐시', () => {
  it('첫 요청은 MISS, 다음 요청은 DB 연결·조회 없이 이전 내용을 HIT 로 돌려준다', async () => {
    const miss = await get();
    expect(miss.headers.get('Content-Type')).toContain('application/json');
    expectNoSharedCachingLeak(miss);
    await expectCatalog(miss, 'MISS', 'catalog-v1');
    expect(getStages).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);

    catalogName = 'catalog-v2';
    const hit = await get();
    expect(hit.headers.get('Content-Type')).toContain('application/json');
    expectNoSharedCachingLeak(hit);
    await expectCatalog(hit, 'HIT', 'catalog-v1');
    expect(getStages).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('DB 에 접속할 수 없어도 유효한 캐시는 계속 제공한다', async () => {
    await expectCatalog(await get(), 'MISS', 'catalog-v1');
    connect.mockRejectedValue(new Error('database down'));
    await expectCatalog(await get(), 'HIT', 'catalog-v1');
  });

  it('TTL 30초: HIT 가 만료를 연장하지 않고, 만료 후에는 DB 를 다시 읽는다', async () => {
    await expectCatalog(await get(), 'MISS', 'catalog-v1');
    catalogName = 'catalog-v2';

    advanceTo(20_000);
    await expectCatalog(await get(), 'HIT', 'catalog-v1');
    advanceTo(29_999);
    await expectCatalog(await get(), 'HIT', 'catalog-v1');
    expect(getStages).toHaveBeenCalledTimes(1);

    advanceTo(30_001);
    const expired = await get();
    expectNoSharedCachingLeak(expired);
    await expectCatalog(expired, 'MISS', 'catalog-v2');
    expect(getStages).toHaveBeenCalledTimes(2);

    catalogName = 'catalog-v3';
    await expectCatalog(await get(), 'HIT', 'catalog-v2');
    expect(getStages).toHaveBeenCalledTimes(2);
  });

  it('라우트가 쓰지 않는 쿼리가 달라도 같은 캐시 항목을 쓴다', async () => {
    await expectCatalog(await send({}, `${CATALOG_URL}?v=1`), 'MISS', 'catalog-v1');
    catalogName = 'catalog-v2';
    await expectCatalog(await send({}, `${CATALOG_URL}?v=2&extra=x`), 'HIT', 'catalog-v1');
    await expectCatalog(await get(), 'HIT', 'catalog-v1');
    expect(getStages).toHaveBeenCalledTimes(1);
  });

  it('호스트가 다르면 캐시를 공유하지 않는다', async () => {
    const otherUrl = 'https://other.example.test/api/stages';
    await expectCatalog(await get(), 'MISS', 'catalog-v1');
    catalogName = 'catalog-v2';
    await expectCatalog(await send({}, otherUrl), 'MISS', 'catalog-v2');
    catalogName = 'catalog-v3';
    await expectCatalog(await get(), 'HIT', 'catalog-v1');
    await expectCatalog(await send({}, otherUrl), 'HIT', 'catalog-v2');
    expect(getStages).toHaveBeenCalledTimes(2);
  });

  it('ctx 없이 호출해도 저장하고 HIT 한다', async () => {
    const call = () => send({}, CATALOG_URL, null);
    await expectCatalog(await call(), 'MISS', 'catalog-v1');
    catalogName = 'catalog-v2';
    await expectCatalog(await call(), 'HIT', 'catalog-v1');
    expect(getStages).toHaveBeenCalledTimes(1);
  });
});

describe('캐시 HIT 에도 요청별 헤더는 새로 계산한다', () => {
  it('X-Request-Id 는 요청 값을 반영하고, 없으면 매번 새로 생성한다', async () => {
    const miss = await get({ 'X-Request-Id': 'first-request' });
    expect(miss.headers.get('X-Request-Id')).toBe('first-request');

    const echoed = await get({ 'X-Request-Id': 'second-request' });
    expect(cacheStatus(echoed)).toBe('HIT');
    expect(echoed.headers.get('X-Request-Id')).toBe('second-request');

    const generated = [await get(), await get()];
    const ids = generated.map((response) => response.headers.get('X-Request-Id'));
    for (const response of generated) expect(cacheStatus(response)).toBe('HIT');
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f-]{27}$/i);
    expect(ids[0]).not.toBe(ids[1]);

    const invalid = await get({ 'X-Request-Id': 'not valid!' });
    expect(invalid.headers.get('X-Request-Id')).toMatch(/^[0-9a-f]{8}-[0-9a-f-]{27}$/i);
  });

  it.each([
    ['허용 Origin', ORIGIN_A],
    ['Origin 없음', undefined],
    ['비허용 Origin', 'https://evil.example.test'],
  ])('%s 으로 채운 캐시가 다음 요청의 CORS 를 오염시키지 않는다', async (_label, warmOrigin) => {
    const from = (origin?: string) => get(origin ? { Origin: origin } : {});
    const miss = await from(warmOrigin);
    expect(cacheStatus(miss)).toBe('MISS');

    for (const [origin, allowed] of [
      [ORIGIN_B, ORIGIN_B],
      [ORIGIN_A, ORIGIN_A],
      ['https://evil.example.test', null],
      [undefined, null],
    ] as const) {
      const hit = await from(origin);
      expect(cacheStatus(hit)).toBe('HIT');
      expect(hit.headers.get('Access-Control-Allow-Origin')).toBe(allowed);
      if (allowed) expect(hit.headers.get('Vary')).toMatch(/\bOrigin\b/i);
    }
    expect(getStages).toHaveBeenCalledTimes(1);
  });

  it('보안 헤더는 MISS 와 HIT 에 동일하게 붙는다', async () => {
    const miss = await get();
    const hit = await get();
    expect(cacheStatus(hit)).toBe('HIT');
    for (const response of [miss, hit]) {
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(response.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
      expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
      expect(response.headers.get('Strict-Transport-Security')).toContain('max-age=');
    }
  });
});

describe('캐시 우회', () => {
  it.each([
    ['빈 값', ''],
    ['잘못된 Bearer', 'Bearer invalid-token'],
    ['Basic', 'Basic dXNlcjpwYXNz'],
  ])('Authorization 헤더(%s)가 있으면 캐시를 읽지도 쓰지도 않는다', async (_label, authorization) => {
    const authorized = () => get({ Authorization: authorization });

    // 빈 캐시: 인증 요청이 익명 캐시를 채우면 안 된다.
    const cold = await authorized();
    expect(cacheStatus(cold)).toBeNull();
    expect(await namesOf(cold)).toEqual(['catalog-v1']);
    expect(cache.match).not.toHaveBeenCalled();
    expect(cache.put).not.toHaveBeenCalled();

    catalogName = 'catalog-v2';
    await expectCatalog(await get(), 'MISS', 'catalog-v2');
    cache.match.mockClear();
    cache.put.mockClear();

    // 채워진 캐시: 인증 요청은 DB 를 다시 읽는다.
    catalogName = 'catalog-v3';
    const warm = await authorized();
    expect(cacheStatus(warm)).toBeNull();
    expect(await namesOf(warm)).toEqual(['catalog-v3']);
    expect(cache.match).not.toHaveBeenCalled();
    expect(cache.put).not.toHaveBeenCalled();

    await expectCatalog(await get(), 'HIT', 'catalog-v2');
  });

  it.each([
    ['OPTIONS', 'OPTIONS', CATALOG_URL, 204],
    ['POST', 'POST', CATALOG_URL, 404],
    ['HEAD', 'HEAD', CATALOG_URL, 200],
    ['끝 슬래시', 'GET', `${CATALOG_URL}/`, 404],
    ['단일 스테이지', 'GET', `${CATALOG_URL}/${STAGES[0]!.id}`, 200],
    ['보스 목록', 'GET', `${CATALOG_URL}/${STAGES[0]!.id}/bosses`, 200],
  ])('%s 요청은 카탈로그 캐시를 사용하지 않는다', async (_label, method, url, status) => {
    await expectCatalog(await get(), 'MISS', 'catalog-v1');
    cache.match.mockClear();
    cache.put.mockClear();

    for (let i = 0; i < 2; i++) {
      const response = await send({ method, headers: { Origin: ORIGIN_A } }, url);
      expect(response.status).toBe(status);
      expect(cacheStatus(response)).toBeNull();
    }
    expect(cache.match).not.toHaveBeenCalled();
    expect(cache.put).not.toHaveBeenCalled();
    await expectCatalog(await get(), 'HIT', 'catalog-v1');
  });
});

describe('캐시 I/O 오류는 서비스를 중단시키지 않는다', () => {
  const failure = () => new Error('cache unavailable');

  it.each([
    ['match 거부', () => { cache.match.mockRejectedValue(failure()); }],
    ['match 동기 throw', () => { cache.match.mockImplementation(() => { throw failure(); }); }],
    ['put 거부', () => { cache.put.mockRejectedValue(failure()); }],
    ['put 동기 throw', () => { cache.put.mockImplementation(() => { throw failure(); }); }],
    // match/put 대기는 250ms 로 제한된다. 제한이 없으면 테스트 시간 초과로 실패한다.
    ['match 응답 없음', () => { cache.match.mockImplementation(() => new Promise<never>(() => {})); }],
    ['put 응답 없음', () => { cache.put.mockImplementation(() => new Promise<never>(() => {})); }],
    ['caches 전역 없음',() => { vi.stubGlobal('caches', undefined); }],
  ])('%s: ctx 유무와 무관하게 DB 결과를 200 으로 응답한다', async (_label, breakCache) => {
    breakCache();
    for (const [name, context] of [['catalog-v1', ctx], ['catalog-v2', null]] as const) {
      catalogName = name;
      const response = await send({ headers: { Origin: ORIGIN_A } }, CATALOG_URL, context);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN_A);
      expectNoSharedCachingLeak(response);
      expect(await namesOf(response)).toEqual([name]);
    }
    expect(getStages).toHaveBeenCalledTimes(2);
  });
});

describe('오류 응답은 캐시하지 않는다', () => {
  async function expectRecovery(): Promise<void> {
    catalogName = 'catalog-recovered';
    await expectCatalog(await get(), 'MISS', 'catalog-recovered');
    await expectCatalog(await get(), 'HIT', 'catalog-recovered');
  }

  it('스테이지 조회 실패(500)는 저장하지 않고 다음 요청이 DB 를 다시 읽는다', async () => {
    getStages.mockRejectedValueOnce(new Error('query failed'))
      .mockRejectedValueOnce(new Error('query failed'));

    for (let i = 0; i < 2; i++) {
      const failed = await get();
      expect(failed.status).toBe(500);
      expect(cacheStatus(failed)).toBeNull();
      expectNoSharedCachingLeak(failed);
    }
    expect(getStages).toHaveBeenCalledTimes(2);
    expect(cache.put).not.toHaveBeenCalled();
    await expectRecovery();
  });

  it('DB 연결 실패(503)는 저장하지 않고 복구 후 정상 응답한다', async () => {
    connect.mockRejectedValueOnce(new Error('connection refused'));

    const failed = await get();
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
    expect(cacheStatus(failed)).toBeNull();
    expectNoSharedCachingLeak(failed);
    expect(cache.put).not.toHaveBeenCalled();
    await expectRecovery();
  });
});
