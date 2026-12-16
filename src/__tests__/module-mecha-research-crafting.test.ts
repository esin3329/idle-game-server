process.env.DB_DRIVER = 'json';

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import jwt from 'jsonwebtoken';
import fs from 'node:fs';
import path from 'node:path';

// Fake Postgres handle so the real Postgres repositories can be exercised for ledger/transaction behavior.
const fakePg = vi.hoisted(() => {
  const state = {
    profileRows: [] as Array<{ userId: string }>,
    inserts: [] as Array<{ table: unknown; values: Record<string, unknown> }>,
    transactions: 0,
  };
  const db = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => state.profileRows }) }) }),
    insert: (table: unknown) => ({
      values: async (values: Record<string, unknown>) => { state.inserts.push({ table, values }); },
    }),
  };
  return { state, db };
});

vi.mock('../core/db/postgres.js', () => ({
  getDb: () => fakePg.db,
  withTransaction: async <T>(fn: () => Promise<T>) => {
    fakePg.state.transactions += 1;
    return fn();
  },
}));

import { partsRoutes, mechaRoutes, createMechaService, memoryPartsRepo, memoryMechaConfigRepo,
  setMemoryPlayerProfile, getMemoryMechaItemLedger, resolveLedgerUserId, pickActiveConfig, assertConfigSlots } from '../modules/mecha/index.js';
import { createResearchService, memoryResearchRepo, setMemoryResearchWallet, getMemoryResearchWallet } from '../modules/research/index.js';
import { createCraftingService, memoryCraftingRepo, setMemoryCraftingScrap, getMemoryCraftingScrap, addMemoryCraftingPart,
  getMemoryCraftingParts, setMemoryCraftingProfile, getMemoryCraftingItemLedger, setMemoryCraftCompletesAt } from '../modules/crafting/index.js';
import { postgresPartsRepo } from '../modules/mecha/postgres.repository.js';
import { postgresCraftingRepo } from '../modules/crafting/postgres.repository.js';
import { resetAllMemoryStores } from '../core/testing/memory-registry.js';
import { RESEARCH_TREE } from '../data/research.js';
import { itemLedger } from '../db/postgres-schema.js';
import { jsonMechaConfigRepo, resetPartsStores } from '../store-parts.js';
import { resetCraftingStores } from '../store-crafting.js';
import { resetResearchStores } from '../store-research.js';
import { resetItemLedger } from '../store-item-ledger.js';
import { resetAllRepos } from '../provider.js';
import { jsonAuthRepo, resetAuthStores } from '../store-auth.js';

const DATA_FILES = [
  'data-users.json', 'data-sessions.json', 'data-sanctions.json', 'data-profiles.json', 'data-wallets.json',
  'data-parts.json', 'data-equip.json', 'data-configs.json', 'data-research.json', 'data-item-ledger.json',
  'data-blueprints.json', 'data-crafts.json',
];

function createApp() {
  const app = new Hono();
  app.onError((err, c) => {
    if (err && typeof err === 'object' && 'status' in err) {
      return c.json({ error: err.message, code: (err as any).code }, (err as any).status);
    }
    return c.json({ error: err.message }, 500);
  });
  app.route('/', partsRoutes);
  app.route('/', mechaRoutes);
  return app;
}

const TEST_TOKEN = jwt.sign({ sub: 'module-user', type: 'access' }, 'dev-secret-change-in-production', { expiresIn: '1h' });
const auth = () => ({ Authorization: `Bearer ${TEST_TOKEN}` });
const jsonHeaders = () => ({ ...auth(), 'Content-Type': 'application/json' });
const idemHeaders = () => ({ ...jsonHeaders(), 'Idempotency-Key': crypto.randomUUID() });

const VALID_CONFIG = { name: 'alpha', frame: 'medium_frame', weapon: 'machine_gun', core: 'assault_core', module: 'power_module' };

beforeEach(async () => {
  for (const file of DATA_FILES) {
    try { fs.unlinkSync(path.join(process.cwd(), file)); } catch { /* not present */ }
  }
  resetAllRepos();
  resetAuthStores();
  resetPartsStores();
  resetCraftingStores();
  resetResearchStores();
  resetItemLedger();
  resetAllMemoryStores();
  fakePg.state.profileRows = [];
  fakePg.state.inserts = [];
  fakePg.state.transactions = 0;
  const now = new Date().toISOString();
  await jsonAuthRepo.createUser({ id: 'module-user', email: 'module-user@example.test', nickname: 'module-user', passwordHash: '', status: 'active', role: 'user', createdAt: now, updatedAt: now });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── Bug #1: slot type validation ─────────────────

describe('POST /mecha/configs slot validation', () => {
  it('accepts a valid config', async () => {
    const res = await createApp().request('/mecha/configs', { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(VALID_CONFIG) });
    expect(res.status).toBe(201);
  });

  it.each(['machine_gun', 'assault_core', 'power_module', 'unknown_part'])('rejects %s in the frame slot', async (frame) => {
    const res = await createApp().request('/mecha/configs', {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ ...VALID_CONFIG, frame }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('PART_NOT_FOUND');
  });
});

describe('PUT /mecha/configs/:id slot validation', () => {
  async function createConfig(app: Hono) {
    const res = await app.request('/mecha/configs', { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(VALID_CONFIG) });
    return (await res.json()).id as string;
  }

  it.each([
    ['frame', 'shotgun'],
    ['weapon', 'light_frame'],
    ['core', 'shield_module'],
    ['module', 'speed_core'],
    ['weapon', 'nope'],
  ])('rejects %s=%s with 400 PART_NOT_FOUND', async (slot, code) => {
    const app = createApp();
    const id = await createConfig(app);
    const res = await app.request(`/mecha/configs/${id}`, { method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ [slot]: code }) });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('PART_NOT_FOUND');
  });

  it('accepts valid slot updates and name-only updates', async () => {
    const app = createApp();
    const id = await createConfig(app);
    const res = await app.request(`/mecha/configs/${id}`, {
      method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ frame: 'heavy_frame', weapon: 'shotgun', core: 'speed_core', module: 'shield_module' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ frame: 'heavy_frame', weapon: 'shotgun', core: 'speed_core', module: 'shield_module' });
    const rename = await app.request(`/mecha/configs/${id}`, { method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ name: 'beta' }) });
    expect(rename.status).toBe(200);
    expect((await rename.json()).name).toBe('beta');
  });

  it('returns 404 for an unknown config id', async () => {
    const res = await createApp().request('/mecha/configs/missing', { method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ name: 'x' }) });
    expect(res.status).toBe(404);
  });
});

// ─── Bug #3: single query for GET /mecha/configs ──

describe('GET /mecha/configs', () => {
  it('computes active from a single getConfigs() query', async () => {
    const app = createApp();
    const created = await app.request('/mecha/configs', { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(VALID_CONFIG) });
    const { id } = await created.json();
    await app.request(`/mecha/configs/${id}/activate`, { method: 'POST', headers: auth() });

    const getConfigs = vi.spyOn(jsonMechaConfigRepo, 'getConfigs');
    const getActive = vi.spyOn(jsonMechaConfigRepo, 'getActiveConfig');
    const res = await app.request('/mecha/configs', { headers: auth() });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.active.id).toBe(id);
    expect(body.configs).toHaveLength(1);
    expect(getConfigs).toHaveBeenCalledTimes(1);
    expect(getActive).not.toHaveBeenCalled();
  });

  it('returns active=null when nothing is active', async () => {
    const res = await createApp().request('/mecha/configs', { headers: auth() });
    expect(await res.json()).toEqual({ configs: [], active: null });
    expect(pickActiveConfig([])).toBeNull();
  });
});

// ─── Bug #4: Zod validation on parts endpoints ────

describe('POST /parts/equip & /parts/upgrade validation', () => {
  it.each(['/parts/equip', '/parts/upgrade'])('%s rejects invalid payloads with 400 BAD_REQUEST', async (url) => {
    const app = createApp();
    for (const body of [JSON.stringify({}), JSON.stringify({ partCode: '' }), JSON.stringify({ partCode: 42 }), 'not-json']) {
      const res = await app.request(url, { method: 'POST', headers: idemHeaders(), body });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('BAD_REQUEST');
    }
  });

  it('keeps 404 PART_NOT_FOUND / 400 PART_NOT_OWNED for valid strings', async () => {
    const app = createApp();
    const unknown = await app.request('/parts/equip', { method: 'POST', headers: idemHeaders(), body: JSON.stringify({ partCode: 'no_such_part' }) });
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).code).toBe('PART_NOT_FOUND');

    const notOwned = await app.request('/parts/equip', { method: 'POST', headers: idemHeaders(), body: JSON.stringify({ partCode: 'plasma_sword' }) });
    expect(notOwned.status).toBe(400);
    expect((await notOwned.json()).code).toBe('PART_NOT_OWNED');

    const upgrade = await app.request('/parts/upgrade', { method: 'POST', headers: idemHeaders(), body: JSON.stringify({ partCode: 'plasma_sword' }) });
    expect(upgrade.status).toBe(400);
    expect((await upgrade.json()).code).toBe('PART_NOT_OWNED');
  });
});

// ─── Bug #2: item_ledger.user_id lookup ───────────

describe('itemLedger.userId resolution', () => {
  it('resolveLedgerUserId prefers the profile user and falls back to playerId', async () => {
    expect(await resolveLedgerUserId('p1', async () => 'u1')).toBe('u1');
    expect(await resolveLedgerUserId('p1', async () => null)).toBe('p1');
  });

  it('postgres grantPart writes player_profiles.user_id inside a transaction', async () => {
    fakePg.state.profileRows = [{ userId: 'auth-user-1' }];
    await postgresPartsRepo.grantPart('player-1', 'shotgun', 'weapon');
    const ledger = fakePg.state.inserts.find((entry) => entry.table === itemLedger);
    expect(ledger?.values).toMatchObject({ playerId: 'player-1', userId: 'auth-user-1', itemType: 'part', itemId: 'shotgun' });
    expect(fakePg.state.transactions).toBe(1);
  });

  it('postgres grantPart falls back to playerId when no profile exists', async () => {
    await postgresPartsRepo.grantPart('legacy-player', 'shotgun', 'weapon');
    const ledger = fakePg.state.inserts.find((entry) => entry.table === itemLedger);
    expect(ledger?.values.userId).toBe('legacy-player');
  });

  it('postgres grantBlueprint writes player_profiles.user_id inside a transaction', async () => {
    fakePg.state.profileRows = [{ userId: 'auth-user-2' }];
    await postgresCraftingRepo.grantBlueprint('player-2', 'bp_light_frame');
    const ledger = fakePg.state.inserts.find((entry) => entry.table === itemLedger);
    expect(ledger?.values).toMatchObject({ playerId: 'player-2', userId: 'auth-user-2', itemType: 'blueprint' });
    expect(fakePg.state.transactions).toBe(1);

    fakePg.state.profileRows = [];
    fakePg.state.inserts = [];
    await postgresCraftingRepo.grantBlueprint('legacy-2', 'bp_light_frame');
    expect(fakePg.state.inserts.find((entry) => entry.table === itemLedger)?.values.userId).toBe('legacy-2');
  });

  it('memory repositories apply the same lookup', async () => {
    setMemoryPlayerProfile('p-mem', 'u-mem');
    await memoryPartsRepo.grantPart('p-mem', 'shotgun', 'weapon');
    await memoryPartsRepo.grantPart('p-legacy', 'shotgun', 'weapon');
    expect(getMemoryMechaItemLedger('p-mem')[0].userId).toBe('u-mem');
    expect(getMemoryMechaItemLedger('p-legacy')[0].userId).toBe('p-legacy');

    setMemoryCraftingProfile('p-mem', 'u-mem');
    await memoryCraftingRepo.grantBlueprint('p-mem', 'bp_light_frame');
    expect(getMemoryCraftingItemLedger('p-mem')[0]).toMatchObject({ userId: 'u-mem', itemType: 'blueprint' });
  });
});

// ─── Services over pure memory repositories ───────

describe('mecha service (memory repositories)', () => {
  const service = createMechaService({ partsRepo: () => memoryPartsRepo, configRepo: () => memoryMechaConfigRepo });

  it('equips and upgrades owned parts', async () => {
    await expect(service.equip('p', 'shotgun')).rejects.toMatchObject({ code: 'PART_NOT_OWNED' });
    await expect(service.equip('p', 'nope')).rejects.toMatchObject({ code: 'PART_NOT_FOUND', status: 404 });
    await memoryPartsRepo.grantPart('p', 'shotgun', 'weapon');
    const { equipped } = await service.equip('p', 'shotgun');
    expect(equipped).toMatchObject({ weapon: 'shotgun', frame: 'medium_frame' });
    expect((await service.upgrade('p', 'shotgun')).level).toBe(2);
    expect(await service.getPartDetails('p', 'frame')).toEqual([]);
    expect((await service.getPartDetails('p'))[0].stats).toBeTruthy();
  });

  it('manages configs with validation and single active config', async () => {
    expect(() => assertConfigSlots({ frame: 'shotgun' })).toThrow();
    await expect(service.createConfig('p', { ...VALID_CONFIG, frame: 'power_module' })).rejects.toMatchObject({ code: 'PART_NOT_FOUND' });
    const a = await service.createConfig('p', VALID_CONFIG);
    const b = await service.createConfig('p', { ...VALID_CONFIG, name: 'b' });
    await service.activateConfig('p', a.id);
    await service.activateConfig('p', b.id);
    const { configs, active } = await service.listConfigs('p');
    expect(configs.filter((config) => config.isActive === 1)).toHaveLength(1);
    expect(active?.id).toBe(b.id);
    await expect(service.activateConfig('other', a.id)).rejects.toMatchObject({ status: 404 });
    await service.deleteConfig('p', a.id);
    await expect(service.deleteConfig('p', a.id)).rejects.toMatchObject({ status: 404 });
  });
});

describe('research service (memory repository)', () => {
  const service = createResearchService({ researchRepo: () => memoryResearchRepo });
  const root = RESEARCH_TREE.find((node) => node.prerequisites.length === 0)!;
  const child = RESEARCH_TREE.find((node) => node.prerequisites.length > 0)!;

  it('levels up, deducts cost and rejects replayed ledger keys', async () => {
    setMemoryResearchWallet('p', { electricity: 1_000_000, scrap: 1_000_000 });
    const result = await service.levelUp('p', root.code, 'key-1');
    expect(result.research.level).toBe(1);
    expect(typeof result.nextEffect).toBe('string');
    const wallet = getMemoryResearchWallet('p')!;
    expect(wallet.electricity).toBe(1_000_000 - (root.costPerLevel(1).electricity || 0));
    await expect(service.levelUp('p', root.code, 'key-1')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const tree = (await service.getMyTree('p')).tree.find((node) => node.code === root.code)!;
    expect(tree.currentLevel).toBe(1);
  });

  it('enforces prerequisites, balance and unknown codes', async () => {
    setMemoryResearchWallet('p', { electricity: 1_000_000, scrap: 1_000_000 });
    await expect(service.levelUp('p', child.code, 'k')).rejects.toMatchObject({ code: 'PREREQUISITE_NOT_MET' });
    await expect(service.levelUp('p', 'nope', 'k')).rejects.toMatchObject({ code: 'RESEARCH_NOT_FOUND' });
    setMemoryResearchWallet('poor', { electricity: 0, scrap: 0 });
    await expect(service.levelUp('poor', root.code, 'k')).rejects.toMatchObject({ code: 'INSUFFICIENT_BALANCE' });
    expect(await memoryResearchRepo.getAll('poor')).toEqual([]);
  });

  it('exposes the catalog', () => {
    expect(service.getCatalog().nodes).toHaveLength(RESEARCH_TREE.length);
  });
});

describe('crafting service (memory repository)', () => {
  const service = createCraftingService({ craftingRepo: () => memoryCraftingRepo });

  it('crafts with materials and completes after the timer', async () => {
    setMemoryCraftingScrap('p', 100);
    await memoryCraftingRepo.grantBlueprint('p', 'bp_light_frame');
    await expect(service.start('p', 'bp_unknown', 'k0')).rejects.toMatchObject({ code: 'BLUEPRINT_NOT_FOUND' });
    const craft = await service.start('p', 'bp_light_frame', 'k1');
    expect(craft.resultCode).toBe('light_frame');
    expect(getMemoryCraftingScrap('p')).toBeLessThan(100);
    expect((await service.start('p', 'bp_light_frame', 'k1')).id).toBe(craft.id);

    await expect(service.complete('p', craft.id)).rejects.toMatchObject({ code: 'CRAFT_NOT_READY' });
    await expect(service.complete('other', craft.id)).rejects.toMatchObject({ code: 'CRAFT_NOT_FOUND' });
    setMemoryCraftCompletesAt(craft.id, new Date(Date.now() - 1000));
    expect((await service.getQueue('p')).completable).toBe(1);
    const done = await service.complete('p', craft.id);
    expect(done.partCode).toBe('light_frame');
    await expect(service.complete('p', craft.id)).rejects.toMatchObject({ code: 'ALREADY_COMPLETED' });
    expect(getMemoryCraftingParts('p').map((part) => part.partCode)).toContain('light_frame');
  });

  it('validates materials and blueprint ownership without partial writes', async () => {
    setMemoryCraftingScrap('p', 1_000);
    await expect(service.start('p', 'bp_light_frame', 'k')).rejects.toMatchObject({ code: 'BLUEPRINT_NOT_OWNED' });
    const rare = 'bp_heavy_frame';
    await memoryCraftingRepo.grantBlueprint('p', rare);
    addMemoryCraftingPart('p', 'light_frame', 'frame', 1); // equipped → cannot be consumed
    await expect(service.start('p', rare, 'k2')).rejects.toMatchObject({ code: 'INSUFFICIENT_MATERIALS' });
    expect(getMemoryCraftingScrap('p')).toBe(1_000);
    expect(getMemoryCraftingParts('p')).toHaveLength(1);
  });
});

describe('resetAllMemoryStores()', () => {
  it('clears every module memory repository', async () => {
    await memoryPartsRepo.grantPart('p', 'shotgun', 'weapon');
    await memoryMechaConfigRepo.createConfig('p', 'a', 'medium_frame', 'machine_gun', 'assault_core', 'power_module');
    setMemoryResearchWallet('p', { electricity: 1, scrap: 1 });
    await memoryCraftingRepo.grantBlueprint('p', 'bp_light_frame');

    resetAllMemoryStores();

    expect(await memoryPartsRepo.getInventory('p')).toEqual([]);
    expect(await memoryMechaConfigRepo.getConfigs('p')).toEqual([]);
    expect(getMemoryResearchWallet('p')).toBeNull();
    expect(await memoryCraftingRepo.getBlueprints('p')).toEqual([]);
    expect(getMemoryMechaItemLedger()).toEqual([]);
  });
});
