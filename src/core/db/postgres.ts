import { isInPostgresTransaction, withPostgresTransaction } from '../../db/postgres-connection.js';

export {
  getDb,
  withPostgresConnection,
  withIndependentPostgresConnection,
  withPostgresTransaction,
  closePostgresPool,
  isPostgresUniqueViolation,
  isInPostgresTransaction,
  getPostgresTransactionDepth,
} from '../../db/postgres-connection.js';
export type { PostgresDb } from '../../db/postgres-connection.js';

/**
 * Executes `fn` inside a Postgres transaction.
 * When already inside a tracked transaction, runs `fn()` directly without opening a nested SAVEPOINT.
 */
export function withTransaction<T>(fn: () => Promise<T>): Promise<T> {
  return isInPostgresTransaction() ? fn() : withPostgresTransaction(fn);
}

/** Open a SAVEPOINT inside a transaction, or a new transaction at the top level. */
export function runInSavepoint<T>(fn: () => Promise<T>): Promise<T> {
  return withPostgresTransaction(fn);
}
