import type { Context, Next } from 'hono';

/** @deprecated Idempotent mutations now own their transaction in postgresIdempotency. */
export function postgresRequestTransaction(
  _c: Context<{ Variables: { userId: string; commitOnError?: boolean } }>,
  next: Next,
): Promise<void> {
  return next();
}
