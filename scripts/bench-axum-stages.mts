/**
 * Local-only parity check and latency benchmark for the anonymous stage catalog.
 *
 *   npx tsx scripts/bench-axum-stages.mts
 *
 * Everything runs on 127.0.0.1 against a throwaway embedded PostgreSQL:
 *   hono    - src/worker.ts without any service binding (baseline)
 *   axum    - axum-worker on its own
 *   gateway - src/worker.ts -> FASTAPI_STAGES service binding -> axum-worker
 *
 * The gateway runs both Workers in one `wrangler dev` process, so the binding is a
 * workerd service binding rather than a cross-process dev-registry proxy.
 * Its Hono side gets a second database with marked stage names: that tells apart
 * which Worker answered, without touching any tracked config or source.
 *
 * Optional environment: BENCH_REQUESTS (per path and level, default 120),
 * BENCH_SKIP_BUILD=1 (reuse axum-worker/build), BENCH_KEEP=1 (keep the temp directory).
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, stat, writeFile } from 'node:fs/promises';
import { Agent, request } from 'node:http';
import { createServer, type Server } from 'node:net';
import { cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import jwt from 'jsonwebtoken';
import { Client } from 'pg';
import ts from 'typescript';
import { STAGES } from '../src/data/stages.js';
import { seed } from '../src/db/battle-seed.js';
import { registerUserTransaction } from '../src/db/postgres-auth.repository.js';
import { closePostgresPool, withPostgresConnection } from '../src/db/postgres-connection.js';
import { migratePostgres } from '../src/db/postgres-migrate.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root); // migratePostgres reads supabase/migrations relative to the cwd

const REQUESTS = Number(process.env.BENCH_REQUESTS ?? 120);
assert.ok(Number.isInteger(REQUESTS) && REQUESTS > 0, 'BENCH_REQUESTS must be a positive integer');
const LEVELS = [1, 4];
const ROUNDS = Math.min(10, REQUESTS);
const WARMUP_REQUESTS = 24;
const SERVICE_NAME = 'idle-game-axum-stages';
const MARKER = ' [hono-db]';
const NAMES = ['hono', 'axum', 'gateway'] as const;
type Name = (typeof NAMES)[number];
type Json = Record<string, unknown>;

interface Reply { status: number; type: string; text: string; ms: number }
interface Stage extends Json {
  id: string; name: string; enemySet: unknown; bossTimings: unknown;
  enabled: boolean; unlocked: boolean; canEnter: boolean; progress: unknown;
}
interface Target { name: Name; port: number; child: ChildProcess; log: string }

const children: ChildProcess[] = [];
let tempDir = '';

// ─── processes and cleanup ──────────────────────────

/** Kill a child and its descendants (wrangler -> cli -> workerd). Synchronous so it works in 'exit'. */
function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

function removeTempDir(): void {
  if (!tempDir || process.env.BENCH_KEEP === '1') return;
  try {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    tempDir = '';
  } catch (error) {
    console.error(`Could not remove ${tempDir}: ${String(error)}`);
  }
}

// Last line of defence for Ctrl+C and crashes (embedded-postgres turns signals into process.exit).
process.on('exit', () => {
  children.forEach(killTree);
  removeTempDir();
});

/** Distinct free loopback ports: all sockets stay open until every port is assigned. */
async function freePorts(count: number): Promise<number[]> {
  const servers: Server[] = [];
  const ports: number[] = [];
  for (let i = 0; i < count; i++) {
    const server = createServer();
    await new Promise<void>((done, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', done);
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    ports.push(address.port);
    servers.push(server);
  }
  await Promise.all(servers.map((server) => new Promise((done) => server.close(done))));
  return ports;
}

// ─── configuration ──────────────────────────────────

function readJsonc(path: string): Json {
  const parsed = ts.parseConfigFileTextToJson(path, readFileSync(path, 'utf8').replace(/^﻿/, ''));
  if (parsed.error) throw new Error(`Cannot parse ${path}: ${ts.flattenDiagnosticMessageText(parsed.error.messageText, '\n')}`);
  return parsed.config as Json;
}

/** No inherited credentials or remote settings; no telemetry, update check or request.cf download. */
function wranglerEnvironment(dir: string): NodeJS.ProcessEnv {
  const blocked = /^(CLOUDFLARE_|CF_|WRANGLER_|MINIFLARE_|JWT_|SUPABASE_|PG)|^(DATABASE_URL|DB_DRIVER|AUTH_PROVIDER|NODE_ENV|LOG_LEVEL|CORS_ORIGIN)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !blocked.test(key)));
  return {
    ...env,
    CI: 'true',
    // wrangler inlines process.env.NODE_ENV into the bundle; match the deployed value.
    NODE_ENV: 'production',
    WRANGLER_SEND_METRICS: 'false',
    WRANGLER_HIDE_BANNER: 'true',
    CLOUDFLARE_CF_FETCH_ENABLED: 'false',
    WRANGLER_REGISTRY_PATH: join(dir, 'registry'),
    CLOUDFLARE_DEV_REGISTRY_PATH: join(dir, 'registry'),
    WRANGLER_LOG_PATH: join(dir, 'wrangler-logs'),
  };
}

async function writeConfig(dir: string, config: Json): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'wrangler.json');
  await writeFile(path, JSON.stringify(config, null, 2), 'utf8');
  return path;
}

const hyperdrive = (url: string, id: string) =>
  [{ binding: 'HYPERDRIVE', id: id.repeat(32), localConnectionString: url }];

/** Snapshot of the production Hono config, reduced to what GET /api/stages needs. */
function honoConfig(name: string, assets: string, url: string, vars: Json, gateway: boolean): Json {
  const production = readJsonc(join(root, 'wrangler.jsonc'));
  return {
    name,
    main: join(root, 'src', 'worker.ts'),
    compatibility_date: production.compatibility_date,
    compatibility_flags: production.compatibility_flags,
    vars: { ...(production.vars as Json), ...vars },
    assets: { ...(production.assets as Json), directory: assets },
    hyperdrive: hyperdrive(url, gateway ? 'b' : 'a'),
    ...(gateway ? { services: [{ binding: 'FASTAPI_STAGES', service: SERVICE_NAME }] } : {}),
  };
}

/** Builds the Rust Worker once (the way wrangler would from the repo root) and drops `build` from the temp config. */
function buildAxumConfig(url: string): Json {
  const workerDir = join(root, 'axum-worker');
  const config = readJsonc(join(workerDir, 'wrangler.jsonc'));
  assert.equal(config.name, SERVICE_NAME, 'unexpected Axum Worker name');
  assert.equal(typeof config.main, 'string', 'axum-worker/wrangler.jsonc needs "main"');
  const build = config.build as { command?: string; cwd?: string } | undefined;
  if (build?.command && process.env.BENCH_SKIP_BUILD !== '1') {
    console.log(`Building Axum Worker: ${build.command}`);
    const result = spawnSync(build.command, { cwd: resolve(root, build.cwd ?? '.'), shell: true, stdio: 'inherit' });
    assert.equal(result.status, 0, 'Axum Worker build failed');
  }
  const main = resolve(workerDir, config.main as string);
  assert.ok(existsSync(main), `Missing build output: ${main}`);
  const { $schema: _schema, build: _build, ...rest } = config;
  return {
    ...rest,
    main,
    ...(typeof config.base_dir === 'string' ? { base_dir: resolve(workerDir, config.base_dir) } : {}),
    hyperdrive: hyperdrive(url, 'c'),
  };
}

async function startWorker(name: Name, configs: string[], port: number, inspectorPort: number): Promise<Target> {
  const log = join(tempDir, `${name}.log`);
  const output = openSync(log, 'w'); // a file, so the load generator spends no time draining pipes
  const child = spawn(process.execPath, [
    join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js'), 'dev',
    ...configs.flatMap((config) => ['--config', config]),
    '--local', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(inspectorPort),
    '--persist-to', join(tempDir, `state-${name}`), '--show-interactive-dev-session=false',
  ], { cwd: tempDir, env: wranglerEnvironment(tempDir), stdio: ['ignore', output, output], detached: process.platform !== 'win32' });
  closeSync(output);
  child.on('error', (error) => console.error(`${name}: ${error.message}`));
  children.push(child);
  return { name, port, child, log };
}

// ─── HTTP ───────────────────────────────────────────

function get(target: Target, agent: Agent | false, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((done, reject) => {
    const started = performance.now();
    const req = request({ host: '127.0.0.1', port: target.port, path: '/api/stages', agent, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => done({
        status: res.statusCode ?? 0,
        type: String(res.headers['content-type'] ?? ''),
        text: Buffer.concat(chunks).toString('utf8'),
        ms: performance.now() - started, // up to the last body byte
      }));
    });
    req.setTimeout(15_000, () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function waitReady(target: Target): Promise<void> {
  const deadline = Date.now() + 120_000;
  let last = 'no response';
  while (Date.now() < deadline) {
    assert.equal(target.child.exitCode, null, `${target.name}: wrangler exited early`);
    try {
      const reply = await get(target, false);
      if (reply.status === 200) return;
      last = `HTTP ${reply.status} ${reply.text.slice(0, 300)}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await delay(250);
  }
  throw new Error(`${target.name} not ready: ${last}`);
}

async function catalog(target: Target, headers?: Record<string, string>): Promise<{ stages: Stage[]; text: string }> {
  const reply = await get(target, false, headers);
  assert.equal(reply.status, 200, `${target.name}: HTTP ${reply.status} ${reply.text.slice(0, 300)}`);
  assert.match(reply.type, /^application\/json/, `${target.name}: content-type ${reply.type}`);
  const stages: unknown = JSON.parse(reply.text);
  assert.ok(Array.isArray(stages), `${target.name}: body is not a list`);
  return { stages: stages as Stage[], text: reply.text };
}

/** All three paths must return the same parsed list as the Hono baseline. */
async function parity(targets: Target[], label: string) {
  const replies: { name: Name; stages: Stage[]; text: string }[] = [];
  for (const target of targets) replies.push({ name: target.name, ...(await catalog(target)) });
  const [baseline, ...others] = replies;
  for (const other of others) {
    assert.deepStrictEqual(other.stages, baseline.stages, `${label}: ${other.name} differs from ${baseline.name}`);
  }
  const summary = {
    check: label,
    stages: baseline.stages.length,
    bodyBytes: Object.fromEntries(replies.map((r) => [r.name, Buffer.byteLength(r.text)])),
    byteIdentical: others.every((r) => r.text === baseline.text),
  };
  console.log(`PASS ${label}: ${summary.stages} stages, byte-identical=${summary.byteIdentical}`);
  return { stages: baseline.stages, texts: Object.fromEntries(replies.map((r) => [r.name, r.text])) as Record<Name, string>, summary };
}

// ─── load ───────────────────────────────────────────

interface Samples { ms: number[]; bytes: number[]; errors: string[]; wallMs: number }
const emptySamples = (): Samples => ({ ms: [], bytes: [], errors: [], wallMs: 0 });

/** `count` requests with `concurrency` in flight. Every body must equal the verified one byte for byte. */
async function batch(target: Target, expected: string, count: number, concurrency: number, into: Samples): Promise<void> {
  const agent = new Agent({ keepAlive: true, maxSockets: concurrency }); // per batch: no stale idle sockets
  let remaining = count;
  const started = performance.now();
  try {
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (remaining-- > 0) {
        try {
          const reply = await get(target, agent);
          if (reply.status === 200 && reply.text === expected) {
            into.ms.push(reply.ms);
            into.bytes.push(Buffer.byteLength(reply.text));
          } else {
            into.errors.push(reply.status === 200 ? 'body mismatch' : `HTTP ${reply.status}`);
          }
        } catch (error) {
          into.errors.push(error instanceof Error ? error.message : String(error));
        }
      }
    }));
  } finally {
    into.wallMs += performance.now() - started;
    agent.destroy();
  }
}

const round = (value: number) => Math.round(value * 100) / 100;

function describe(samples: Samples) {
  const sorted = [...samples.ms].sort((a, b) => a - b);
  const at = (p: number) => (sorted.length ? round(sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]) : null);
  const total = (values: number[]) => values.reduce((sum, value) => sum + value, 0);
  return {
    ok: sorted.length,
    errors: samples.errors.length,
    errorKinds: [...new Set(samples.errors)],
    p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99),
    minMs: at(0), maxMs: at(1),
    meanMs: sorted.length ? round(total(sorted) / sorted.length) : null,
    requestsPerSecond: samples.wallMs ? round(sorted.length / (samples.wallMs / 1000)) : null,
    measuredSeconds: round(samples.wallMs / 1000),
    body: {
      minBytes: samples.bytes.length ? Math.min(...samples.bytes) : null,
      maxBytes: samples.bytes.length ? Math.max(...samples.bytes) : null,
      totalBytes: total(samples.bytes),
    },
  };
}

/** Interleaved rounds with a rotating start, so drift on the machine hits every path alike. */
async function measure(targets: Target[], expected: Record<Name, string>, concurrency: number) {
  for (const target of targets) {
    const warmup = emptySamples();
    await batch(target, expected[target.name], WARMUP_REQUESTS, concurrency, warmup);
    assert.deepEqual(warmup.errors, [], `${target.name}: warmup errors at c=${concurrency}`);
  }
  const samples = Object.fromEntries(NAMES.map((name) => [name, emptySamples()])) as Record<Name, Samples>;
  for (let r = 0; r < ROUNDS; r++) {
    const size = Math.floor(REQUESTS / ROUNDS) + (r < REQUESTS % ROUNDS ? 1 : 0);
    for (let i = 0; i < targets.length; i++) {
      const target = targets[(r + i) % targets.length];
      await batch(target, expected[target.name], size, concurrency, samples[target.name]);
    }
  }
  return Object.fromEntries(NAMES.map((name) => [name, describe(samples[name])])) as Record<Name, ReturnType<typeof describe>>;
}

// ─── main ───────────────────────────────────────────

async function main(): Promise<void> {
  await mkdir(join(root, '.tools'), { recursive: true });
  tempDir = await mkdtemp(join(root, '.tools', 'axum-bench-'));
  const [pgPort, ...ports] = await freePorts(7);
  const password = randomBytes(18).toString('hex');
  const url = (database: string) => `postgresql://postgres:${password}@127.0.0.1:${pgPort}/${database}?sslmode=disable`;
  const mainUrl = url('postgres');
  const honoSideUrl = url('gateway_hono');
  const secret = randomBytes(32).toString('hex');

  const postgres = new EmbeddedPostgres({
    databaseDir: join(tempDir, 'pg'), user: 'postgres', password, port: pgPort,
    persistent: true, createPostgresUser: false,
    initdbFlags: ['--locale=C', '--encoding=UTF8'],
    onLog: () => {}, onError: (message) => console.error(message),
  });
  let postgresStarted = false;
  let db: Client | undefined;
  let honoDb: Client | undefined;
  const targets: Target[] = [];

  try {
    // Build first: a Rust compile error should fail before anything is started.
    const axum = buildAxumConfig(mainUrl);

    await postgres.initialise();
    await postgres.start();
    postgresStarted = true;
    db = new Client({ connectionString: mainUrl });
    db.on('error', () => {});
    await db.connect();
    await db.query('CREATE DATABASE gateway_hono');
    await migratePostgres(mainUrl);
    await migratePostgres(honoSideUrl);

    const assets = join(tempDir, 'assets');
    await mkdir(assets, { recursive: true });
    await writeFile(join(assets, 'index.html'), '<!doctype html><title>bench placeholder</title>\n', 'utf8');
    const vars = { JWT_ACCESS_SECRET: secret, JWT_REFRESH_SECRET: randomBytes(32).toString('hex') };
    const configs = {
      hono: await writeConfig(join(tempDir, 'hono'), honoConfig('idle-game-bench-hono', assets, mainUrl, vars, false)),
      axum: await writeConfig(join(tempDir, 'axum'), axum),
      gateway: await writeConfig(join(tempDir, 'gateway'), honoConfig('idle-game-bench-gateway', assets, honoSideUrl, vars, true)),
    };
    // One after another: concurrent first-time bundling makes failures hard to read.
    for (const [index, name] of NAMES.entries()) {
      const files = name === 'gateway' ? [configs.gateway, configs.axum] : [configs[name]];
      const target = await startWorker(name, files, ports[index], ports[index + 3]);
      targets.push(target);
      await waitReady(target);
      console.log(`${name} ready on http://127.0.0.1:${target.port}`);
    }

    const checks: Json[] = [];

    // 1. Empty table: the static catalog fallback.
    assert.equal((await db.query('SELECT 1 FROM game.stages')).rowCount, 0, 'expected an empty stages table');
    const empty = await parity(targets, 'empty-db-fallback');
    assert.deepEqual(empty.stages.map((s) => s.id), [...STAGES].sort((a, b) => a.sequence - b.sequence).map((s) => s.id));
    checks.push(empty.summary);

    // 2. Real seeded rows.
    await withPostgresConnection(mainUrl, () => seed());
    await withPostgresConnection(honoSideUrl, () => seed());
    assert.equal((await db.query('SELECT 1 FROM game.stages')).rowCount, STAGES.length);
    const seeded = await parity(targets, 'seeded-db');
    assert.ok(seeded.stages.every((s) => s.enabled === true), 'seeded stages must be enabled');
    checks.push(seeded.summary);

    // 3. Malformed arrays and a disabled stage. The new name proves each path really reads the DB.
    const edited = STAGES[1];
    await db.query(
      "UPDATE game.stages SET name = 'bench-db-row', enemy_set = 'not json', boss_timings = '{\"a\":1}', entry_requirement = 'clear_', enabled = 0 WHERE id = $1",
      [edited.id]);
    const malformed = await parity(targets, 'malformed-arrays-disabled-stage');
    const changed = malformed.stages.find((s) => s.id === edited.id);
    assert.ok(changed);
    assert.equal(changed.name, 'bench-db-row');
    assert.deepStrictEqual(changed.enemySet, edited.enemySet);
    assert.deepStrictEqual(changed.bossTimings, edited.bossTimings);
    assert.equal(changed.enabled, false);
    assert.equal(changed.unlocked, true);
    assert.equal(changed.canEnter, false);
    checks.push(malformed.summary);

    await db.query('UPDATE game.stages SET enabled = 1 WHERE id = $1', [edited.id]);
    await withPostgresConnection(mainUrl, () => seed());
    const restored = await parity(targets, 'restored-seed');
    assert.deepStrictEqual(restored.stages, seeded.stages);
    checks.push(restored.summary);

    // 4. Authorization stays on Hono: only the gateway's Hono database has the marker and this player.
    honoDb = new Client({ connectionString: honoSideUrl });
    honoDb.on('error', () => {});
    await honoDb.connect();
    await honoDb.query('UPDATE game.stages SET name = name || $1', [MARKER]);
    const account = await withPostgresConnection(honoSideUrl, () =>
      registerUserTransaction('bench@example.test', 'bench', 'test-only-hash'));
    await honoDb.query(
      `INSERT INTO game.player_stage_progress
         (id, player_id, user_id, stage_id, first_cleared_at, clear_count, created_at, updated_at)
       VALUES ($1, $2, $3, $4, NOW(), 1, NOW(), NOW())`,
      [randomUUID(), account.playerId, account.userId, STAGES[0].id]);
    const token = jwt.sign({ sub: account.userId, type: 'access' }, secret, { expiresIn: '1h' });
    const gateway = targets[2];

    const anonymous = await catalog(gateway);
    assert.deepStrictEqual(anonymous.stages, seeded.stages, 'anonymous gateway request must be answered by Axum');
    const authorized = await catalog(gateway, { Authorization: `Bearer ${token}` });
    assert.ok(authorized.stages.every((s) => s.name.endsWith(MARKER)), 'authorized request must be answered by Hono');
    const first = authorized.stages.find((s) => s.id === STAGES[0].id);
    const second = authorized.stages.find((s) => s.id === STAGES[1].id);
    assert.ok(first?.progress, 'authorized response must include player progress');
    assert.equal(second?.unlocked, true, 'clearing stage 1 must unlock stage 2');
    // Even an unusable token keeps the request on Hono.
    const invalid = await catalog(gateway, { Authorization: 'Bearer invalid' });
    assert.ok(invalid.stages.every((s) => s.name.endsWith(MARKER) && s.progress === null));
    checks.push({ check: 'authorization-stays-on-hono', stages: authorized.stages.length });
    console.log('PASS authorization-stays-on-hono');

    // 5. Latency of the anonymous list on the seeded database.
    const latency: Record<string, Awaited<ReturnType<typeof measure>>> = {};
    for (const concurrency of LEVELS) {
      const result = await measure(targets, restored.texts, concurrency);
      latency[`c${concurrency}`] = result;
      console.log(`\nconcurrency ${concurrency}`);
      console.table(Object.fromEntries(NAMES.map((name) => {
        const { ok, errors, p50Ms, p95Ms, p99Ms, meanMs, requestsPerSecond, measuredSeconds } = result[name];
        return [name, { ok, errors, p50Ms, p95Ms, p99Ms, meanMs, requestsPerSecond, measuredSeconds }];
      })));
    }

    const buildDir = dirname(axum.main as string);
    const artifacts: Record<string, number> = {};
    for (const entry of await readdir(buildDir, { withFileTypes: true })) {
      if (entry.isFile()) artifacts[entry.name] = (await stat(join(buildDir, entry.name))).size;
    }
    const git = (...args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8' }).stdout?.trim() ?? '';
    const report = {
      measuredAt: new Date().toISOString(),
      environment: {
        platform: process.platform, node: process.version,
        cpu: cpus()[0]?.model.trim(), logicalCpus: cpus().length,
        wrangler: (JSON.parse(readFileSync(join(root, 'node_modules', 'wrangler', 'package.json'), 'utf8')) as { version: string }).version,
        postgres: (await db.query<{ server_version: string }>('SHOW server_version')).rows[0].server_version,
        gitHead: git('rev-parse', '--short', 'HEAD'), uncommittedChanges: git('status', '--porcelain') !== '',
      },
      method: {
        requestsPerPathPerLevel: REQUESTS, warmupPerPathPerLevel: WARMUP_REQUESTS, rounds: ROUNDS, concurrency: LEVELS,
        timing: 'request start to last response byte; success = HTTP 200 with the verified body',
        caveats: [
          'Local wrangler dev (workerd) on one machine: no Cloudflare network, Smart Placement or Hyperdrive pooling',
          'Each request opens a new PostgreSQL connection over loopback; production latency will differ',
          'Hono paths log every request at the production LOG_LEVEL; no cold-start or CPU-time measurement',
        ],
      },
      axumBuildArtifactBytes: artifacts,
      checks,
      latency,
    };
    const reportPath = join(root, '.tools', 'axum-bench-results.json');
    await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`\n${JSON.stringify(report, null, 2)}\nReport: ${reportPath}`);

    const failed = Object.values(latency).flatMap((level) => Object.values(level)).reduce((sum, s) => sum + s.errors, 0);
    assert.equal(failed, 0, `${failed} failed requests during measurement (see report)`);
  } catch (error) {
    for (const target of targets) {
      const tail = readFileSync(target.log, 'utf8').split('\n').slice(-30).join('\n');
      console.error(`\n--- ${target.name} log (tail) ---\n${tail}`);
    }
    throw error;
  } finally {
    children.splice(0).forEach(killTree);
    await closePostgresPool();
    await honoDb?.end().catch(() => {});
    await db?.end().catch(() => {});
    if (postgresStarted) await Promise.race([postgres.stop(), delay(15_000, undefined, { ref: false })]);
    removeTempDir();
  }
}

// Explicit exit: embedded-postgres' exit hook would otherwise decide the exit code.
main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);
