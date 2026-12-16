import { setImmediate as nextTurn } from 'node:timers/promises';
import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../app.js';
import { resetAllMemoryStores } from '../core/testing/memory-registry.js';
import { STAGES } from '../data/stages.js';
import { endBattleSession, reportBattleEvent, startBattleSession } from '../modules/battle/index.js';
import { memoryBattleRepo as repo } from '../modules/battle/memory.repository.js';
import * as provider from '../provider.js';
import { clearIdempotencyCache } from '../shared/idempotency.js';
import { DEFAULT_MECH_STATS } from '../shared/mecha-stats.js';
import { clearRateLimits } from '../shared/rate-limit.js';

const userId = 'battle-account';
const playerId = 'battle-profile';
const now = new Date('2026-01-01T00:00:00.000Z');
const stamp = now.toISOString();
const first = STAGES[0];
let authorization: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  vi.stubEnv('DB_DRIVER', 'memory');
  vi.stubEnv('AUTH_PROVIDER', 'local');
  vi.spyOn(provider, 'getBattleRepo').mockResolvedValue(repo);
  const auth = await provider.getAuthRepo();
  vi.spyOn(auth, 'findUserById').mockResolvedValue({
    id: userId, email: 'battle@example.test', nickname: 'pilot', passwordHash: '', status: 'active',
    role: 'user', createdAt: stamp, updatedAt: stamp,
  });
  vi.spyOn(auth, 'findActiveSanctions').mockResolvedValue([]);
  vi.spyOn(auth, 'findProfileByUserId').mockResolvedValue({
    id: 'profile', playerId, userId, nickname: 'pilot', highestStage: 1, createdAt: stamp, updatedAt: stamp,
  });
  const parts = await provider.getPartsRepo();
  vi.spyOn(parts, 'getEquipped').mockResolvedValue(null);
  vi.spyOn(parts, 'getInventory').mockResolvedValue([]);
  vi.spyOn(await provider.getResearchRepo(), 'getAll').mockResolvedValue([]);
  vi.spyOn(await provider.getCraftingRepo(), 'hasBlueprint').mockResolvedValue(true);
  const token = jwt.sign({ sub: userId, type: 'access' }, process.env.JWT_ACCESS_SECRET!, { expiresIn: 900 });
  authorization = 'Bearer ' + token;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetAllMemoryStores();
  clearIdempotencyCache();
  clearRateLimits();
});

function post(path: string, body: unknown, key: string = crypto.randomUUID()) {
  return app.request('/api/battles/' + path, {
    method: 'POST', headers: { authorization, 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(body),
  });
}

function progress(owner: string, stageId: string, clearCount: number) {
  return {
    id: crypto.randomUUID(), playerId: owner, userId, stageId, clearCount,
    unlockedAt: now, firstClearedAt: clearCount ? now : null,
    bestClearTimeMs: clearCount ? 125000 : null, highestBossSequence: clearCount ? 1 : 0,
    createdAt: now, updatedAt: now,
  };
}

function record(owner: string, stageId: string, totalClears: number) {
  return {
    id: crypto.randomUUID(), playerId: owner, stageId, totalClears,
    bestClearTimeSec: totalClears ? 125 : null, bestKillCount: totalClears ? 10 : 0,
    firstClearedAt: totalClears ? now : null, lastClearedAt: totalClears ? now : null,
    createdAt: now, updatedAt: now,
  };
}

describe('GET /api/stages', () => {
  it.each([4, 100])('uses two player queries across %i stages, preferring the profile over legacy rows', async count => {
    const stages = Array.from({ length: count }, (_, i) =>
      STAGES[i] ?? { ...first, sequence: i + 1, id: 'stage_' + i });
    vi.spyOn(repo, 'getStages').mockResolvedValue(stages.reverse());
    // An uncleared canonical row must take precedence in either database return order.
    const owners = count === 4 ? [playerId, userId] : [userId, playerId];
    for (const owner of owners) {
      const clears = owner === playerId ? 0 : 9;
      await repo.upsertPlayerStageProgress(progress(owner, first.id, clears));
      await repo.upsertPlayerRecord(record(owner, first.id, clears));
    }
    await repo.upsertPlayerRecord(record(userId, STAGES[1].id, 2));
    await repo.upsertPlayerStageProgress(progress(userId, STAGES[3].id, 3));
    const listProgress = vi.spyOn(repo, 'listPlayerStageProgress');
    const listRecords = vi.spyOn(repo, 'listPlayerRecords');
    const getProgress = vi.spyOn(repo, 'getPlayerStageProgress');
    const getRecord = vi.spyOn(repo, 'getPlayerRecord');

    const res = await app.request('/api/stages', { headers: { authorization } });
    expect(res.status).toBe(200);
    const body = await res.json() as unknown[];
    expect(body).toHaveLength(count);
    expect(listProgress).toHaveBeenCalledExactlyOnceWith([playerId, userId]);
    expect(listRecords).toHaveBeenCalledExactlyOnceWith([playerId, userId]);
    expect(getProgress).not.toHaveBeenCalled();
    expect(getRecord).not.toHaveBeenCalled();
    expect(body[0]).toMatchObject({
      id: first.id, unlocked: true, canEnter: true, bosses: [{ code: first.bossCodes[0] }],
      progress: { firstClearedAt: null, clearCount: 0, bestClearTimeMs: null, highestBossSequence: 0 },
    });
    expect(body[1]).toMatchObject({ id: STAGES[1].id, unlocked: false, canEnter: false, progress: null });
    expect(body[2]).toMatchObject({ id: STAGES[2].id, unlocked: true, canEnter: true, progress: null });
    expect(body[3]).toMatchObject({
      id: STAGES[3].id, unlocked: true, canEnter: true,
      progress: { firstClearedAt: stamp, clearCount: 3, bestClearTimeMs: 125000, highestBossSequence: 1 },
    });
  });

  it('skips player lookups on anonymous requests and all lookups on a cache hit', async () => {
    const getStages = vi.spyOn(repo, 'getStages');
    const listProgress = vi.spyOn(repo, 'listPlayerStageProgress');
    const listRecords = vi.spyOn(repo, 'listPlayerRecords');
    const cachedStagesBody = '[{"id":"from-cache"}]';
    const cached = await app.request('/api/stages', {}, { cachedStagesBody });
    expect(await cached.text()).toBe(cachedStagesBody);
    expect(getStages).not.toHaveBeenCalled();
    expect((await app.request('/api/stages')).status).toBe(200);
    expect(getStages).toHaveBeenCalledTimes(1);
    expect(listProgress).not.toHaveBeenCalled();
    expect(listRecords).not.toHaveBeenCalled();
  });
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

describe('battle rejection auditing', () => {
  it.each(['progress', 'finish'])('awaits the audit for rejected %s and keeps both identities', async action => {
    const session = await startBattleSession(userId, first.id);
    const entered = deferred();
    const release = deferred();
    const write = vi.spyOn(repo, 'createSecurityEvent').mockImplementation(async () => {
      entered.resolve();
      await release.promise;
    });
    const invalid = action === 'progress'
      ? reportBattleEvent(session.id, userId, { sequence: 1, elapsedSeconds: 30, killsDelta: 1, coreEnergyDelta: 5 })
      : endBattleSession(session.id, userId, { totalKills: 0, totalCoreEnergy: 0, elapsedSeconds: 30, bossDefeated: [] });
    let settled = false;
    const result = invalid.catch((err: unknown) => { settled = true; return err; });
    await entered.promise;
    try {
      await nextTurn();
      expect(settled).toBe(false);
      expect(write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        eventType: 'battle_rejected', code: 'TIME_OUT_OF_RANGE', userId, playerId, sessionId: session.id,
      }));
    } finally {
      release.resolve();
    }
    expect(await result).toMatchObject({ status: 400, code: 'TIME_OUT_OF_RANGE' });
    expect(await repo.getSession(session.id)).toMatchObject({ status: 'active', killsReported: 0 });
  });

  it('preserves the rejection and session when the audit sink fails', async () => {
    const session = await startBattleSession(userId, first.id);
    vi.spyOn(repo, 'createSecurityEvent').mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(endBattleSession(session.id, userId, {
      totalKills: 0, totalCoreEnergy: 0, elapsedSeconds: 0, bossDefeated: [],
    })).rejects.toMatchObject({ status: 400, code: 'TIME_OUT_OF_RANGE' });
    expect((await repo.getSession(session.id))?.status).toBe('active');
  });
});

describe('battle request contracts', () => {
  it.each([
    ['start', {}, 'stageCode가 필요합니다.'],
    ['start', { stageCode: 42 }, 'stageCode가 필요합니다.'],
    ['s/progress', { sequence: 0 }, 'sequence가 필요합니다 (1 이상).'],
    ['s/progress', { sequence: 1, killsDelta: '1', coreEnergyDelta: 0 }, 'killsDelta와 coreEnergyDelta는 숫자여야 합니다.'],
    ['s/upgrades/select', { selectedUpgradeCode: '' }, 'selectedUpgradeCode가 필요합니다.'],
    ['s/finish', { totalKills: 1, totalCoreEnergy: 0, bossDefeated: 'boss', elapsedSeconds: 1 }, 'bossDefeated는 문자열 배열이어야 합니다.'],
  ] as const)('returns the first validation error for %s with %j', async (path, body, error) => {
    const res = await post(path, body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error, code: 'BAD_REQUEST' });
  });

  it('replays progress and finish with the same key even when the rate limit is exhausted', async () => {
    const session = await startBattleSession(userId, first.id);
    await repo.updateWalletScrap(playerId, 0);
    vi.setSystemTime(now.getTime() + 120_000);
    const progressPath = session.id + '/progress';
    for (let sequence = 1; sequence <= 5; sequence++) {
      const event = { sequence, killsDelta: 1, coreEnergyDelta: 5, elapsedSeconds: 120,
        ...(sequence === 5 ? { bossId: first.bossCodes[0] } : {}) };
      const key = crypto.randomUUID();
      const response = await post(progressPath, event, key);
      expect(response.status).toBe(200);
      if (sequence === 5) {
        const replay = await post(progressPath, event, key);
        expect(replay.status).toBe(200);
        expect(await replay.json()).toEqual(await response.json());
        expect((await post(progressPath, event)).status).toBe(429);
      }
    }

    const finishPath = session.id + '/finish';
    const report = { totalKills: 5, totalCoreEnergy: 25, elapsedSeconds: 120, bossDefeated: first.bossCodes };
    const key = crypto.randomUUID();
    const response = await post(finishPath, report, key);
    expect(response.status).toBe(200);
    const replay = await post(finishPath, report, key);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(await response.json());
    expect((await post(finishPath, report)).status).toBe(429);
    expect((await repo.getWalletBalance(playerId))?.scrap).toBe(5);
    expect((await repo.getPlayerRecord(playerId, first.id))?.totalClears).toBe(1);
  });
});

describe('in-memory battle repository', () => {
  it('starts by stage name with a single stats lookup and resets all battle state', async () => {
    const lookup = vi.spyOn(repo, 'getMechStats');
    const session = await startBattleSession(userId, first.name);
    expect(session.stageId).toBe(first.id);
    expect(lookup).toHaveBeenCalledExactlyOnceWith(playerId);
    expect(await repo.getMechStats(playerId)).toEqual(DEFAULT_MECH_STATS);
    await repo.upsertPlayerStageProgress(progress(playerId, first.id, 1));
    await repo.upsertPlayerRecord(record(playerId, first.id, 1));
    await repo.updateWalletScrap(playerId, 7);
    await repo.saveUpgradeChoices(session.id, 2, [{ slot: 0, upgradeId: 'machine_gun_1' }], { battleLevel: 2 });
    expect(await repo.getUpgradeOffers(session.id)).toHaveLength(1);
    expect(await repo.listPlayerStageProgress([playerId])).toHaveLength(1);
    expect(await repo.listPlayerRecords([userId])).toEqual([]);

    resetAllMemoryStores();
    expect(await repo.getSession(session.id)).toBeNull();
    expect(await repo.getMechStats(playerId)).toBeNull();
    expect(await repo.getWalletBalance(playerId)).toBeNull();
    expect(await repo.getUpgradeOffers(session.id)).toEqual([]);
    expect(await repo.listPlayerStageProgress([playerId])).toEqual([]);
    expect(await repo.listPlayerRecords([playerId])).toEqual([]);
  });

  it('rolls back a late failure and allows a retry to grant the reward exactly once', async () => {
    const session = await startBattleSession(userId, first.id);
    await repo.updateWalletScrap(playerId, 2);
    vi.setSystemTime(now.getTime() + 120_000);
    await reportBattleEvent(session.id, userId, {
      sequence: 1, killsDelta: 1, coreEnergyDelta: 5, elapsedSeconds: 120, bossId: first.bossCodes[0],
    });
    const report = { totalKills: 1, totalCoreEnergy: 5, elapsedSeconds: 120, bossDefeated: first.bossCodes };
    vi.spyOn(repo, 'insertCurrencyLedger').mockRejectedValueOnce(new Error('ledger unavailable'));
    await expect(endBattleSession(session.id, userId, report)).rejects.toThrow('ledger unavailable');
    expect((await repo.getSession(session.id))?.status).toBe('active');
    expect(await repo.getBattleResult(session.id)).toBeNull();
    expect((await repo.getWalletBalance(playerId))?.scrap).toBe(2);
    expect(await repo.listPlayerStageProgress([playerId])).toEqual([]);
    expect(await repo.listPlayerRecords([playerId])).toEqual([]);

    await endBattleSession(session.id, userId, report);
    expect((await repo.getWalletBalance(playerId))?.scrap).toBe(3);
    expect((await repo.getPlayerRecord(playerId, first.id))?.totalClears).toBe(1);
  });
});
