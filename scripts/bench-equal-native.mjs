import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { Agent, request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import jwt from 'jsonwebtoken';

const names = ['hono', 'axum', 'go'];
const count = Number(process.env.BENCH_REQUESTS ?? 360);
assert.ok(Number.isSafeInteger(count) && count > 0 && count % 6 === 0);
const fixed = path => resolve('scripts', `equal-native-${path}`);
const suffix = process.platform === 'win32' ? '.exe' : '';
const ports = await Promise.all(Array.from({ length: 4 }, async () => {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  return [server, server.address().port];
}));
await Promise.all(ports.map(([s]) => new Promise((resolve, reject) => s.close(e => e ? reject(e) : resolve()))));
const [dbPort, ...httpPorts] = ports.map(([, p]) => p);
await mkdir('.tools', { recursive: true });
const dir = await mkdtemp(resolve('.tools', 'equal-native-'));
const password = randomUUID();
const jwtKey = randomUUID();
const db = new EmbeddedPostgres({ databaseDir: resolve(dir, 'db'), user: 'postgres', password, port: dbPort, persistent: true, createPostgresUser: false, initdbFlags: ['--locale=C', '--encoding=UTF8'], onLog() {}, onError: console.error });
const app = {};
const agents = Object.fromEntries(names.map(name => [name, new Agent({ keepAlive: true, maxSockets: 16 })]));
let pg;
let started = false;
const token = (sub, expiresIn = '1h') => jwt.sign({ sub }, jwtKey, { algorithm: 'HS256', expiresIn });
function request(name, kind, bearer, key) {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1', port: app[name].port, path: `/bench/${kind}`, agent: agents[name],
      method: kind === 'read' ? 'GET' : 'POST', signal: AbortSignal.timeout(5000),
      headers: { ...(bearer && { Authorization: `Bearer ${bearer}` }), ...(key && { 'Idempotency-Key': key }) },
    }, r => {
      let body = '';
      r.setEncoding('utf8').on('data', chunk => { body += chunk; });
      r.on('error', reject);
      r.on('end', () => resolve({ status: r.statusCode, body, ms: performance.now() - start, headers: r.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}
function check(reply, status, body) {
  assert.equal(reply.status, status, reply.body);
  assert.match(reply.headers['content-type'] ?? '', /^application\/json/);
  assert.equal(reply.headers['cache-control'], 'no-store');
  assert.equal(reply.headers['x-content-type-options'], 'nosniff');
  assert.deepEqual(JSON.parse(reply.body), body);
}
async function owner() {
  const id = randomUUID();
  await pg.query('INSERT INTO bench.wallet(owner) VALUES ($1)', [id]);
  return id;
}
async function measure(name, kind, concurrency, n, times) {
  const subjects = Array.from({ length: concurrency }, randomUUID);
  await pg.query('INSERT INTO bench.wallet(owner) SELECT unnest($1::uuid[])', [subjects]);
  const tokens = subjects.map(id => token(id));
  const keys = kind === 'claim' ? Array.from({ length: n }, randomUUID) : [];
  let cursor = 0;
  const expected = new Array(concurrency);
  await Promise.all(tokens.map(async (signed, lane) => {
    let balance = 0;
    for (let i; (i = cursor++) < n;) {
      const r = await request(name, kind, signed, keys[i]);
      check(r, 200, { balance: kind === 'claim' ? ++balance : 0 });
      times.push(r.ms);
    }
    expected[lane] = balance;
  }));
  if (kind === 'claim') {
    const { rows } = await pg.query('SELECT owner, balance FROM bench.wallet WHERE owner = ANY($1::uuid[])', [subjects]);
    const actual = new Map(rows.map(row => [row.owner, row.balance]));
    assert.deepEqual(subjects.map(id => actual.get(id)), expected);
  }
}
try {
  await db.initialise();
  await db.start();
  started = true;
  pg = db.getPgClient();
  await pg.connect();
  await pg.query(await readFile(fixed('schema.sql'), 'utf8'));
  const binaries = [process.execPath, resolve(`axum-native/target/release/idle-game-axum-native${suffix}`), resolve(`.tools/idle-game-go-native${suffix}`)];
  for (const [i, name] of names.entries()) {
    const port = httpPorts[i];
    const child = spawn(binaries[i], i === 0 ? [fixed('hono.mjs')] : [], {
      stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env, PORT: String(port), DATABASE_URL: `postgresql://postgres:${password}@127.0.0.1:${dbPort}/postgres?sslmode=disable&application_name=equal-${name}`,
        EQUAL_BENCH: '1', JWT_KEY: jwtKey, BENCH_READ_SQL: fixed('read.sql'), BENCH_WRITE_SQL: fixed('write.sql'),
        CATALOG_PATH: resolve('axum-worker/src/catalog.generated.json') },
    });
    child.on('error', error => { console.error(name, error.message); });
    app[name] = { port, child };
    const deadline = Date.now() + 12000;
    while (true) {
      try { check(await request(name, 'read'), 401, { error: 'unauthorized' }); break; }
      catch (e) { if (Date.now() >= deadline || child.exitCode !== null) throw e; await new Promise(r => setTimeout(r, 100)); }
    }
    const id = await owner();
    const valid = token(id);
    check(await request(name, 'read', token(id, '-10s')), 401, { error: 'unauthorized' });
    check(await request(name, 'read', jwt.sign({ sub: id }, 'different-key', { expiresIn: '1h' })), 401, { error: 'unauthorized' });
    check(await request(name, 'read', token(randomUUID())), 404, { error: 'not_found' });
    check(await request(name, 'claim', valid, 'bad-key'), 400, { error: 'invalid_key' });
    check(await request(name, 'claim', token(randomUUID()), randomUUID()), 404, { error: 'not_found' });
    const key = randomUUID();
    const replies = await Promise.all(Array.from({ length: 6 }, () => request(name, 'claim', valid, key)));
    for (const r of replies) check(r, 200, { balance: 1 });
    check(await request(name, 'read', valid), 200, { balance: 1 });
    assert.deepEqual((await pg.query('SELECT count(*)::int AS n FROM bench.claim WHERE owner=$1', [id])).rows, [{ n: 1 }]);
    await pg.query(`ALTER TABLE bench.wallet ADD CHECK (balance < 2) NOT VALID`);
    const rejectedKey = randomUUID();
    check(await request(name, 'claim', valid, rejectedKey), 503, { error: 'database_unavailable' });
    check(await request(name, 'read', valid), 200, { balance: 1 });
    assert.deepEqual((await pg.query('SELECT count(*)::int AS n FROM bench.claim WHERE owner=$1 AND request_key=$2', [id,rejectedKey])).rows, [{ n: 0 }]);
    await pg.query('ALTER TABLE bench.wallet DROP CONSTRAINT wallet_balance_check');
    check(await request(name, 'claim', valid, rejectedKey), 200, { balance: 2 });
    console.log(`PASS ${name}: auth, missing wallet, replay, rollback and retry`);
  }
  const summary = {};
  for (const kind of ['read', 'claim']) for (const concurrency of [1, 16]) {
    const times = Object.fromEntries(names.map(name => [name, []]));
    for (const name of names) await measure(name, kind, concurrency, 128, []);
    for (let round = 0; round < 6; round++) for (let i = 0; i < names.length; i++) {
      const name = names[(round+i) % names.length];
      await measure(name, kind, concurrency, count / 6, times[name]);
    }
    const group = `${kind}-c${concurrency}`;
    summary[group] = {};
    for (const name of names) {
      const sorted = times[name].sort((a,b) => a-b);
      const q = p => +sorted[Math.ceil(p * sorted.length)-1].toFixed(2);
      summary[group][name] = { count: sorted.length, p50: q(.5), p95: q(.95), p99: q(.99) };
    }
    console.log(group); console.table(summary[group]);
  }
  const pools = (await pg.query("SELECT application_name AS name, count(*)::int AS connections FROM pg_stat_activity WHERE application_name LIKE 'equal-%' GROUP BY 1")).rows;
  assert.equal(pools.length, 3);
  assert.ok(pools.every(p => p.connections <= 10));
  await writeFile('.tools/equal-native-results.json', JSON.stringify({ summary, pools }, null, 2));
} finally {
  for (const agent of Object.values(agents)) agent.destroy();
  await Promise.all(Object.values(app).map(async ({ child }) => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
  }));
  await pg?.end();
  if (started) await db.stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
