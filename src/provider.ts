/**
 * Repository provider: selects PostgreSQL (Supabase) or the shared in-memory backend.
 *
 * DB_DRIVER=postgres -> PostgreSQL
 * DB_DRIVER=memory   -> shared in-memory backend (non-persistent, for local development/tests)
 * DB_DRIVER=json     -> deprecated alias for memory (logs one warning)
 * unset              -> PostgreSQL in production or when DATABASE_URL is set, otherwise memory
 */
import type {
  PlayerRepository,
  AuthRepository,
  WalletRepository,
  PartsRepository,
  MechaConfigRepository,
  ResearchRepository,
  CraftingRepository,
  BattleRepository,
  AdminRepository,
} from './core/ports/index.js';
import { logger } from './shared/logger.js';

export type RepoDriver = 'memory' | 'postgres';

let jsonAliasWarned = false;

export function getRepoDriver(): RepoDriver {
  const driver = process.env.DB_DRIVER;
  if (driver === 'mysql') {
    throw new Error('MySQL driver has been removed. Use DB_DRIVER=postgres or DB_DRIVER=memory.');
  }
  if (driver === 'postgres') return 'postgres';
  if (driver === 'json') {
    if (!jsonAliasWarned) {
      jsonAliasWarned = true;
      logger.warn('DB_DRIVER=json is deprecated; using the in-memory backend. Set DB_DRIVER=memory instead.');
    }
    return 'memory';
  }
  if (driver === 'memory') return 'memory';
  if (process.env.NODE_ENV === 'production') return 'postgres';
  return process.env.DATABASE_URL ? 'postgres' : 'memory';
}

// ─── PlayerRepository ───────────────────────────────────────────────────────────

let _repo: PlayerRepository | null = null;

export async function getRepo(): Promise<PlayerRepository> {
  if (getRepoDriver() === 'postgres') {
    const { postgresPlayerRepo } = await import('./modules/player/postgres.repository.js');
    return postgresPlayerRepo;
  }
  _repo ??= (await import('./modules/player/memory.repository.js')).memoryPlayerRepo;
  return _repo;
}

export function resetRepo(): void {
  _repo = null;
}

// ─── AuthRepository ─────────────────────────────────────────────────────────────

let _authRepo: AuthRepository | null = null;

export async function getAuthRepo(): Promise<AuthRepository> {
  if (getRepoDriver() === 'postgres') {
    const { postgresAuthRepo } = await import('./modules/auth/postgres.repository.js');
    return postgresAuthRepo;
  }
  if (!_authRepo) {
    _authRepo = (await import('./modules/auth/memory.repository.js')).memoryAuthRepo;
  }
  return _authRepo;
}

export function getAuthRepoMode(): RepoDriver {
  return getRepoDriver();
}

export function resetAuthRepo(): void {
  _authRepo = null;
}

// ─── WalletRepository ───────────────────────────────────────────────────────────

let _walletRepo: WalletRepository | null = null;

export async function getWalletRepo(): Promise<WalletRepository> {
  if (getRepoDriver() === 'postgres') {
    const { postgresWalletRepo } = await import('./modules/economy/postgres.repository.js');
    return postgresWalletRepo;
  }
  if (!_walletRepo) {
    _walletRepo = (await import('./modules/economy/memory.repository.js')).memoryWalletRepo;
  }
  return _walletRepo;
}

export function getWalletRepoMode(): RepoDriver {
  return getRepoDriver();
}

export function resetWalletRepo(): void {
  _walletRepo = null;
}

// ─── PartsRepository ────────────────────────────────────────────────────────────

let _partsRepo: PartsRepository | null = null;

export async function getPartsRepo(): Promise<PartsRepository> {
  if (getRepoDriver() === 'postgres') {
    const { postgresPartsRepo } = await import('./modules/mecha/postgres.repository.js');
    return postgresPartsRepo;
  }
  if (!_partsRepo) {
    _partsRepo = (await import('./modules/mecha/memory.repository.js')).memoryPartsRepo;
  }
  return _partsRepo;
}

export function resetPartsRepo(): void {
  _partsRepo = null;
}

// ─── MechaConfigRepository ──────────────────────────────────────────────────────

let _configsRepo: MechaConfigRepository | null = null;

export async function getMechaConfigRepo(): Promise<MechaConfigRepository> {
  if (getRepoDriver() === 'postgres') {
    const { postgresMechaConfigRepo } = await import('./modules/mecha/postgres.repository.js');
    return postgresMechaConfigRepo;
  }
  if (!_configsRepo) {
    _configsRepo = (await import('./modules/mecha/memory.repository.js')).memoryMechaConfigRepo;
  }
  return _configsRepo;
}

export function resetMechaConfigRepo(): void {
  _configsRepo = null;
}

// ─── ResearchRepository ─────────────────────────────────────────────────────────

let _researchRepo: ResearchRepository | null = null;

export async function getResearchRepo(): Promise<ResearchRepository> {
  if (getRepoDriver() === 'postgres') {
    const { postgresResearchRepo } = await import('./modules/research/postgres.repository.js');
    return postgresResearchRepo;
  }
  if (!_researchRepo) {
    _researchRepo = (await import('./modules/research/memory.repository.js')).memoryResearchRepo;
  }
  return _researchRepo;
}

export function resetResearchRepo(): void {
  _researchRepo = null;
}

// ─── CraftingRepository ─────────────────────────────────────────────────────────

let _craftingRepo: CraftingRepository | null = null;

export async function getCraftingRepo(): Promise<CraftingRepository> {
  if (getRepoDriver() === 'postgres') {
    const { postgresCraftingRepo } = await import('./modules/crafting/postgres.repository.js');
    return postgresCraftingRepo;
  }
  if (!_craftingRepo) {
    _craftingRepo = (await import('./modules/crafting/memory.repository.js')).memoryCraftingRepo;
  }
  return _craftingRepo;
}

export function resetCraftingRepo(): void {
  _craftingRepo = null;
}

// ─── BattleRepository ───────────────────────────────────────────────────────────

let _battleRepo: BattleRepository | null = null;

export async function getBattleRepo(): Promise<BattleRepository> {
  if (getRepoDriver() === 'postgres') {
    const { postgresBattleRepo } = await import('./modules/battle/postgres.repository.js');
    return postgresBattleRepo;
  }
  if (!_battleRepo) {
    _battleRepo = (await import('./modules/battle/memory.repository.js')).memoryBattleRepo;
  }
  return _battleRepo;
}

export function resetBattleRepo(): void {
  _battleRepo = null;
}

// ─── AdminRepository ────────────────────────────────────────────────────────────

let _adminRepo: AdminRepository | null = null;

export async function getAdminRepo(): Promise<AdminRepository> {
  if (getRepoDriver() === 'postgres') {
    const { postgresAdminRepo } = await import('./modules/admin/postgres.repository.js');
    return postgresAdminRepo;
  }
  if (!_adminRepo) {
    _adminRepo = (await import('./modules/admin/memory.repository.js')).memoryAdminRepo;
  }
  return _adminRepo;
}

export function resetAdminRepo(): void {
  _adminRepo = null;
}

/** Clears cached repository references (tests use this together with `resetAllMemoryStores`). */
export function resetAllRepos(): void {
  _repo = null;
  _authRepo = null;
  _walletRepo = null;
  _partsRepo = null;
  _configsRepo = null;
  _researchRepo = null;
  _craftingRepo = null;
  _battleRepo = null;
  _adminRepo = null;
}
