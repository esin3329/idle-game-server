/** Serializes async operations per key inside one process. */
export function createKeyedLock() {
  const tails = new Map<string, Promise<void>>();

  return async function withLock<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    tails.set(key, current);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (tails.get(key) === current) tails.delete(key);
    }
  };
}
