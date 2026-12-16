const resetters = new Map<string, () => void>();

export function registerMemoryReset(name: string, fn: () => void): void {
  resetters.set(name, fn);
}

export function resetAllMemoryStores(): void {
  for (const reset of resetters.values()) {
    reset();
  }
}
