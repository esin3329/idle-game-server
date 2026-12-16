/**
 * Player 모듈 입력 스키마/파서
 */
export { createPlayerSchema, validatePlayerId, validateJson } from '../../shared/validator.js';

export interface Pagination {
  limit: number;
  offset: number;
}

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;

/**
 * Optional `?limit=&offset=` parsing — returns `undefined` when neither param is present
 * (legacy behaviour: return the full list). limit is clamped to [1, 200], offset to >= 0.
 */
export function parseOptionalPagination(limitParam?: string, offsetParam?: string): Pagination | undefined {
  if (limitParam === undefined && offsetParam === undefined) return undefined;
  const parsedLimit = limitParam !== undefined ? Number.parseInt(limitParam, 10) : DEFAULT_PAGE_LIMIT;
  const parsedOffset = offsetParam !== undefined ? Number.parseInt(offsetParam, 10) : 0;
  const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(parsedLimit, MAX_PAGE_LIMIT)) : DEFAULT_PAGE_LIMIT;
  const offset = Number.isFinite(parsedOffset) ? Math.max(0, parsedOffset) : 0;
  return { limit, offset };
}

/** In-memory pagination (used by fallbacks when the repository has no SQL-level paging). */
export function applyPagination<T>(items: T[], page?: Pagination): T[] {
  if (!page) return items;
  return items.slice(page.offset, page.offset + page.limit);
}
