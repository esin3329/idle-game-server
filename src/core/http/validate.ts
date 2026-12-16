import { AppError } from '../../shared/errors.js';

export { validatePlayerId, createPlayerSchema, validateJson } from '../../shared/validator.js';

export function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number.parseInt(raw || '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(parsed, max));
}

export function parseOptionalDate(
  raw: string | undefined,
  paramName: string,
): Date | undefined {
  if (!raw) return undefined;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    throw new AppError(`유효하지 않은 날짜 형식입니다: ${paramName}`, 400, 'BAD_REQUEST');
  }
  return date;
}
