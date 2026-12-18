import type { BroadcastChannelLike } from "./store_sync.ts";

export type CompactionResult = {
  compacted: boolean;
  sectionsWritten: number[];
  snapshotGen: number;
};

/** What the engine reports about itself (`getStats`). */
export type IndexStats = {
  generation: number;
  pages: number;
  live_docs: number;
  total_slots: number;
  unique_strings: number;
  fields: number;
  bitmap_bytes: number;
  forward_bytes: number;
  string_bytes: number;
  scalar_slots: number;
  arr_slots: number;
  dead_scalar_slots: number;
  dead_arr_slots: number;
  tag_sets: number;
  delta_strings: number;
};

export type LocalWasmTransportOptions = {
  maxCacheBytes?: number;
  desiredIndexVersion?: number;
  walCompactionThreshold?: number;
  walCompactionBytes?: number;
  autoCompact?: boolean;
  compactionIdleDelayMs?: number;
  wasmBytes?: Uint8Array | ArrayBuffer;
  wasmLoader?: () => Promise<Uint8Array | ArrayBuffer>;
  createBroadcastChannel?: (name: string) => BroadcastChannelLike;
};

export const DEFAULT_WAL_COMPACTION_THRESHOLD = 200;

export const DEFAULT_WAL_COMPACTION_BYTES = 1024 * 1024;

export const DEFAULT_IDLE_COMPACTION_DELAY_MS = 100;

/** Store-head conflicts a single write retries before giving up. */
export const MAX_WRITE_ATTEMPTS = 8;

/** Lineage conflicts a single compaction retries before giving up. */
export const MAX_COMPACTION_ATTEMPTS = 3;
