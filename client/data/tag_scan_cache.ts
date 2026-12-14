import type { KV } from "@silverbulletmd/silverbullet/type/datastore";

type ScanLimits = {
  readonly scanMemoTTLMs: number;
  readonly scanMemoMaxRows: number;
};

/**
 * Full reads of a tag's index rows, memoized. During boot the page list,
 * widgets, and script loading all read the same tags within a few hundred
 * ms — one read serves them all. A tag with more than `scanMemoMaxRows` rows
 * is never held whole: each reader streams it from the store instead.
 */
export class TagScanCache {
  private memo = new Map<string, { rows: KV[]; at: number }>();
  private inFlight = new Map<string, Promise<KV[] | undefined>>();
  // Bumped on every invalidation, so a scan that was already running when a
  // write landed doesn't memoize what it read before the write.
  private generations = new Map<string, number>();
  private allGeneration = 0;
  // Tags last found bigger than `scanMemoMaxRows`. Unlike the memo, writes
  // and the TTL leave this alone, so each query on a big tag reads it once
  // instead of first reading `scanMemoMaxRows` rows to find out again. A
  // full read that finds the tag fits clears it.
  private oversized = new Set<string>();

  constructor(
    private readonly read: (tag: string) => AsyncIterable<KV>,
    private readonly limits: ScanLimits,
  ) {}

  /** A tag's rows: from the memo, or from the store when it is too big. */
  async *rows(tag: string): AsyncIterable<KV> {
    const memoized = this.oversized.has(tag) ? undefined : await this.scan(tag);
    if (memoized) {
      yield* memoized;
      return;
    }
    let count = 0;
    for await (const row of this.read(tag)) {
      count++;
      yield row;
    }
    if (count <= this.limits.scanMemoMaxRows) this.oversized.delete(tag);
  }

  /**
   * Whether a full scan of `tag` is at hand. One still under way doesn't
   * count: the first rows come faster than waiting for it.
   */
  isMemoized(tag: string): boolean {
    const memo = this.memo.get(tag);
    return !!memo && performance.now() - memo.at < this.limits.scanMemoTTLMs;
  }

  /** Without `tags`, drops every tag's memo. */
  invalidate(tags?: Iterable<string>): void {
    if (!tags) {
      this.allGeneration++;
      this.memo.clear();
      this.inFlight.clear();
      return;
    }
    for (const tag of tags) {
      this.generations.set(tag, (this.generations.get(tag) ?? 0) + 1);
      this.memo.delete(tag);
      this.inFlight.delete(tag);
    }
  }

  /** Forgets everything, including which tags are too big. */
  clear(): void {
    this.invalidate();
    this.oversized.clear();
  }

  private generation(tag: string): string {
    return `${this.allGeneration}:${this.generations.get(tag) ?? 0}`;
  }

  /** The memoized rows, or undefined once the tag proves too big. */
  private scan(tag: string): Promise<KV[] | undefined> {
    if (this.isMemoized(tag)) return Promise.resolve(this.memo.get(tag)!.rows);
    const inFlight = this.inFlight.get(tag);
    if (inFlight) return inFlight;
    const generation = this.generation(tag);
    const scan = (async () => {
      const rows: KV[] = [];
      for await (const row of this.read(tag)) {
        if (rows.length >= this.limits.scanMemoMaxRows) {
          this.oversized.add(tag);
          return undefined;
        }
        rows.push(row);
      }
      if (this.generation(tag) === generation) {
        this.memo.set(tag, { rows, at: performance.now() });
      }
      return rows;
    })();
    this.inFlight.set(tag, scan);
    return scan.finally(() => {
      if (this.inFlight.get(tag) === scan) this.inFlight.delete(tag);
    });
  }
}
