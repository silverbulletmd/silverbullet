import type { WalRecord } from "./index_store.ts";
import {
  applyDeleteObjectToEntries,
  mergeUpsertEntries,
} from "./page_entries.ts";
import { cleanRefKey, type DocLocator, type IndexEntry } from "./query_plan.ts";

type CachedPage = {
  entries: IndexEntry[];
  byKey: Map<string, IndexEntry>;
  bytes: number;
};

const DESKTOP_LRU_BYTES = 16 * 1024 * 1024;

const MOBILE_LRU_BYTES = 8 * 1024 * 1024;

export function defaultLruMaxBytes(): number {
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent || "";
    const maxTouch =
      (navigator as { maxTouchPoints?: number }).maxTouchPoints ?? 0;
    if (
      /iPhone|iPad|iPod|Android|Mobile/i.test(ua) ||
      (ua.includes("Macintosh") && maxTouch > 1)
    ) {
      return MOBILE_LRU_BYTES;
    }
  }
  return DESKTOP_LRU_BYTES;
}

export function estimateValueBytes(val: unknown, depth = 0): number {
  if (depth > 16) return 64;
  if (val === null || val === undefined) return 8;
  switch (typeof val) {
    case "boolean":
    case "number":
      return 8;
    case "string":
      return 24 + val.length * 2;
    case "object": {
      if (val instanceof Uint8Array || val instanceof ArrayBuffer) {
        return 32 + val.byteLength;
      }
      if (Array.isArray(val)) {
        let sum = 32;
        for (let i = 0; i < val.length; i++) {
          sum += estimateValueBytes(val[i], depth + 1);
        }
        return sum;
      }
      let sum = 48;
      for (const [k, v] of Object.entries(val)) {
        sum += 16 + k.length * 2 + estimateValueBytes(v, depth + 1);
      }
      return sum;
    }
    default:
      return 16;
  }
}

export function buildEntryLookup(
  page: string,
  entries: IndexEntry[],
): Map<string, IndexEntry> {
  const byKey = new Map<string, IndexEntry>();
  for (const entry of entries) {
    if (!entry.object?.tag) continue;
    const fullRef = entry.object.ref ?? page;
    const key = `${entry.object.tag}\0${cleanRefKey(fullRef, page)}`;
    byKey.set(key, entry);
  }
  return byKey;
}

export function lookupEntry(
  page: string,
  byKey: Map<string, IndexEntry>,
  loc: DocLocator,
): IndexEntry | undefined {
  return (
    byKey.get(`${loc.tag}\0${cleanRefKey(loc.ref, page)}`) ??
    byKey.get(`${loc.tag}\0${loc.ref}`)
  );
}

export class PayloadLruCache {
  private map = new Map<string, CachedPage>();
  private currentBytes = 0;

  constructor(private readonly maxBytes: number) {}

  bytes(): number {
    return this.currentBytes;
  }

  size(): number {
    return this.map.size;
  }

  has(page: string): boolean {
    return this.map.has(page);
  }

  get(page: string): CachedPage | undefined {
    const entry = this.map.get(page);
    if (!entry) return undefined;
    // Refresh MRU position.
    this.map.delete(page);
    this.map.set(page, entry);
    return entry;
  }

  /**
   * Caches `entries` for `page`. They are cloned unless `owned`: entries just
   * read from the store are a fresh copy no one else holds.
   */
  set(page: string, entries: IndexEntry[], owned = false): CachedPage {
    const cloned = owned ? entries : structuredClone(entries);
    const byKey = buildEntryLookup(page, cloned);
    const bytes = 64 + page.length * 2 + estimateValueBytes(cloned);
    const cached: CachedPage = { entries: cloned, byKey, bytes };

    const existing = this.map.get(page);
    if (existing) {
      this.currentBytes -= existing.bytes;
      this.map.delete(page);
    }

    if (bytes > this.maxBytes || this.maxBytes <= 0) {
      return cached;
    }

    while (this.currentBytes + bytes > this.maxBytes && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (oldest) {
        this.currentBytes -= oldest.bytes;
      }
    }

    this.map.set(page, cached);
    this.currentBytes += bytes;
    return cached;
  }

  delete(page: string): void {
    const existing = this.map.get(page);
    if (!existing) return;
    this.currentBytes -= existing.bytes;
    this.map.delete(page);
  }

  clear(): void {
    this.map.clear();
    this.currentBytes = 0;
  }
}

export function applyWalRecordToLru(
  lru: PayloadLruCache,
  record: WalRecord,
): void {
  switch (record.op) {
    case "replace_page":
      if (record.entries.length > 0) {
        lru.set(record.page, record.entries);
      } else {
        lru.delete(record.page);
      }
      break;
    case "clear_page":
      lru.delete(record.page);
      break;
    case "upsert_page_objects": {
      const cached = lru.get(record.page);
      if (cached) {
        const merged = mergeUpsertEntries(
          cached.entries,
          record.entries,
          record.page,
        );
        if (merged.length > 0) {
          lru.set(record.page, merged);
        } else {
          lru.delete(record.page);
        }
      }
      break;
    }
    case "delete_object": {
      const cached = lru.get(record.page);
      if (cached) {
        const updated = applyDeleteObjectToEntries(
          cached.entries,
          record.page,
          record.tag,
          record.ref,
        );
        if (updated.length > 0) {
          lru.set(record.page, updated);
        } else {
          lru.delete(record.page);
        }
      }
      break;
    }
  }
}
