export type LimitedMapRecord<V> = {
  value: V;
  la: number;
  expTimer?: ReturnType<typeof setTimeout>;
};

export class LimitedMap<V> {
  private map: Map<string, LimitedMapRecord<V>>;

  constructor(
    private maxSize: number,
    initialJson: Record<string, LimitedMapRecord<V>> = {},
  ) {
    this.map = new Map(Object.entries(initialJson));
  }

  /**
   * @param key
   * @param value
   * @param ttl time to live (in ms)
   */
  set(key: string, value: V, ttl?: number) {
    const entry: LimitedMapRecord<V> = { value, la: Date.now() };
    const existingEntry = this.map.get(key);
    if (existingEntry?.expTimer) {
      clearTimeout(existingEntry.expTimer);
    }
    if (ttl) {
      entry.expTimer = setTimeout(() => {
        this.map.delete(key);
      }, ttl);
    }
    // Updating an existing key does not grow the map, so it must not
    // evict another entry to make room.
    if (!existingEntry && this.map.size >= this.maxSize) {
      const oldestKey = this.getOldestKey();
      this.remove(oldestKey!);
    }
    this.map.set(key, entry);
  }

  get(key: string): V | undefined {
    const entry = this.map.get(key);
    if (entry) {
      entry.la = Date.now();
      return entry.value;
    }
    return undefined;
  }

  remove(key: string) {
    const entry = this.map.get(key);
    if (entry?.expTimer) {
      clearTimeout(entry.expTimer);
    }
    this.map.delete(key);
  }

  toJSON(): Record<string, any> {
    return Object.fromEntries(this.map.entries());
  }

  private getOldestKey(): string | undefined {
    let oldestKey: string | undefined;
    let oldestTimestamp: number | undefined;

    for (const [key, entry] of this.map.entries()) {
      if (!oldestTimestamp || entry.la < oldestTimestamp) {
        oldestKey = key;
        oldestTimestamp = entry.la;
      }
    }

    return oldestKey;
  }
}
