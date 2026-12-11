/** One batch of a paged listing. */
export type Batch<T> = {
  items: T[];
  more: boolean;
  cursor?: string;
  /** The cursor's history is gone: this batch starts the list over rather
   * than extending it. */
  restart?: boolean;
};

type State<T> = {
  key: string;
  items: T[];
  more: boolean;
  cursor?: string;
  /** Set by a load-more, so the refresh it dispatches keeps the extended
   * list instead of starting over at the first batch. */
  extended: boolean;
  loading: boolean;
};

/**
 * A listing that grows by "Load more…", for views whose source re-runs on
 * every refresh. `key` names what is listed (a page, a search phrase); a new
 * key starts over.
 */
export class Pager<T> {
  private state?: State<T>;

  constructor(
    private readonly fetch: (
      key: string,
      cursor: string | undefined,
    ) => Promise<Batch<T>>,
  ) {}

  /** The list for `key`: the first batch, or the list a load-more just
   * extended. */
  async list(key: string): Promise<{ items: T[]; more: boolean }> {
    if (!this.state?.extended || this.state.key !== key) {
      const batch = await this.fetch(key, undefined);
      this.state = { key, ...batch, extended: false, loading: false };
    }
    this.state.extended = false;
    return { items: this.state.items, more: this.state.more };
  }

  reset(): void {
    this.state = undefined;
  }

  /**
   * Fetches the next batch. False for a no-op (a stale `key`, nothing more,
   * or a fetch already in flight), so the caller dispatches a refresh only
   * when there is something new to show: a spurious refresh would flash the
   * list back to its first batch while the real extension is in flight.
   */
  async loadMore(key?: string): Promise<boolean> {
    const current = this.state;
    if (!current || (key !== undefined && current.key !== key)) return false;
    if (!current.more || current.loading) return false;
    current.loading = true;
    try {
      const batch = await this.fetch(current.key, current.cursor);
      this.state = {
        key: current.key,
        items: batch.restart ? batch.items : [...current.items, ...batch.items],
        more: batch.more,
        cursor: batch.cursor,
        extended: true,
        loading: false,
      };
      return true;
    } catch (e) {
      current.loading = false;
      throw e;
    }
  }
}
