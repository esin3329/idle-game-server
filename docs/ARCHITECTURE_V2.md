# Backend Architecture V2 — Balanced Vertical Slice Modular Monolith

This document defines the target backend architecture for `idle-game-server`, the request and transaction pipeline redesign, strictly disjoint PR ownership boundaries (PR #1–#7), and the compatibility guarantees for clients and PostgreSQL.

---

## 1. Target Vertical Slice Modular Monolith Layout

The backend transitioned from flat root files (`src/*.routes.ts`, `src/store-*.ts`, `src/db/postgres-*.repository.ts`) into cohesive vertical slices under `src/modules/` backed by lightweight shared primitives under `src/core/`. The migration is complete through PR #7: legacy JSON file stores and temporary compatibility shims have been removed.

```text
src/
├── core/                         # Shared infrastructure, HTTP primitives, ports, and test hooks
│   ├── db/
│   │   └── postgres.ts           # ALS transaction depth tracking (withTransaction, runInSavepoint)
│   ├── http/
│   │   ├── types.ts              # AppVariables / AppEnv for typed Hono context
│   │   └── validate.ts           # Request validators + parseBoundedInt / parseOptionalDate
│   ├── memory/                   # Shared in-memory backend for local development and tests
│   │   ├── database.ts           # Shared tables (users, wallets, parts, battles, admin...) and reset
│   │   ├── wallet.ts             # Shared wallet/currency-ledger operations and idempotency
│   │   └── locks.ts              # Per-key async lock for in-memory mutations
│   ├── ports/                    # Domain repository interfaces
│   │   ├── player.port.ts        # PlayerRepository, PlayerProfile
│   │   ├── economy.port.ts       # WalletRepository, WalletBalance, BalanceResult, LedgerEntry, AdjustBalanceParams
│   │   ├── battle.port.ts        # BattleRepository
│   │   ├── mecha.port.ts         # PartsRepository, MechaConfigRepository
│   │   ├── research.port.ts      # ResearchRepository
│   │   ├── crafting.port.ts      # CraftingRepository
│   │   ├── auth.port.ts          # AuthRepository
│   │   ├── admin.port.ts         # AdminRepository, UserSummary, WalletSummary, filters, OperatorSummary
│   │   └── index.ts              # Barrel export for all 8 domain ports
│   └── testing/
│       └── memory-registry.ts    # registerMemoryReset / resetAllMemoryStores for in-memory stores
├── modules/                      # Vertical domain slices (mounted into src/app.ts)
│   ├── player/index.ts           # Exports playerRoutes; postgres/memory repositories
│   ├── auth/index.ts             # Exports authRoutes; postgres/memory repositories
│   ├── stages/index.ts           # Exports stagesRoutes
│   ├── battle/index.ts           # Exports battleRoutes, upgradesRoutes; postgres/memory repositories
│   ├── mecha/index.ts            # Exports partsRoutes, mechaRoutes; postgres/memory repositories
│   ├── research/index.ts         # Exports researchRoutes; postgres/memory repositories
│   ├── crafting/index.ts         # Exports craftingRoutes; postgres/memory repositories
│   └── admin/index.ts            # Exports adminRoutes; postgres/memory repositories
├── data/                         # Static game catalogs (parts, research, crafting, upgrades, stages)
├── db/                           # Drizzle schema, connections, migrations, seed scripts, integration checks
├── shared/                       # Middleware & helpers (PostgreSQL request/idempotency/rate-limit primitives)
├── app.ts                        # Hono app assembly (middleware + /api/* module mounts + health/metrics)
└── worker.ts                     # Cloudflare Workers entrypoint (stage cache, queue, cron, fast paths)
```

### Dependency Rules

1. **`src/core/*` never imports `src/modules/*`**: Core contains only runtime-agnostic abstractions, DB helpers, HTTP context types, validation utilities, and domain port interfaces.
2. **Modules are isolated slices**: A slice in `src/modules/<domain>/` may import from `src/core/*`, `src/data/*`, `src/types.ts`, `src/dto.ts`, legacy `src/shared/*` during migration, and its own slice files. It must NOT reach into another module's internal repository or store implementation.
3. **Cross-module interaction uses ports or explicit module exports**: When one slice needs data or state transitions owned by another domain (for example, `crafting` or `research` adjusting wallet balances), it communicates through the domain port interface (`src/core/ports/*`) or an explicit public export from that module's `index.ts`.
4. **Compatibility shims are removed (PR #7)**: The temporary `src/repository.ts`, root `src/*.routes.ts`, `src/db/postgres-*.repository.ts`, legacy `src/store-*.ts`, and `src/shared/json-file.ts` shims have been deleted after all callers were updated. `src/provider.ts` imports module repositories directly and selects PostgreSQL (`DB_DRIVER=postgres`, production defaults) or the shared in-memory backend (`DB_DRIVER=memory`; `json` remains a deprecated single-warning alias). In-memory module repositories share the tables defined in `src/core/memory/database.ts`, matching the PostgreSQL table layout and cross-module visibility (for example, admin sees auth users and the same wallet, ledger, item, sanction, battle, and security-event rows).

---

## 2. Request & Transaction Pipeline Design

### PR #1 Baseline (Current Behavior Preserved)

In PR #1, `src/app.ts` intentionally preserves `app.use('*', postgresRequestTransaction)` and all existing `src/shared/*` behavior so every route and integration check remains unchanged while foundational primitives are introduced:

- `src/core/db/postgres.ts` introduces `AsyncLocalStorage<number>` (`txDepthStore`) alongside re-exports from `src/db/postgres-connection.ts`:
  - `isInPostgresTransaction()` returns `true` when `txDepthStore` depth `> 0`.
  - `withTransaction(fn)` runs `fn()` directly if `isInPostgresTransaction()` is already `true` (avoiding redundant nested `SAVEPOINT` statements); otherwise it enters `withPostgresTransaction(() => txDepthStore.run(1, fn))`.
  - `runInSavepoint(fn)` explicitly opens a nested `withPostgresTransaction` (PostgreSQL `SAVEPOINT`) and increments the depth counter in `txDepthStore` when partial rollback isolation is genuinely needed.

### PR #2 Target Pipeline

PR #2 builds on `src/core/db/postgres.ts` and `src/core/http/types.ts` to remove global transaction overhead and unnecessary DB round trips:

1. **Remove global write transaction (`postgresRequestTransaction`)**:
   - Currently, every non-`GET/HEAD/OPTIONS` request opens a PostgreSQL transaction and acquires a `pg_advisory_xact_lock` for the entire middleware + validation + auth + rate-limit lifecycle.
   - PR #2 removes this global wrapper so validation failures, rate-limit rejections, and read/auth checks never hold open transactions or locks.
2. **Autocommit rate-limit on active connection when outside TX**:
   - Currently, `rateLimit` (`src/shared/rate-limit.ts`) always calls `withIndependentPostgresConnection(...)`, opening a separate `Client` connection in Cloudflare Workers or checking out a second connection from `independentPool` in Node.
   - In PR #2, when `!isInPostgresTransaction()`, `rateLimit` executes its `INSERT ... ON CONFLICT DO UPDATE` directly on `getDb()` (which is already autocommit outside a TX). It only falls back to `withIndependentPostgresConnection` if invoked inside an active transaction so rate-limit counters still persist on rollback.
3. **Single-TX idempotency with rollback on `>= 400 && !commitOnError`**:
   - `postgresIdempotency` (`src/shared/postgres-idempotency.ts`) becomes the single outer transaction boundary for idempotent mutations via `withTransaction`.
   - Inside that single TX it acquires the scoped `pg_advisory_xact_lock`, reads/verifies `game.request_idempotency`, runs the route handler (whose repository calls to `withTransaction` join the active TX with zero nested `SAVEPOINT`s), persists the idempotency record on `2xx`, and rolls back if `c.res.status >= 400 && !c.get('commitOnError')`.
   - Handlers that must persist state on a 400 response (such as `POST /api/battles/:sessionId/upgrades/select` returning `400 CHOICES_GENERATED` after generating upgrade choices) continue to set `c.set('commitOnError', true)` so the transaction commits cleanly.
   - Any handler needing partial rollback inside a larger transaction uses `runInSavepoint`.
4. **Single-query auth context (`jwtAuth` / `operatorAuth`)**:
   - Instead of performing separate queries for `users`, `account_sanctions`, and `player_profiles` (`findUserById`, `findActiveSanctions`, `findProfileByUserId`), PR #2 loads user status/role, active suspension check, and `player_profiles.player_id` in one query and caches `playerId` on Hono's request context (`AppVariables.playerId`).
   - `playerIdForUser` / `requirePlayerOwnership` read `c.get('playerId')` first, falling back to `getAuthRepo()` only if not yet populated.
5. **Static catalog zero-DB fast path (`src/worker.ts`)**:
   - In addition to the existing anonymous `GET /api/stages` Cloudflare Cache API fast path (`src/shared/stage-cache.ts`), `src/worker.ts` routes purely static catalog endpoints directly through `app.fetch(request)` without calling `withPostgresConnection` (avoiding Hyperdrive / TCP DB connection setup):
     - `GET /api/parts`, `GET /api/parts/:code`
     - `GET /api/research`
     - `GET /api/crafting/blueprints`
     - `GET /api/upgrades`, `GET /api/upgrades/:id`, `GET /api/upgrades/group/:groupId`
     - `GET /api/stages/:id/bosses`

### PR #7 Final State (Completed)

- **Local/test backend**: all module `memory.repository.ts` implementations read and write the shared tables in `src/core/memory/database.ts` (users, profiles, sessions, sanctions, players, wallets, currency ledger, parts/equips/configs, research, blueprints, crafting queue, item ledger, battle sessions/results/progress/stats, grants, audit logs, and security events). `resetAllMemoryStores()` clears the shared database and registered transient state.
- **No JSON persistence**: game data is never written to `data*.json` files; `DATA_FILE*` environment variables and the legacy JSON stores/route/database shims are gone. The in-memory backend is non-persistent and resets when the process restarts.
- **Driver selection**: `getRepoDriver()` in `src/provider.ts` returns `postgres` or `memory`; `DB_DRIVER=json` maps to `memory` and logs one deprecation warning. Unset `DB_DRIVER` keeps the original automatic choice (PostgreSQL in production or when `DATABASE_URL` is set, otherwise memory). `mysql` still fails fast.
- **Tests**: unit/integration tests use memory repositories and `resetAllMemoryStores()`; JSON file-persistence-only tests were removed in favor of shared-backend and provider tests.

---

## 3. Module Boundaries & Disjoint File Ownership Matrix (PR #1–#7)

PR #1 pre-creates `src/core/*`, `src/modules/*/index.ts`, and the module mounts in `src/app.ts` so PR #2–#6 can execute in parallel off `master` after PR #1 merges without file conflicts.

| PR | Scope | Owned Files (Strictly Disjoint) | Notes |
|:--:|-------|----------------------------------|-------|
| **PR #1** | Foundation Architecture | `docs/ARCHITECTURE_V2.md`, `src/types.ts`, `src/core/db/postgres.ts`, `src/core/http/types.ts`, `src/core/http/validate.ts`, `src/core/testing/memory-registry.ts`, `src/core/ports/*.ts`, `src/repository.ts`, `src/modules/*/index.ts`, `src/app.ts` (module mounts), `src/__tests__/foundation-core.test.ts` | Merges first into `master`; unlocks parallel PR #2–#6 |
| **PR #2** | Request Pipeline & Worker Fast Path | `src/shared/postgres-request.ts`, `src/shared/postgres-idempotency.ts`, `src/shared/idempotency.ts`, `src/shared/rate-limit.ts`, `src/shared/jwt-auth.ts`, `src/shared/supabase-auth.ts`, `src/shared/player-identity.ts`, `src/worker.ts`, `src/app.ts` (removes global `postgresRequestTransaction` after PR #1), pipeline unit/integration tests | Only PR allowed to modify `src/shared/` pipeline middleware and `src/worker.ts` |
| **PR #3** | Auth, Player & Economy Slices | `src/modules/auth/*`, `src/modules/player/*`, `src/auth.routes.ts`, `src/routes.ts`, `src/db/postgres-auth.repository.ts`, `src/db/postgres.repository.ts`, `src/db/postgres-wallet.repository.ts`, `src/store.ts`, `src/store-auth.ts`, `src/store-wallet.ts` | Preserves `src/modules/auth/index.ts` (`authRoutes`) and `src/modules/player/index.ts` (`playerRoutes`) exports |
| **PR #4** | Stages & Battle Slices | `src/modules/stages/*`, `src/modules/battle/*`, `src/stages.routes.ts`, `src/battle.routes.ts`, `src/upgrades.routes.ts`, `src/db/postgres-battle.repository.ts`, `src/store-battle.ts`, `src/shared/battle-session.ts`, `src/shared/battle-policy.ts` | Preserves `stagesRoutes`, `battleRoutes`, and `upgradesRoutes` exports |
| **PR #5** | Mecha, Research & Crafting Slices | `src/modules/mecha/*`, `src/modules/research/*`, `src/modules/crafting/*`, `src/parts.routes.ts`, `src/mecha.routes.ts`, `src/research.routes.ts`, `src/crafting.routes.ts`, `src/db/postgres-parts.repository.ts`, `src/db/postgres-research.repository.ts`, `src/db/postgres-crafting.repository.ts`, `src/store-parts.ts`, `src/store-research.ts`, `src/store-crafting.ts`, `src/store-item-ledger.ts` | Preserves `partsRoutes`, `mechaRoutes`, `researchRoutes`, and `craftingRoutes` exports |
| **PR #6** | Admin & AI GameOps Slice | `src/modules/admin/*`, `src/ai/*`, `src/admin.routes.ts`, `src/db/postgres-admin.repository.ts`, `src/store-admin.ts` | Preserves `adminRoutes` export; adopts `parseBoundedInt` / `parseOptionalDate` from `src/core/http/validate.ts` |
| **PR #7** | Integration, Cutover & Cleanup | `src/provider.ts`, `src/core/memory/*`, `src/modules/*/memory.repository.ts`, deletion of `src/store-*.ts`, `src/shared/json-file.ts`, root route/db shims and `src/repository.ts`, docs (`README.md`, `docs/operations.md`, `docs/ARCHITECTURE_V2.md`, `docs/benchmark.md`), full end-to-end integration & regression tests | Completed after PR #2–#6 landed on `master`; shared in-memory backend replaces JSON files |

### Conflict-Avoidance Guarantees

- `src/app.ts` is edited in **PR #1** solely to switch route imports to `./modules/*/index.ts`, and in **PR #2** solely to remove the global `postgresRequestTransaction` middleware. PR #3–#6 do not touch `src/app.ts`.
- `src/core/ports/*.port.ts` are frozen after **PR #1** unless an additive, backward-compatible method is explicitly coordinated; PR #3–#6 implement against the domain ports without altering sibling ports.
- `src/provider.ts`, `src/shared/stage-cache.ts`, `src/db/postgres-connection.ts`, and `src/db/postgres-schema.ts` remain untouched throughout PR #1–#6 unless explicitly scheduled in PR #7 or additive migrations.

---

## 4. Backward-Compatible `/api/*` Contract & Additive-Only Migrations

### Public HTTP Contract

All existing endpoints, status codes, JSON shapes, headers, and error formats remain 100% compatible across all refactoring PRs:

- **Unity Client (`unity/IdleGameClient/Assets/Scripts/Network/GameApi.cs`)**:
  - Auth: `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/refresh`, `POST /api/auth/logout`
  - Player & Economy: `POST /api/players`, `GET /api/players`, `GET /api/players/:id`, `GET/POST /api/players/:id/claim`, `GET/POST /api/players/:id/upgrade`, `GET /api/players/:id/idle-rewards`, `GET /api/wallet`, `GET /api/rankings`
  - Stages & Upgrades: `GET /api/stages`, `GET /api/stages/:id`, `GET /api/stages/:id/bosses`, `GET /api/stages/:id/requirements`, `GET /api/upgrades`, `GET /api/upgrades/:id`, `GET /api/upgrades/group/:groupId`
  - Battle: `POST /api/battles/start`, `GET /api/battles/:sessionId`, `POST /api/battles/:sessionId/progress`, `POST /api/battles/:sessionId/upgrades/offer`, `POST /api/battles/:sessionId/upgrades/select`, `POST /api/battles/:sessionId/abandon`, `POST /api/battles/:sessionId/finish`
  - Parts & Mecha: `GET /api/parts`, `GET /api/parts/my`, `GET /api/parts/:code`, `POST /api/parts/equip`, `POST /api/parts/upgrade`, `GET/POST /api/mecha/configs`, `PUT/DELETE /api/mecha/configs/:id`, `POST /api/mecha/configs/:id/activate`, `GET /api/mecha/parts`, `GET /api/mecha/stats`
  - Research & Crafting: `GET /api/research`, `GET /api/research/my`, `POST /api/research/:code/levelup`, `POST /api/research/reset`, `GET /api/crafting/blueprints`, `GET /api/crafting/my-blueprints`, `GET /api/crafting/queue`, `POST /api/crafting/:blueprintCode/start`, `POST /api/crafting/:craftId/complete`
- **Admin SPA (`admin/src/api.ts`)**:
  - Auth: `POST /api/auth/login`, `POST /api/auth/refresh`, `POST /api/auth/logout`
  - Admin Operations: `/api/admin/health`, `/api/admin/operators`, `/api/admin/operators/:id/role`, `/api/admin/users`, `/api/admin/users/:id`, `/api/admin/users/:id/wallet-ledger`, `/api/admin/users/:id/item-ledger`, `/api/admin/users/:id/battles`, `/api/admin/users/:id/sanctions`, `/api/admin/users/:id/suspend`, `/api/admin/users/:id/unsuspend`, `/api/admin/users/:id/sanctions/:sanctionId/revoke`, `/api/admin/users/:id/grants`, `/api/admin/grants`, `/api/admin/users/:id/idle-rewards`, `/api/admin/security-events`, `/api/admin/security-events/:id/review`, `/api/admin/audit-logs`, and GameOps AI run endpoints under `/api/admin/ai/*`
- **Operational Endpoints**:
  - `GET /health`, `GET /health/live`, `GET /ready`, `GET /metrics`, `GET /api/health`
- **Headers & Error Envelope**:
  - Request headers: `Authorization`, `Idempotency-Key`, `X-Request-Id`
  - Response headers: `X-Request-Id`, `X-Stage-Cache` (`HIT` / `MISS` on anonymous `GET /api/stages`)
  - Error JSON envelope: `{ error: string, code: string, requestId?: string }`

### PostgreSQL Schema & Additive-Only Migration Policy

- All database tables reside in the `game` schema (`src/db/postgres-schema.ts`, `supabase/migrations/*.sql`).
- The baseline schema maintains **37 tables** in `game` (36 game/auth/admin/AI tables created by `supabase/migrations/*.sql` plus `game.schema_migrations` managed by `src/db/postgres-migrate.ts`) with **100% Row-Level Security (RLS) coverage** (`relrowsecurity = true` on every regular table in `game`), enforced by `npm run test:postgres`.
- Migrations under `supabase/migrations/*.sql` are **strictly additive-only** and **immutable once applied** (`game.schema_migrations` verifies SHA-256 checksums on every migration run). Destructive column drops, table renames, or edits to previously applied SQL files are prohibited.
