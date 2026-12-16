import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../shared/errors.js';
import { parseBoundedInt, parseOptionalDate } from '../core/http/validate.js';
import { registerMemoryReset, resetAllMemoryStores } from '../core/testing/memory-registry.js';

const { withPostgresTransactionSpy } = vi.hoisted(() => ({
  withPostgresTransactionSpy: vi.fn(async <T>(callback: () => Promise<T>): Promise<T> => callback()),
}));

vi.mock('../db/postgres-connection.js', async (importOriginal) => {
  const postgres = await importOriginal<typeof import('../db/postgres-connection.js')>();
  return {
    ...postgres,
    withPostgresTransaction: <T>(callback: () => Promise<T>) => {
      const depth = postgres.getPostgresTransactionDepth() + 1;
      return withPostgresTransactionSpy(() => postgres.txDepthStore.run(depth, callback));
    },
  };
});

const {
  isInPostgresTransaction,
  getPostgresTransactionDepth,
  withTransaction,
  runInSavepoint,
} = await import('../core/db/postgres.js');

describe('core/db/postgres transaction tracking', () => {
  beforeEach(() => {
    withPostgresTransactionSpy.mockClear();
  });

  it('tracks transaction depth across withTransaction and reuses active TX without savepoints', async () => {
    expect(isInPostgresTransaction()).toBe(false);
    expect(getPostgresTransactionDepth()).toBe(0);

    const value = await withTransaction(async () => {
      expect(isInPostgresTransaction()).toBe(true);
      expect(getPostgresTransactionDepth()).toBe(1);

      const nested = await withTransaction(async () => {
        expect(isInPostgresTransaction()).toBe(true);
        expect(getPostgresTransactionDepth()).toBe(1);
        return 'inner';
      });

      expect(nested).toBe('inner');
      expect(getPostgresTransactionDepth()).toBe(1);
      return 'outer';
    });

    expect(value).toBe('outer');
    expect(withPostgresTransactionSpy).toHaveBeenCalledTimes(1);
    expect(isInPostgresTransaction()).toBe(false);
    expect(getPostgresTransactionDepth()).toBe(0);
  });

  it('clears transaction depth after an error inside withTransaction', async () => {
    await expect(withTransaction(async () => {
      expect(isInPostgresTransaction()).toBe(true);
      throw new Error('tx-failure');
    })).rejects.toThrow('tx-failure');

    expect(isInPostgresTransaction()).toBe(false);
    expect(getPostgresTransactionDepth()).toBe(0);
  });

  it('opens an explicit savepoint via runInSavepoint and isolates depth', async () => {
    await withTransaction(async () => {
      expect(getPostgresTransactionDepth()).toBe(1);

      await expect(runInSavepoint(async () => {
        expect(isInPostgresTransaction()).toBe(true);
        expect(getPostgresTransactionDepth()).toBe(2);
        throw new Error('savepoint-rollback');
      })).rejects.toThrow('savepoint-rollback');

      expect(isInPostgresTransaction()).toBe(true);
      expect(getPostgresTransactionDepth()).toBe(1);
    });

    expect(withPostgresTransactionSpy).toHaveBeenCalledTimes(2);
    expect(isInPostgresTransaction()).toBe(false);
    expect(getPostgresTransactionDepth()).toBe(0);
  });

  it('allows runInSavepoint directly from outside a transaction', async () => {
    const result = await runInSavepoint(async () => {
      expect(isInPostgresTransaction()).toBe(true);
      expect(getPostgresTransactionDepth()).toBe(1);
      return 42;
    });

    expect(result).toBe(42);
    expect(withPostgresTransactionSpy).toHaveBeenCalledTimes(1);
    expect(isInPostgresTransaction()).toBe(false);
    expect(getPostgresTransactionDepth()).toBe(0);
  });

  it('keeps AsyncLocalStorage depth isolated across concurrent async tasks', async () => {
    const states: boolean[] = [];

    await Promise.all([
      withTransaction(async () => {
        await Promise.resolve();
        states.push(isInPostgresTransaction());
      }),
      (async () => {
        await Promise.resolve();
        states.push(isInPostgresTransaction());
      })(),
    ]);

    expect(states).toEqual([true, false]);
  });
});

describe('core/http/validate helpers', () => {
  it('parseBoundedInt parses integers, falls back on invalid inputs, and clamps bounds', () => {
    expect(parseBoundedInt(undefined, 20, 1, 100)).toBe(20);
    expect(parseBoundedInt('', 20, 1, 100)).toBe(20);
    expect(parseBoundedInt('not-a-number', 20, 1, 100)).toBe(20);
    expect(parseBoundedInt('0', 20, 1, 100)).toBe(1);
    expect(parseBoundedInt('-15', 20, 1, 100)).toBe(1);
    expect(parseBoundedInt('500', 20, 1, 100)).toBe(100);
    expect(parseBoundedInt('42', 20, 1, 100)).toBe(42);
  });

  it('parseOptionalDate returns undefined for empty inputs, parses valid ISO dates, and throws AppError on invalid dates', () => {
    expect(parseOptionalDate(undefined, 'startDate')).toBeUndefined();
    expect(parseOptionalDate('', 'startDate')).toBeUndefined();

    const parsed = parseOptionalDate('2026-12-15T00:00:00.000Z', 'startDate');
    expect(parsed).toBeInstanceOf(Date);
    expect(parsed?.toISOString()).toBe('2026-12-15T00:00:00.000Z');

    let thrown: unknown;
    try {
      parseOptionalDate('invalid-date', 'startDate');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AppError);
    expect((thrown as AppError).status).toBe(400);
    expect((thrown as AppError).code).toBe('BAD_REQUEST');
    expect((thrown as AppError).message).toBe('유효하지 않은 날짜 형식입니다: startDate');
  });
});

describe('core/testing/memory-registry', () => {
  it('registers reset callbacks, replaces duplicate names, and runs all resetters', () => {
    const oldSpy = vi.fn();
    const newSpy = vi.fn();
    const secondSpy = vi.fn();

    registerMemoryReset('foundation-test-store-a', oldSpy);
    registerMemoryReset('foundation-test-store-a', newSpy);
    registerMemoryReset('foundation-test-store-b', secondSpy);

    resetAllMemoryStores();

    expect(oldSpy).not.toHaveBeenCalled();
    expect(newSpy).toHaveBeenCalledTimes(1);
    expect(secondSpy).toHaveBeenCalledTimes(1);
  });
});
