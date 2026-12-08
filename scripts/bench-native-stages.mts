/**
 * Local-only parity and latency comparison: native Axum, Go, and Hono on Node, GET /api/stages.
 *
 *   node axum-worker/scripts/generate-catalog.mjs
 *   cargo build --release --manifest-path axum-native/Cargo.toml
 *   mkdir -p .tools
 *   (cd go-native && go build -o ../.tools/idle-game-go-native .)  # append .exe on Windows
 *   npx tsx scripts/bench-native-stages.mts
 *
 * All servers listen on 127.0.0.1, read the same throwaway embedded PostgreSQL and keep
 * a pool of at most 10 connections. Only one of them is under load at any moment.
 *
 * Optional environment: BENCH_REQUESTS (measured per server and level, default 200),
 * BENCH_WARMUP (initial requests per server, default 500), BENCH_LEVELS (default "1,4,16"),
 * BENCH_MAX_SECONDS (abort limit after compiling, default 240).
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { Agent, request } from 'node:http';
import { createServer } from 'node:net';
import { cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import { Client } from 'pg';
import { STAGES } from '../src/data/stages.js';
import { seed } from '../src/db/battle-seed.js';
import { withPostgresConnection } from '../src/db/postgres-connection.js';
import { migratePostgres } from '../src/db/postgres-migrate.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root); // migratePostgres reads supabase/migrations relative to the cwd

function positive(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  assert.ok(Number.isInteger(value) && value > 0, `${name} must be a positive integer`);
  return value;
}

const REQUESTS = positive('BENCH_REQUESTS', 200);
const WARMUP = positive('BENCH_WARMUP', 500);
const MAX_SECONDS = positive('BENCH_MAX_SECONDS', 240);
const LEVELS = (process.env.BENCH_LEVELS ?? '1,4,16').split(',').map(Number);
assert.ok(LEVELS.every((level) => Number.isInteger(level) && level > 0), 'BENCH_LEVELS must list positive integers');
const ROUNDS = Math.min(4, REQUESTS);
const LEVEL_WARMUP = 48;
const POOL_MAX = 10;
const NAMES = ['hono', 'axum', 'go'] as const;

type Name = (typeof NAMES)[number];
interface Target { name: Name; port: number; child: ChildProcess; log: string }
interface Reply { status: number; type: string; text: string; headerBytes: number; ms: number }
interface Samples { ms: number[]; errors: string[]; wallMs: number; clientCpuMs: number }
type Stage = { id: string; name: string; enabled: boolean; progress: unknown };

const children: ChildProcess[] = [];
const abort = new AbortController();
let tempDir = '';

function removeTempDir(): void {
  if (!tempDir) return;
  try {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    tempDir = '';
  } catch (error) {
    console.error(`Could not remove ${tempDir}: ${String(error)}`);
  }
}

// Last line of defence for Ctrl+C and crashes. Neither server spawns processes of its own.
process.on('exit', () => {
  for (const child of children) child.kill('SIGKILL');
  removeTempDir();
});

async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(Array.from({ length: count }, () => new Promise<ReturnType<typeof createServer>>((done, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => done(server));
  })));
  const ports = servers.map((server) => {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return address.port;
  });
  await Promise.all(servers.map((server) => new Promise((done) => server.close(done))));
  return ports;
}

/** Compiles src the way `npm run build` does, but into the temp directory. */
async function compileHono(): Promise<string> {
  const outDir = join(tempDir, 'dist');
  const config = join(tempDir, 'tsconfig.json');
  await writeFile(config, JSON.stringify({
    extends: join(root, 'tsconfig.json'),
    compilerOptions: { rootDir: join(root, 'src'), outDir },
    include: [],
    files: [join(root, 'src', 'app.ts'), join(root, 'src', 'shared', 'validate-secrets.ts')],
  }), 'utf8');
  const result = spawnSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', config],
    { cwd: root, stdio: 'inherit', timeout: 90_000 });
  assert.equal(result.status, 0, 'compiling the Hono app failed');
  return outDir;
}

/** No inherited database, auth, logging or runtime tuning settings. */
function serverEnvironment(extra: Record<string, string>): NodeJS.ProcessEnv {
  const blocked = /^(PG|JWT_|SUPABASE_|RUST_|TOKIO_|BENCH_)|^(PORT|DATABASE_URL|DB_DRIVER|AUTH_PROVIDER|NODE_ENV|NODE_OPTIONS|LOG_LEVEL|CORS_ORIGIN)$/i;
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !blocked.test(key)));
  return { ...inherited, LOG_LEVEL: 'silent', ...extra };
}

function start(name: Name, command: string, args: string[], port: number, env: Record<string, string>): Target {
  const log = join(tempDir, `${name}.log`);
  const output = openSync(log, 'w'); // a file, so the load generator spends no time draining pipes
  const child = spawn(command, args, {
    cwd: tempDir, stdio: ['ignore', output, output], env: serverEnvironment({ ...env, PORT: String(port) }),
  });
  closeSync(output);
  child.on('error', (error) => console.error(`${name}: ${error.message}`));
  children.push(child);
  return { name, port, child, log };
}

/** Timed from request start to the last body byte. */
function get(target: Target, agent: Agent | false): Promise<Reply> {
  return new Promise((done, reject) => {
    const started = performance.now();
    const req = request({ host: '127.0.0.1', port: target.port, path: '/api/stages', agent }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => done({
        ms: performance.now() - started,
        status: res.statusCode ?? 0,
        type: String(res.headers['content-type'] ?? ''),
        headerBytes: res.rawHeaders.reduce((sum, part) => sum + Buffer.byteLength(part) + 2, 0),
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.setTimeout(10_000, () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function waitReady(target: Target): Promise<void> {
  const deadline = Date.now() + 30_000;
  let last = 'no response';
  while (Date.now() < deadline && !abort.signal.aborted) {
    assert.equal(target.child.exitCode, null, `${target.name}: server exited early`);
    try {
      const reply = await get(target, false);
      if (reply.status === 200) return;
      last = `HTTP ${reply.status} ${reply.text.slice(0, 300)}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await delay(100);
  }
  throw new Error(`${target.name} not ready: ${last}`);
}

/** Require the same parsed JSON list from each server; report byte equality separately. */
async function parity(targets: Target[], check: string) {
  const replies: Reply[] = [];
  const parsed: Stage[][] = [];
  for (const target of targets) {
    const reply = await get(target, false);
    assert.equal(reply.status, 200, `${check}: ${target.name} HTTP ${reply.status} ${reply.text.slice(0, 300)}`);
    assert.match(reply.type, /^application\/json/, `${check}: ${target.name} content-type ${reply.type}`);
    const body: unknown = JSON.parse(reply.text);
    assert.ok(Array.isArray(body), `${check}: ${target.name} body is not a list`);
    replies.push(reply);
    parsed.push(body as Stage[]);
  }
  for (let i = 1; i < targets.length; i++) {
    assert.deepStrictEqual(parsed[i], parsed[0], `${check}: ${targets[i].name} differs from hono`);
  }
  const byName = <T,>(pick: (reply: Reply) => T) =>
    Object.fromEntries(targets.map((target, i) => [target.name, pick(replies[i])])) as Record<Name, T>;
  const summary = {
    check, status: byName((r) => r.status), stages: parsed[0].length,
    bodyBytes: byName((r) => Buffer.byteLength(r.text)), headerBytes: byName((r) => r.headerBytes),
    byteIdentical: replies.every(reply => reply.text === replies[0].text),
  };
  console.log(`PASS ${check}: ${summary.stages} stages, byte-identical=${summary.byteIdentical}`);
  return { stages: parsed[0], texts: byName((r) => r.text), summary };
}

/** `count` requests with `concurrency` in flight; every body must equal that server's verified one. */
async function batch(target: Target, expected: string, count: number, concurrency: number): Promise<Samples> {
  const samples: Samples = { ms: [], errors: [], wallMs: 0, clientCpuMs: 0 };
  const agent = new Agent({ keepAlive: true, maxSockets: concurrency }); // per batch: no stale idle sockets
  try {
    // Untimed: open the keep-alive sockets. A failure here shows up again in the measured requests.
    await Promise.allSettled(Array.from({ length: concurrency }, () => get(target, agent)));
    let remaining = count;
    const cpu = process.cpuUsage();
    const started = performance.now();
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (!abort.signal.aborted && remaining-- > 0) {
        try {
          const reply = await get(target, agent);
          if (reply.status === 200 && reply.text === expected) samples.ms.push(reply.ms);
          else samples.errors.push(reply.status === 200 ? 'body mismatch' : `HTTP ${reply.status}`);
        } catch (error) {
          samples.errors.push(error instanceof Error ? error.message : String(error));
        }
      }
    }));
    samples.wallMs = performance.now() - started;
    const used = process.cpuUsage(cpu);
    samples.clientCpuMs = (used.user + used.system) / 1000;
  } finally {
    agent.destroy();
  }
  abort.signal.throwIfAborted();
  return samples;
}

const round = (value: number) => Math.round(value * 100) / 100;

function describe(parts: Samples[]) {
  const sorted = parts.flatMap((part) => part.ms).sort((a, b) => a - b);
  const errors = parts.flatMap((part) => part.errors);
  const wallMs = parts.reduce((sum, part) => sum + part.wallMs, 0);
  const at = (p: number) => (sorted.length ? round(sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]) : null);
  return {
    ok: sorted.length,
    errors: errors.length,
    errorKinds: [...new Set(errors)],
    p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99), maxMs: at(1),
    meanMs: sorted.length ? round(sorted.reduce((sum, ms) => sum + ms, 0) / sorted.length) : null,
    requestsPerSecond: wallMs ? round(sorted.length / (wallMs / 1000)) : null,
    measuredSeconds: round(wallMs / 1000),
    /** Near 1 means the single-threaded load generator, not the server, may limit throughput. */
    clientCpuShare: wallMs ? round(parts.reduce((sum, part) => sum + part.clientCpuMs, 0) / wallMs) : null,
  };
}

async function warmUp(targets: Target[], texts: Record<Name, string>, count: number, concurrency: number): Promise<void> {
  for (const target of targets) {
    const { errors } = await batch(target, texts[target.name], count, concurrency);
    assert.deepEqual(errors, [], `${target.name}: warmup errors at c=${concurrency}`);
  }
}

/** Rotate the order each round to distribute machine drift across the servers. */
async function measure(targets: Target[], texts: Record<Name, string>, concurrency: number) {
  await warmUp(targets, texts, LEVEL_WARMUP, concurrency);
  const parts: Record<Name, Samples[]> = { hono: [], axum: [], go: [] };
  for (let r = 0; r < ROUNDS; r++) {
    const size = Math.floor(REQUESTS / ROUNDS) + (r < REQUESTS % ROUNDS ? 1 : 0);
    for (let i = 0; i < targets.length; i++) {
      const target = targets[(r + i) % targets.length];
      parts[target.name].push(await batch(target, texts[target.name], size, concurrency));
    }
  }
  return { hono: describe(parts.hono), axum: describe(parts.axum), go: describe(parts.go) };
}

async function main(): Promise<void> {
  const binary = join(root, 'axum-native', 'target', 'release',
    `idle-game-axum-native${process.platform === 'win32' ? '.exe' : ''}`);
  assert.ok(existsSync(binary), `Missing ${binary}; run cargo build --release --manifest-path axum-native/Cargo.toml`);
  const goBinary = join(root, '.tools', `idle-game-go-native${process.platform === 'win32' ? '.exe' : ''}`);
  assert.ok(existsSync(goBinary), `Missing ${goBinary}; run go build from go-native with this output path`);

  await mkdir(join(root, '.tools'), { recursive: true });
  tempDir = await mkdtemp(join(root, '.tools', 'native-bench-'));
  const dist = await compileHono();
  const [pgPort, honoPort, axumPort, goPort] = await freePorts(4);
  const password = randomBytes(18).toString('hex');
  const url = (app: string) =>
    `postgresql://postgres:${password}@127.0.0.1:${pgPort}/postgres?sslmode=disable&application_name=${app}`;
  const adminUrl = url('bench-admin');

  const postgres = new EmbeddedPostgres({
    databaseDir: join(tempDir, 'pg'), user: 'postgres', password, port: pgPort,
    persistent: true, createPostgresUser: false,
    initdbFlags: ['--locale=C', '--encoding=UTF8'],
    onLog: () => {}, onError: (message) => console.error(message),
  });
  let postgresStarted = false;
  let db: Client | undefined;
  const targets: Target[] = [];

  const run = async (): Promise<void> => {
    await postgres.initialise();
    await postgres.start();
    postgresStarted = true;
    const admin = new Client({ connectionString: adminUrl });
    db = admin;
    admin.on('error', () => {});
    await admin.connect();
    await migratePostgres(adminUrl);

    targets.push(start('hono', process.execPath, [join(root, 'scripts', 'bench-native-hono.mts')], honoPort, {
      BENCH_DIST: dist, NODE_ENV: 'production', DB_DRIVER: 'postgres', DATABASE_URL: url('bench-hono'),
      JWT_ACCESS_SECRET: randomBytes(32).toString('hex'), JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
    }));
    targets.push(start('axum', binary, [], axumPort, { DATABASE_URL: url('bench-axum') }));
    targets.push(start('go', goBinary, [], goPort, {
      DATABASE_URL: url('bench-go'),
      CATALOG_PATH: join(root, 'axum-worker', 'src', 'catalog.generated.json'),
    }));
    for (const target of targets) await waitReady(target);

    const count = async () => (await admin.query('SELECT 1 FROM game.stages')).rowCount;
    const ids = [...STAGES].sort((a, b) => a.sequence - b.sequence).map((stage) => stage.id);

    // 1. Empty table: the static catalog fallback.
    assert.equal(await count(), 0, 'expected an empty stages table');
    const empty = await parity(targets, 'empty-db-fallback');
    assert.deepStrictEqual(empty.stages.map((stage) => stage.id), ids);

    // 2. Real seeded rows.
    await withPostgresConnection(adminUrl, () => seed());
    assert.equal(await count(), STAGES.length);
    const seeded = await parity(targets, 'seeded-db');
    assert.deepStrictEqual(seeded.stages.map((stage) => stage.id), ids);
    assert.ok(seeded.stages.every((stage) => stage.enabled && stage.progress === null));

    // 3. Seeded rows look like the fallback, so prove every server reads the database.
    await admin.query("UPDATE game.stages SET name = 'bench-db-row', enemy_set = 'invalid', enabled = 0, entry_requirement = 'clear_' WHERE id = $1", [STAGES[1].id]);
    const marked = await parity(targets, 'database-read-proof');
    assert.equal(marked.stages.find((stage) => stage.id === STAGES[1].id)?.name, 'bench-db-row');
    assert.equal(marked.stages.find((stage) => stage.id === STAGES[1].id)?.enabled, false);
    await admin.query('UPDATE game.stages SET enabled = 1 WHERE id = $1', [STAGES[1].id]);
    await withPostgresConnection(adminUrl, () => seed());
    const restored = await parity(targets, 'restored-seed');
    assert.deepStrictEqual(restored.stages, seeded.stages);

    // 4. Latency on the seeded database. Warm up connections and the Node JIT.
    await warmUp(targets, restored.texts, WARMUP, POOL_MAX);
    const latency: Record<string, Awaited<ReturnType<typeof measure>>> = {};
    const poolConnections: Record<string, Record<string, number>> = {};
    for (const concurrency of LEVELS) {
      const result = await measure(targets, restored.texts, concurrency);
      latency[`c${concurrency}`] = result;
      const { rows } = await admin.query<{ name: string; connections: number }>(
        "SELECT application_name AS name, count(*)::int AS connections FROM pg_stat_activity WHERE application_name IN ('bench-hono', 'bench-axum', 'bench-go') GROUP BY 1");
      poolConnections[`c${concurrency}`] = Object.fromEntries(rows.map((row) => [row.name, row.connections]));
      assert.ok(rows.length === NAMES.length && rows.every((row) => row.connections <= POOL_MAX), 'unexpected pool connections');
      console.log(`\nconcurrency ${concurrency}`);
      console.table(Object.fromEntries(NAMES.map((name) => {
        const { errorKinds: _kinds, ...row } = result[name];
        return [name, row];
      })));
    }

    const git = (...args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8' }).stdout?.trim() ?? '';
    const report = {
      measuredAt: new Date().toISOString(),
      environment: {
        platform: process.platform, node: process.version,
        cpu: cpus()[0]?.model.trim(), logicalCpus: cpus().length,
        postgres: (await admin.query<{ server_version: string }>('SHOW server_version')).rows[0].server_version,
        gitHead: git('rev-parse', '--short', 'HEAD'), uncommittedChanges: git('status', '--porcelain') !== '',
        axumBinaryBytes: statSync(binary).size, axumBinaryBuiltAt: statSync(binary).mtime.toISOString(),
        goBinaryBytes: statSync(goBinary).size, goBinaryBuiltAt: statSync(goBinary).mtime.toISOString(),
      },
      method: {
        requestsPerServerPerLevel: REQUESTS, rounds: ROUNDS, concurrency: LEVELS,
        initialWarmupPerServer: WARMUP, warmupPerServerPerLevel: LEVEL_WARMUP, poolMax: POOL_MAX,
        timing: 'request start to last response byte on keep-alive sockets; success = HTTP 200 with the verified body',
        caveats: [
          'One machine over loopback: load generator, servers and PostgreSQL share the CPU',
          'Node serves on one JavaScript thread; Tokio and Go can use multiple cores',
          'Hono is the whole app (security headers, CORS, request id, metrics); Axum and Go serve one route without them',
          'p99 of a few hundred samples rests on the slowest few requests; no cold-start, memory or server CPU measurement',
        ],
      },
      checks: [empty.summary, seeded.summary, marked.summary, restored.summary],
      poolConnections,
      latency,
    };
    const reportPath = join(root, '.tools', 'native-bench-results.json');
    await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`\nReport: ${reportPath}`);

    const failed = Object.values(latency).flatMap((level) => Object.values(level)).reduce((sum, s) => sum + s.errors, 0);
    assert.equal(failed, 0, `${failed} failed requests during measurement (see report)`);
  };

  const timer = setTimeout(() => abort.abort(new Error(`exceeded BENCH_MAX_SECONDS=${MAX_SECONDS}`)), MAX_SECONDS * 1000);
  try {
    await Promise.race([run(), new Promise<never>((_, reject) => {
      abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true });
    })]);
  } catch (error) {
    for (const target of targets) {
      console.error(`\n--- ${target.name} log (tail) ---\n${readFileSync(target.log, 'utf8').split('\n').slice(-30).join('\n')}`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    abort.abort(); // stops any load still running after a failure
    await Promise.all(children.splice(0).map((child) => new Promise<void>((done) => {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) return done();
      child.once('exit', () => done());
      child.kill('SIGKILL');
    })));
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
