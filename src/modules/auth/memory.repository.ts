import { registerMemoryReset } from '../../core/testing/memory-registry.js';
import { AppError } from '../../shared/errors.js';
import { resetAuthStores } from '../../store-auth.js';

export { jsonAuthRepo as memoryAuthRepo } from '../../store-auth.js';

// The JSON store has no row locks. Only one caller may rotate a given session.
const rotating = new Set<string>();

export async function withMemoryRefresh<T>(tokenHash: string, rotate: () => Promise<T>): Promise<T> {
  if (rotating.has(tokenHash)) {
    throw new AppError('만료되었거나 취소된 토큰입니다.', 401, 'TOKEN_EXPIRED');
  }
  rotating.add(tokenHash);
  try {
    return await rotate();
  } finally {
    rotating.delete(tokenHash);
  }
}

registerMemoryReset('auth', () => {
  rotating.clear();
  resetAuthStores();
});
