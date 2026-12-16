import { AsyncLocalStorage } from 'node:async_hooks';
import {
  getDb,
  withPostgresConnection,
  withIndependentPostgresConnection,
  withPostgresTransaction,
  closePostgresPool,
  isPostgresUniqueViolation,
  type PostgresDb,
} from '../../db/postgres-connection.js';

export {
  getDb,
  withPostgresConnection,
  withIndependentPostgresConnection,
  withPostgresTransaction,
  closePostgresPool,
  isPostgresUniqueViolation,
};
export type { PostgresDb };

const txDepthStore = new AsyncLocalStorage<number>();

/** Returns true when executing inside a tracked Postgres transaction. */
export function isInPostgresTransaction(): boolean {
  return (txDepthStore.getStore() ?? 0) > 0;
}

/** Returns the current nested transaction/savepoint depth (0 when outside a transaction). */
export function getPostgresTransactionDepth(): number {
  return txDepthStore.getStore() ?? 0;
}

/**
 * Executes `fn` inside a Postgres transaction.
 * When already inside a tracked transaction, runs `fn()` directly without opening a nested SAVEPOINT.
 */
export function withTransaction<T>(fn: () => Promise<T>): Promise<T> {
  if (isInPostgresTransaction()) {
    return fn();
  }
  return withPostgresTransaction(() => txDepthStore.run(1, fn));
}

/**
 * Explicitly opens a nested `withPostgresTransaction` (PostgreSQL SAVEPOINT when inside a TX)
 * and increments the tracked depth in `txDepthStore` when partial rollback isolation is needed.
 */
export function runInSavepoint<T>(fn: () => Promise<T>): Promise<T> {
  const nextDepth = (txDepthStore.getStore() ?? 0) + 1;
  return withPostgresTransaction(() => txDepthStore.run(nextDepth, fn));
}
