import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAllMemoryStores } from '../core/testing/memory-registry.js';
import { getRepoDriver, resetAllRepos } from '../provider.js';
import { logger } from '../shared/logger.js';
import { memoryAuthRepo } from '../modules/auth/memory.repository.js';
import { memoryAdminRepo } from '../modules/admin/memory.repository.js';
import { memoryPlayerRepo } from '../modules/player/memory.repository.js';
import { memoryWalletRepo } from '../modules/economy/memory.repository.js';
import { memoryPartsRepo } from '../modules/mecha/memory.repository.js';
import { memoryBattleRepo } from '../modules/battle/memory.repository.js';
import type { Player } from '../types.js';

const ENV_KEYS = ['DB_DRIVER', 'NODE_ENV', 'DATABASE_URL'] as const;
const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('provider driver selection', () => {
  it('uses the memory backend for DB_DRIVER=memory and treats json as a single-warning alias', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    process.env.DB_DRIVER = 'memory';
    expect(getRepoDriver()).toBe('memory');
    expect(warn).not.toHaveBeenCalled();

    process.env.DB_DRIVER = 'json';
    expect(getRepoDriver()).toBe('memory');
    expect(getRepoDriver()).toBe('memory');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('keeps the automatic Postgres/memory selection when DB_DRIVER is unset', () => {
    delete process.env.DB_DRIVER;
    process.env.NODE_ENV = 'production';
    expect(getRepoDriver()).toBe('postgres');

    process.env.NODE_ENV = 'development';
    delete process.env.DATABASE_URL;
    expect(getRepoDriver()).toBe('memory');

    process.env.DATABASE_URL = 'postgresql://example.invalid/db';
    expect(getRepoDriver()).toBe('postgres');
  });

  it('rejects the removed MySQL driver with the updated message', () => {
    process.env.DB_DRIVER = 'mysql';
    expect(() => getRepoDriver()).toThrow('DB_DRIVER=memory');
  });
});

function makePlayer(id: string, nickname = id, electricity = 0): Player {
  const now = new Date().toISOString();
  return {
    id, nickname, apiKey: crypto.randomUUID(), electricity, electricityPerSecond: 1,
    lastClaimedAt: now, createdAt: now, updatedAt: now,
  };
}

describe('shared in-memory backend', () => {
  beforeEach(() => {
    process.env.DB_DRIVER = 'memory';
    resetAllRepos();
    resetAllMemoryStores();
  });

  afterAll(() => {
    resetAllRepos();
    resetAllMemoryStores();
  });

  it('shares auth, player, wallet, ledger, and admin data across modules', async () => {
    const now = new Date().toISOString();
    await memoryAuthRepo.createUser({
      id: 'user-1', email: 'user-1@example.test', nickname: 'pilot',
      passwordHash: 'hash', status: 'active', role: 'user', createdAt: now, updatedAt: now,
    });
    await memoryAuthRepo.createProfile({
      id: 'profile-1', playerId: 'player-1', userId: 'user-1', nickname: 'pilot',
      highestStage: 1, createdAt: now, updatedAt: now,
    });
    await memoryPlayerRepo.createPlayer(makePlayer('player-1', 'pilot', 42));

    expect(await memoryAdminRepo.listUsers(10, 0)).toMatchObject({ total: 1 });
    expect(await memoryAdminRepo.getUserWallet('user-1')).toMatchObject({
      playerId: 'player-1', electricity: 42, scrap: 0, electricityPerSecond: 1,
    });

    const grant = await memoryAdminRepo.createGrant({
      targetUserId: 'user-1', operatorId: 'admin-1', grantType: 'currency', resourceCode: 'electricity',
      amount: 25, reasonCode: 'currency', reasonText: 'test grant', status: 'completed',
      idempotencyKey: 'grant-1', externalReference: '',
    });
    expect(grant.id).toBeTruthy();
    expect((await memoryWalletRepo.getBalance('player-1'))?.balance).toBe(67);
    expect(await memoryAdminRepo.getUserLedger('user-1')).toEqual([
      expect.objectContaining({ playerId: 'player-1', currency: 'electricity', amount: 25, balanceAfter: 67, source: 'operator_grant' }),
    ]);
    expect(await memoryAdminRepo.getUserWallet('user-1')).toMatchObject({ electricity: 67 });
  });

  it('shares item ledger rows with admin and battles with the wallet/ledger', async () => {
    const now = new Date().toISOString();
    await memoryAuthRepo.createUser({
      id: 'user-2', email: 'user-2@example.test', nickname: 'pilot2',
      passwordHash: 'hash', status: 'active', role: 'user', createdAt: now, updatedAt: now,
    });
    await memoryAuthRepo.createProfile({
      id: 'profile-2', playerId: 'player-2', userId: 'user-2', nickname: 'pilot2',
      highestStage: 1, createdAt: now, updatedAt: now,
    });
    await memoryAuthRepo.createWallet({
      id: 'wallet-2', playerId: 'player-2', userId: 'user-2', currency: 'electricity',
      electricity: 0, electricityPerSecond: 1, scrap: 2, balance: 0,
      lastClaimedAt: now, createdAt: now, updatedAt: now,
    });

    await memoryPartsRepo.grantPart('player-2', 'shotgun', 'weapon');
    expect(await memoryAdminRepo.getUserItems('user-2')).toEqual([
      expect.objectContaining({ playerId: 'player-2', userId: 'user-2', itemType: 'part', itemId: 'shotgun', quantity: 1, source: 'grant' }),
    ]);

    await memoryBattleRepo.updateWalletScrap('player-2', 10);
    expect((await memoryWalletRepo.getBalance('player-2'))?.scrap).toBe(10);
    await memoryBattleRepo.insertCurrencyLedger({
      id: crypto.randomUUID(), playerId: 'player-2', userId: 'user-2', currency: 'scrap',
      amount: 8, balanceAfter: 10, source: 'battle', reason: 'battle reward',
      referenceType: 'battle_session', referenceId: 'session-1', idempotencyKey: 'battle-session-1-scrap',
      createdAt: new Date(),
    });
    expect(await memoryWalletRepo.getLedger('player-2')).toEqual([
      expect.objectContaining({ amount: 8, balanceAfter: 10, source: 'battle' }),
    ]);

    await memoryBattleRepo.createSecurityEvent({
      id: 'security-1', eventType: 'battle_rejected', userId: 'user-2', playerId: 'player-2',
      sessionId: 'session-1', code: 'KILLS_OUT_OF_RANGE', severity: 'warn', source: 'battle',
      detail: '{"reported":999}', occurredAt: new Date(), createdAt: new Date(),
    });
    expect(await memoryAdminRepo.listSecurityEvents({ userId: 'user-2' })).toEqual([
      expect.objectContaining({ id: 'security-1', code: 'KILLS_OUT_OF_RANGE', safeDetails: {} }),
    ]);
  });

  it('shares sanctions between admin, auth, and battle restrictions', async () => {
    const now = new Date().toISOString();
    await memoryAuthRepo.createUser({
      id: 'user-3', email: 'user-3@example.test', nickname: 'pilot3',
      passwordHash: 'hash', status: 'active', role: 'user', createdAt: now, updatedAt: now,
    });
    await memoryAdminRepo.createSanction({
      id: 'sanction-1', userId: 'user-3', operatorId: 'admin-1', type: 'battle_restriction',
      reasonText: 'test restriction', startsAt: now, createdAt: now,
    });
    expect(await memoryAuthRepo.findActiveSanctions('user-3')).toHaveLength(1);
    expect(await memoryBattleRepo.getActiveSanctions('user-3')).toHaveLength(1);

    await memoryAdminRepo.suspendUser('user-3', 'admin-1', 'test suspension');
    expect((await memoryAuthRepo.findUserById('user-3'))?.status).toBe('suspended');
    expect((await memoryAuthRepo.findActiveSanctions('user-3')).map((sanction) => sanction.type)).toContain('suspension');

    await memoryAdminRepo.unsuspendUser('user-3', 'admin-1', 'release');
    expect((await memoryAuthRepo.findUserById('user-3'))?.status).toBe('active');
    expect((await memoryAuthRepo.findActiveSanctions('user-3')).some((sanction) => sanction.type === 'suspension')).toBe(false);
  });

  it('protects immutable player fields on update and removes players on delete', async () => {
    const player = makePlayer('player-4', 'immutable');
    await memoryPlayerRepo.createPlayer(player);
    const updated = await memoryPlayerRepo.updatePlayer(player.id, {
      id: 'hacked-id', apiKey: 'hacked-key', createdAt: '2020-01-01', electricity: 999,
    } as Partial<Player>);
    expect(updated).toMatchObject({
      id: player.id, apiKey: player.apiKey, createdAt: player.createdAt, electricity: 999,
    });
    expect(await memoryPlayerRepo.deletePlayer(player.id)).toBe(true);
    expect(await memoryPlayerRepo.deletePlayer(player.id)).toBe(false);
    expect(await memoryPlayerRepo.getPlayer(player.id)).toBeUndefined();
  });
});
