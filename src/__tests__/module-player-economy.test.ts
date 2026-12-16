import { describe, it, expect, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { resetAllMemoryStores } from '../core/testing/memory-registry.js';
import type { TransactionRunner } from '../core/ports/economy.port.js';
import type { PlayerResearch } from '../types.js';
import { calculateProduction, GAME } from '../shared/game-math.js';
import {
  createMemoryWalletRepository,
  memoryWalletRepo,
  createEconomyService,
  type MemoryWalletRepository,
} from '../modules/economy/index.js';
import {
  createMemoryPlayerRepository,
  memoryPlayerRepo,
  createPlayerService,
  rankingWealth,
  parseOptionalPagination,
  type MemoryPlayerRepository,
} from '../modules/player/index.js';
import { rankingWealthSql } from '../modules/player/postgres.repository.js';

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

function makeRepos() {
  const walletRepo = createMemoryWalletRepository();
  const playerRepo = createMemoryPlayerRepository({ walletRepo });
  return { walletRepo, playerRepo };
}

async function seedPlayer(
  playerRepo: MemoryPlayerRepository,
  overrides: { id: string; nickname?: string; electricity?: number; electricityPerSecond?: number; lastClaimedAt?: string; createdAt?: string },
) {
  const createdAt = overrides.createdAt ?? new Date().toISOString();
  return playerRepo.createPlayer({
    id: overrides.id,
    nickname: overrides.nickname ?? overrides.id,
    apiKey: crypto.randomUUID(),
    electricity: overrides.electricity ?? 0,
    electricityPerSecond: overrides.electricityPerSecond ?? 1,
    lastClaimedAt: overrides.lastClaimedAt ?? createdAt,
    createdAt,
    updatedAt: createdAt,
  });
}

describe('memory repositories', () => {
  beforeEach(() => resetAllMemoryStores());

  it('creates a wallet alongside the player and resets via resetAllMemoryStores()', async () => {
    await seedPlayer(memoryPlayerRepo, { id: 'mem-1', electricity: 42 });
    expect(await memoryPlayerRepo.getPlayer('mem-1')).toBeDefined();
    expect((await memoryWalletRepo.getBalance('mem-1'))?.balance).toBe(42);

    resetAllMemoryStores();

    expect(await memoryPlayerRepo.getPlayer('mem-1')).toBeUndefined();
    expect(await memoryWalletRepo.getBalance('mem-1')).toBeNull();
    expect(memoryWalletRepo.listLedgerRows()).toEqual([]);
  });

  it('isolated factory instances do not share state', async () => {
    const a = makeRepos();
    const b = makeRepos();
    await seedPlayer(a.playerRepo, { id: 'iso-1' });
    expect(await a.playerRepo.getPlayer('iso-1')).toBeDefined();
    expect(await b.playerRepo.getPlayer('iso-1')).toBeUndefined();
    expect(await b.walletRepo.getBalance('iso-1')).toBeNull();
  });

  it('findByNickname returns exact matches only', async () => {
    const { playerRepo } = makeRepos();
    await seedPlayer(playerRepo, { id: 'n1', nickname: 'alpha' });
    expect((await playerRepo.findByNickname('alpha'))?.id).toBe('n1');
    expect(await playerRepo.findByNickname('alph')).toBeUndefined();
  });

  it('listWithWallets merges wallet state and paginates', async () => {
    const { playerRepo, walletRepo } = makeRepos();
    await seedPlayer(playerRepo, { id: 'w1', createdAt: '2026-01-01T00:00:00.000Z' });
    await seedPlayer(playerRepo, { id: 'w2', createdAt: '2026-01-02T00:00:00.000Z' });
    await walletRepo.adjustBalance({ playerId: 'w2', amount: 77, source: 'test', idempotencyKey: 'k-w2' });

    const all = await playerRepo.listWithWallets();
    expect(all.map((p) => p.id)).toEqual(['w1', 'w2']);
    expect(all[1].electricity).toBe(77);

    const page = await playerRepo.listWithWallets({ limit: 1, offset: 1 });
    expect(page.map((p) => p.id)).toEqual(['w2']);
  });
});

describe('economy service (DI)', () => {
  let walletRepo: MemoryWalletRepository;

  beforeEach(async () => {
    walletRepo = createMemoryWalletRepository();
    await walletRepo.createWallet({
      id: 'wallet-e1', playerId: 'e1', userId: 'e1', electricity: 100, electricityPerSecond: 2,
      balance: 100, lastClaimedAt: iso(0), createdAt: iso(0), updatedAt: iso(0),
    });
  });

  it('adjustBalance is idempotent and rejects conflicting reuse / overdraft', async () => {
    const economy = createEconomyService({ walletRepo });
    const first = await economy.adjustBalance({ playerId: 'e1', amount: 50, source: 'test', idempotencyKey: 'k1' });
    expect(first).toEqual({ balanceAfter: 150, success: true });
    const replay = await economy.adjustBalance({ playerId: 'e1', amount: 50, source: 'test', idempotencyKey: 'k1' });
    expect(replay).toEqual({ balanceAfter: 150, success: false });
    await expect(economy.adjustBalance({ playerId: 'e1', amount: 60, source: 'test', idempotencyKey: 'k1' }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(economy.adjustBalance({ playerId: 'e1', amount: -1000, source: 'test', idempotencyKey: 'k2' }))
      .rejects.toMatchObject({ code: 'INSUFFICIENT_BALANCE' });
    expect((await economy.getBalance('e1'))?.balance).toBe(150);
  });

  it('updateEps / updateLastClaimedAt accept Date or ISO string', async () => {
    const economy = createEconomyService({ walletRepo });
    await economy.updateEps('e1', 9);
    const at = new Date('2026-06-01T00:00:00.000Z');
    await economy.updateLastClaimedAt('e1', at);
    const balance = await economy.getBalance('e1');
    expect(balance?.electricityPerSecond).toBe(9);
    expect(balance?.lastClaimedAt).toBe(at.toISOString());
  });

  it('getLedger orders by createdAt DESC (then id DESC) and honours limit', async () => {
    let tick = Date.parse('2026-01-01T00:00:00.000Z');
    const clocked = createMemoryWalletRepository({ now: () => new Date((tick += 1000)) });
    await clocked.createWallet({
      id: 'wallet-l1', playerId: 'l1', userId: 'l1', electricity: 0, electricityPerSecond: 1,
      balance: 0, lastClaimedAt: iso(0), createdAt: iso(0), updatedAt: iso(0),
    });
    const economy = createEconomyService({ walletRepo: clocked });
    for (const amount of [1, 2, 3]) {
      await economy.adjustBalance({ playerId: 'l1', amount, source: 'test', idempotencyKey: `l-${amount}` });
    }
    const ledger = await economy.getLedger('l1');
    expect(ledger.map((e) => e.amount)).toEqual([3, 2, 1]);
    const times = ledger.map((e) => Date.parse(e.createdAt));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    expect((await economy.getLedger('l1', 2)).map((e) => e.amount)).toEqual([3, 2]);
  });
});

describe('player service (DI)', () => {
  let walletRepo: MemoryWalletRepository;
  let playerRepo: MemoryPlayerRepository;
  let txCalls: number;
  const transaction: TransactionRunner = async (fn) => { txCalls += 1; return fn(); };

  beforeEach(() => {
    ({ walletRepo, playerRepo } = makeRepos());
    txCalls = 0;
  });

  const service = (extra: Partial<Parameters<typeof createPlayerService>[0]> = {}) =>
    createPlayerService({ playerRepo, walletRepo, transaction, logger: { info: () => {} }, ...extra });

  it('createPlayer uses findByNickname to reject duplicates', async () => {
    const svc = service();
    const created = await svc.createPlayer('pilot');
    expect(created).toMatchObject({ nickname: 'pilot', electricity: 0, electricityPerSecond: GAME.BASE_ELECTRICITY_PER_SECOND });
    expect(created).not.toHaveProperty('apiKey');
    expect((await svc.findByNickname('pilot'))?.id).toBe(created.id);
    await expect(svc.createPlayer('pilot')).rejects.toMatchObject({ code: 'NICKNAME_CONFLICT', status: 409 });
  });

  it('claim credits idle production atomically and advances lastClaimedAt', async () => {
    await seedPlayer(playerRepo, { id: 'c1', electricity: 10, electricityPerSecond: 3, lastClaimedAt: iso(10_000) });
    const res = await service().claim('c1', 'claim-key');
    expect(res.elapsedSeconds).toBeGreaterThanOrEqual(10);
    expect(res.claimed).toBe(res.elapsedSeconds * 3);
    expect(res.player.electricity).toBe(10 + res.claimed);
    expect(txCalls).toBe(1);

    const wallet = await walletRepo.getBalance('c1');
    expect(wallet?.balance).toBe(10 + res.claimed);
    expect(Date.now() - Date.parse(wallet!.lastClaimedAt)).toBeLessThan(5_000);
    expect(walletRepo.listLedgerRows()).toHaveLength(1);
  });

  it('claim with a replayed idempotency key is rejected as a duplicate', async () => {
    await seedPlayer(playerRepo, { id: 'c2', electricityPerSecond: 1, lastClaimedAt: iso(5_000) });
    const svc = service();
    const first = await svc.claim('c2', 'dup-key');
    await walletRepo.updateLastClaimedAt('c2', iso(first.elapsedSeconds * 1000));
    await expect(svc.claim('c2', 'dup-key')).rejects.toMatchObject({ code: expect.stringMatching(/DUPLICATE_REQUEST|IDEMPOTENCY_CONFLICT/) });
  });

  it('claim returns zero without touching the wallet when nothing elapsed', async () => {
    await seedPlayer(playerRepo, { id: 'c3', electricity: 5, lastClaimedAt: new Date(Date.now() + 60_000).toISOString() });
    const res = await service().claim('c3', 'k');
    expect(res).toMatchObject({ claimed: 0, elapsedSeconds: 0, maxCapped: false });
    expect(txCalls).toBe(0);
    expect(walletRepo.listLedgerRows()).toHaveLength(0);
  });

  it('upgrade spends electricity and raises EPS inside one transaction', async () => {
    await seedPlayer(playerRepo, { id: 'u1', electricity: 1_000_000, electricityPerSecond: 5 });
    const info = await service().getUpgradeInfo('u1');
    expect(info).toMatchObject({ currentElectricityPerSecond: 5, nextElectricityPerSecond: 6, canAfford: true });

    const res = await service().upgrade('u1', 'up-key');
    expect(res.cost).toBe(info.cost);
    expect(res.newElectricityPerSecond).toBe(6);
    expect(res.player.electricity).toBe(1_000_000 - info.cost);
    expect(txCalls).toBe(1);
    expect((await walletRepo.getBalance('u1'))?.electricityPerSecond).toBe(6);
  });

  it('upgrade rejects when electricity is insufficient', async () => {
    await seedPlayer(playerRepo, { id: 'u2', electricity: 0, electricityPerSecond: 5 });
    await expect(service().upgrade('u2', 'k')).rejects.toMatchObject({ status: 400 });
    expect(txCalls).toBe(0);
  });

  it('upgrade surfaces failures raised inside the transaction runner', async () => {
    await seedPlayer(playerRepo, { id: 'u3', electricity: 1_000_000, electricityPerSecond: 5 });
    const failingWallet: MemoryWalletRepository = {
      ...walletRepo,
      updateEps: async () => { throw new Error('eps-write-failed'); },
    };
    const svc = createPlayerService({ playerRepo, walletRepo: failingWallet, transaction, logger: { info: () => {} } });
    await expect(svc.upgrade('u3', 'k')).rejects.toThrow('eps-write-failed');
    expect(txCalls).toBe(1);
    expect((await walletRepo.getBalance('u3'))?.electricityPerSecond).toBe(5);
  });

  it('research bonus is resolved lazily and failures fall back to defaults', async () => {
    await seedPlayer(playerRepo, { id: 'r1', electricityPerSecond: 2, lastClaimedAt: iso(10_000) });
    const research: PlayerResearch[] = [];
    const ok = service({ researchRepo: async () => ({ getAll: async () => research }) });
    const broken = service({ researchRepo: async () => { throw new Error('no research'); } });
    const a = await ok.getClaimPreview('r1');
    const b = await broken.getClaimPreview('r1');
    expect(a.electricityPerSecond).toBe(2);
    expect(b.pending).toBeGreaterThanOrEqual(a.pending);
  });

  it('getWallet resolves the player via the auth profile', async () => {
    await seedPlayer(playerRepo, { id: 'p-w', electricity: 12 });
    const svc = service({
      authRepo: { findProfileByUserId: async (userId) => (userId === 'user-w' ? {
        id: 'prof', playerId: 'p-w', userId, nickname: 'w', highestStage: 0, createdAt: iso(0), updatedAt: iso(0),
      } : undefined) },
    });
    expect(await svc.getWallet('user-w')).toEqual({ playerId: 'p-w', electricity: 12, scrap: 0, electricityPerSecond: 1 });
    await expect(svc.getWallet('nobody')).rejects.toMatchObject({ status: 404 });
  });

  it('rankings are ordered by totalWealth DESC, id ASC and paginate', async () => {
    const past = iso(10_000);
    await seedPlayer(playerRepo, { id: 'b', electricity: 100, electricityPerSecond: 0, lastClaimedAt: past });
    await seedPlayer(playerRepo, { id: 'a', electricity: 100, electricityPerSecond: 0, lastClaimedAt: past });
    await seedPlayer(playerRepo, { id: 'rich', electricity: 1000, electricityPerSecond: 10, lastClaimedAt: past });
    await seedPlayer(playerRepo, { id: 'poor', electricity: 1, electricityPerSecond: 1, lastClaimedAt: past });

    const svc = service();
    const all = await svc.getRankings();
    expect(all.map((r) => r.id)).toEqual(['rich', 'a', 'b', 'poor']);
    expect(all[0].totalWealth).toBeGreaterThanOrEqual(1000 + 10 * 10);

    const page = await svc.getRankings(parseOptionalPagination('2', '1'));
    expect(page.map((r) => r.id)).toEqual(['a', 'b']);
  });

  it('rankings fall back to in-memory calculation when listRankings is absent', async () => {
    await seedPlayer(playerRepo, { id: 'x', electricity: 5, electricityPerSecond: 1, lastClaimedAt: iso(3_000) });
    await seedPlayer(playerRepo, { id: 'y', electricity: 50, electricityPerSecond: 1, lastClaimedAt: iso(3_000) });
    const { listRankings: _lr, listWithWallets: _lw, findByNickname: _fn, ...legacyRepo } = playerRepo;
    const svc = createPlayerService({ playerRepo: legacyRepo, walletRepo, logger: { info: () => {} } });
    const rankings = await svc.getRankings();
    expect(rankings.map((r) => r.id)).toEqual(['y', 'x']);
    expect((await svc.getRankings({ limit: 1, offset: 1 })).map((r) => r.id)).toEqual(['x']);
    expect((await svc.listPlayers({ limit: 1, offset: 0 }))).toHaveLength(1);
    await expect(svc.createPlayer('x')).rejects.toMatchObject({ code: 'NICKNAME_CONFLICT' });
  });
});

describe('listRankings calculation parity', () => {
  it('memory/SQL formula matches calculateProduction (no research bonus) across the idle cap', () => {
    const nowMs = Date.now();
    const cases = [0, 999, 1000, 1_500, 59_999, 3_600_000, GAME.MAX_IDLE_SECONDS * 1000 - 1, GAME.MAX_IDLE_SECONDS * 1000 + 50_000, -5_000];
    for (const msAgo of cases) {
      for (const eps of [0, 1, 7, 250]) {
        const lastClaimedAt = new Date(nowMs - msAgo).toISOString();
        const expected = 123 + calculateProductionAt(lastClaimedAt, eps, nowMs);
        const actual = rankingWealth(
          { playerId: 'p', currency: 'electricity', balance: 123, scrap: 0, electricityPerSecond: eps, lastClaimedAt },
          nowMs,
          GAME.MAX_IDLE_SECONDS,
        );
        expect(actual, `msAgo=${msAgo} eps=${eps}`).toBe(expected);
      }
    }
  });

  it('Postgres listRankings expression uses the same clamp/floor shape', () => {
    const query = new PgDialect().sqlToQuery(rankingWealthSql(GAME.MAX_IDLE_SECONDS));
    const text = query.sql.replace(/\s+/g, ' ');
    expect(text).toContain('FLOOR(LEAST(GREATEST(0, EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - "game"."wallet_balances"."last_claimed_at"))),');
    expect(text).toContain('"game"."wallet_balances"."electricity_per_second"');
    expect(text).toContain('"game"."wallet_balances"."electricity"');
    expect(query.params).toEqual([GAME.MAX_IDLE_SECONDS]);
  });
});

/** calculateProduction evaluated at a fixed `nowMs` (it reads Date.now()). */
function calculateProductionAt(lastClaimedAt: string, eps: number, nowMs: number): number {
  const realNow = Date.now;
  Date.now = () => nowMs;
  try {
    return calculateProduction(lastClaimedAt, eps).produced;
  } finally {
    Date.now = realNow;
  }
}
