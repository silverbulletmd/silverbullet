import type { KV, KvKey } from "@silverbulletmd/silverbullet/type/datastore";
import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import type { Config } from "../../config.ts";
import { macrotaskYield, YIELD_EVERY_MS } from "../../space_lua/budget.ts";
import {
  applyQuery,
  type LuaCollectionQuery,
  leadingRowsNeeded,
  matchesWhere,
} from "../../space_lua/query_collection.ts";
import type { LuaEnv, LuaStackFrame } from "../../space_lua/runtime.ts";
import type { DataStore } from "../datastore.ts";
import {
  type AggregateOp,
  cleanRefKey,
  type DocLocator,
  type ExecuteOptions,
  type HavingPredicate,
  type IndexChangeEvent,
  type IndexEntry,
  type IndexTransport,
  type JoinEdge,
  type JoinQuery,
  type MutationResult,
  type OrderBySpec,
  type Predicate,
  type QueryPlan,
  type QueryResponse,
  type SingleQuery,
} from "./query_plan.ts";

export const KV_INDEX_KEY = "idx";
export const KV_PAGE_KEY = "ridx";
export const KV_INDEX_VERSION_KEY: KvKey = ["$indexVersion"];
export const KV_REINDEX_IN_PROGRESS_KEY: KvKey = ["$reindexInProgress"];

const DEFAULT_DESIRED_INDEX_VERSION = 16;

export type KvScanLimits = {
  readonly scanMemoTTLMs: number;
  readonly scanMemoMaxRows: number;
  readonly scanYieldEveryMs?: number;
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
    private readonly limits: KvScanLimits,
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

type KvCandidate = {
  docId: number;
  page: string;
  rootTag: string;
  ref: string;
  refKey: string;
  object: ObjectValue;
  indexedTags?: Set<string>;
};

class StrictPredicateBailout extends Error {
  constructor(
    readonly offending: DocLocator,
    readonly reason: string,
  ) {
    super(reason);
  }
}

function hasInvalidDottedParent(
  obj: Record<string, any>,
  field: string,
): boolean {
  if (!field.includes(".")) return false;
  const parts = field.split(".");
  let cur: any = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = cur[parts[i]];
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return true;
    }
  }
  return false;
}

function getFieldValue(
  obj: Record<string, any>,
  page: string,
  field: string,
): unknown {
  if (field === "page") return obj.page ?? page;
  if (field === "tag") return obj.tag;
  if (field === "ref") return obj.ref ?? page;
  if (!field.includes(".")) return obj[field];
  const parts = field.split(".");
  let cur: any = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return undefined;
    }
    cur = cur[part];
  }
  return cur;
}

function luaEqValue(a: unknown, b: unknown): boolean {
  const an = a === undefined ? null : a;
  const bn = b === undefined ? null : b;
  if (an === 0 && bn === 0) return true;
  return an === bn;
}

function compareUtf16(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareScalarForSort(
  a: unknown,
  b: unknown,
  nullsFirst: boolean,
  desc: boolean,
): number {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull || bNull) {
    if (aNull && bNull) return 0;
    if (aNull) return nullsFirst ? -1 : 1;
    return nullsFirst ? 1 : -1;
  }
  if (typeof a === "number" && typeof b === "number") {
    if (a === b) return 0;
    return desc ? (a > b ? -1 : 1) : a < b ? -1 : 1;
  }
  if (typeof a === "string" && typeof b === "string") {
    const cmp = compareUtf16(a, b);
    return desc ? -cmp : cmp;
  }
  if (typeof a === "boolean" && typeof b === "boolean") {
    const cmp = Number(a) - Number(b);
    return desc ? -cmp : cmp;
  }
  const cmp = String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
  return desc ? -cmp : cmp;
}

function extractScanTag(pred: Predicate): string | undefined {
  if (pred.kind === "tag") return pred.tag;
  if (pred.kind === "root_tag") return pred.tag;
  if (pred.kind === "and") {
    for (const p of pred.preds) {
      if (p.kind === "tag") return p.tag;
    }
    for (const p of pred.preds) {
      if (p.kind === "root_tag") return p.tag;
    }
    for (const p of pred.preds) {
      const nested = extractScanTag(p);
      if (nested) return nested;
    }
  }
  return undefined;
}

function hasTagOnCandidate(cand: KvCandidate, tag: string): boolean {
  if (cand.indexedTags?.has(tag)) return true;
  if (cand.object.tag === tag) return true;
  return (
    Array.isArray(cand.object.tags) &&
    cand.object.tags.some((t: unknown) => t === tag)
  );
}

function toLocator(cand: KvCandidate): DocLocator {
  return {
    doc_id: cand.docId,
    page: cand.page,
    tag: cand.rootTag,
    ref: cand.ref,
  };
}

function sliceItems<T>(items: T[], offset: number, limit?: number | null): T[] {
  const start = Math.max(0, offset);
  if (limit === null || limit === undefined) {
    return items.slice(start);
  }
  return items.slice(start, start + Math.max(0, limit));
}

function assertValidDottedParent(cand: KvCandidate, field: string): void {
  if (hasInvalidDottedParent(cand.object, field)) {
    throw new StrictPredicateBailout(
      toLocator(cand),
      `attempt to index nil or non-table parent in '${field}'`,
    );
  }
}

function evalPredicateOnCandidate(
  pred: Predicate,
  cand: KvCandidate,
  strictErrors: boolean,
): boolean {
  switch (pred.kind) {
    case "all":
      return true;
    case "tag":
      return hasTagOnCandidate(cand, pred.tag);
    case "root_tag":
      return cand.rootTag === pred.tag;
    case "eq":
      if (strictErrors) assertValidDottedParent(cand, pred.field);
      return luaEqValue(
        getFieldValue(cand.object, cand.page, pred.field),
        pred.value,
      );
    case "ne":
      if (strictErrors) assertValidDottedParent(cand, pred.field);
      return !luaEqValue(
        getFieldValue(cand.object, cand.page, pred.field),
        pred.value,
      );
    case "includes": {
      if (strictErrors) assertValidDottedParent(cand, pred.field);
      const val = getFieldValue(cand.object, cand.page, pred.field);
      return (
        Array.isArray(val) && val.some((item) => luaEqValue(item, pred.value))
      );
    }
    case "truthy": {
      if (strictErrors) assertValidDottedParent(cand, pred.field);
      const val = getFieldValue(cand.object, cand.page, pred.field);
      return val !== null && val !== undefined && val !== false;
    }
    case "falsy": {
      if (strictErrors) assertValidDottedParent(cand, pred.field);
      const val = getFieldValue(cand.object, cand.page, pred.field);
      return val === null || val === undefined || val === false;
    }
    case "prefix": {
      if (strictErrors) assertValidDottedParent(cand, pred.field);
      const val = getFieldValue(cand.object, cand.page, pred.field);
      if (typeof val !== "string") {
        if (strictErrors) {
          throw new StrictPredicateBailout(
            toLocator(cand),
            `prefix comparison on field '${pred.field}' expected string`,
          );
        }
        return false;
      }
      return val.startsWith(pred.prefix);
    }
    case "range": {
      if (strictErrors) assertValidDottedParent(cand, pred.field);
      const val = getFieldValue(cand.object, cand.page, pred.field);
      const boundVal = pred.min?.value ?? pred.max?.value;
      if (typeof boundVal === "number") {
        if (typeof val !== "number") {
          if (strictErrors) {
            throw new StrictPredicateBailout(
              toLocator(cand),
              `range comparison on field '${pred.field}' expected number`,
            );
          }
          return false;
        }
        if (pred.min) {
          const min = Number(pred.min.value);
          if (pred.min.inclusive !== false ? val < min : val <= min) {
            return false;
          }
        }
        if (pred.max) {
          const max = Number(pred.max.value);
          if (pred.max.inclusive !== false ? val > max : val >= max) {
            return false;
          }
        }
        return true;
      }
      if (typeof boundVal === "string") {
        if (typeof val !== "string") {
          if (strictErrors) {
            throw new StrictPredicateBailout(
              toLocator(cand),
              `range comparison on field '${pred.field}' expected string`,
            );
          }
          return false;
        }
        if (pred.min) {
          const cmp = compareUtf16(val, String(pred.min.value));
          if (pred.min.inclusive !== false ? cmp < 0 : cmp <= 0) {
            return false;
          }
        }
        if (pred.max) {
          const cmp = compareUtf16(val, String(pred.max.value));
          if (pred.max.inclusive !== false ? cmp > 0 : cmp >= 0) {
            return false;
          }
        }
        return true;
      }
      return false;
    }
    case "and":
      for (const p of pred.preds) {
        if (!evalPredicateOnCandidate(p, cand, strictErrors)) return false;
      }
      return true;
    case "or":
      for (const p of pred.preds) {
        if (evalPredicateOnCandidate(p, cand, strictErrors)) return true;
      }
      return false;
    case "not":
      return !evalPredicateOnCandidate(pred.pred, cand, strictErrors);
  }
}

function computeAggregateValue(
  op: AggregateOp,
  field: string | null | undefined,
  docs: KvCandidate[],
): unknown {
  if (op === "count") {
    if (!field) return docs.length;
    let count = 0;
    for (const d of docs) {
      const v = getFieldValue(d.object, d.page, field);
      if (v !== null && v !== undefined) count++;
    }
    return count;
  }
  if (!field) return null;

  if (op === "sum" || op === "avg") {
    let sum = 0;
    let count = 0;
    for (const d of docs) {
      const v = getFieldValue(d.object, d.page, field);
      if (typeof v === "number") {
        sum += v;
        count++;
      }
    }
    if (op === "sum") return count > 0 ? sum : null;
    return count > 0 ? sum / count : null;
  }

  let best: unknown = null;
  for (const d of docs) {
    const v = getFieldValue(d.object, d.page, field);
    if (v === null || v === undefined) continue;
    if (best === null) {
      best = v;
      continue;
    }
    if (typeof best === "number" && typeof v === "number") {
      best = op === "min" ? (v < best ? v : best) : v > best ? v : best;
    } else if (typeof best === "string" && typeof v === "string") {
      const cmp = compareUtf16(v, best);
      best = op === "min" ? (cmp < 0 ? v : best) : cmp > 0 ? v : best;
    } else {
      throw new StrictPredicateBailout(
        toLocator(d),
        `incompatible types in ${op} aggregate`,
      );
    }
  }
  return best;
}

function evalHavingClause(
  having: HavingPredicate[],
  row: Record<string, any>,
  rep: KvCandidate,
  strictErrors: boolean,
): boolean {
  for (const h of having) {
    const lhs = row[h.alias] ?? null;
    if (h.op === "eq") {
      if (!luaEqValue(lhs, h.value)) return false;
      continue;
    }
    if (h.op === "ne") {
      if (luaEqValue(lhs, h.value)) return false;
      continue;
    }
    let ord: number;
    if (typeof lhs === "number" && typeof h.value === "number") {
      ord = lhs < h.value ? -1 : lhs > h.value ? 1 : 0;
    } else if (typeof lhs === "string" && typeof h.value === "string") {
      ord = compareUtf16(lhs, h.value);
    } else {
      if (strictErrors) {
        throw new StrictPredicateBailout(
          toLocator(rep),
          `incompatible comparison in having on '${h.alias}'`,
        );
      }
      return false;
    }
    const ok =
      h.op === "lt"
        ? ord < 0
        : h.op === "le"
          ? ord <= 0
          : h.op === "gt"
            ? ord > 0
            : ord >= 0;
    if (!ok) return false;
  }
  return true;
}

function checkJoinEdge(
  edge: JoinEdge,
  left: KvCandidate,
  right: KvCandidate,
): boolean {
  const lv = getFieldValue(left.object, left.page, edge.left_field);
  const rv = getFieldValue(right.object, right.page, edge.right_field);
  switch (edge.mode) {
    case "eq":
      return (
        lv !== null &&
        lv !== undefined &&
        rv !== null &&
        rv !== undefined &&
        luaEqValue(lv, rv)
      );
    case "left_includes_right":
      return (
        Array.isArray(lv) &&
        rv !== null &&
        rv !== undefined &&
        lv.some((el) => luaEqValue(el, rv))
      );
    case "right_includes_left":
      return (
        Array.isArray(rv) &&
        lv !== null &&
        lv !== undefined &&
        rv.some((el) => luaEqValue(el, lv))
      );
    case "left_prefix_right":
      return (
        typeof lv === "string" && typeof rv === "string" && lv.startsWith(rv)
      );
  }
}

export class KvIndexTransport implements IndexTransport {
  private limits: KvScanLimits;
  private scans: TagScanCache;
  private listeners = new Set<(event: IndexChangeEvent) => void>();
  private currentGeneration = 0;

  constructor(
    private readonly ds: DataStore,
    limits: KvScanLimits = {
      scanMemoTTLMs: 5000,
      scanMemoMaxRows: Number.POSITIVE_INFINITY,
    },
    private readonly desiredIndexVersion = DEFAULT_DESIRED_INDEX_VERSION,
  ) {
    this.limits = limits;
    this.scans = new TagScanCache((tag) => this.readTagStream(tag), {
      get scanMemoTTLMs() {
        return limits.scanMemoTTLMs;
      },
      get scanMemoMaxRows() {
        return limits.scanMemoMaxRows;
      },
    });
  }

  private getLimitSource(): KvScanLimits {
    return this.limits;
  }

  /**
   * Bind live scan limits (e.g. an `ObjectIndex` instance whose
   * `scanMemoTTLMs` / `scanMemoMaxRows` properties can be mutated at runtime).
   */
  setLimits(limits: KvScanLimits): void {
    this.limits = limits;
    const getLimits = () => this.getLimitSource();
    this.scans = new TagScanCache((tag) => this.readTagStream(tag), {
      get scanMemoTTLMs() {
        return getLimits().scanMemoTTLMs;
      },
      get scanMemoMaxRows() {
        return getLimits().scanMemoMaxRows;
      },
    });
  }

  private readTagStream(tag: string): AsyncIterable<KV> {
    return this.ds.query({ prefix: [KV_INDEX_KEY, tag] });
  }

  async init(): Promise<void> {}

  async close(): Promise<void> {
    this.listeners.clear();
  }

  generation(): number {
    return this.currentGeneration;
  }

  async getCurrentIndexVersion(): Promise<number | undefined> {
    const val = await this.ds.get(KV_INDEX_VERSION_KEY);
    return val === null ? undefined : (val as number | undefined);
  }

  async isAvailable(): Promise<boolean> {
    return (await this.getCurrentIndexVersion()) !== undefined;
  }

  async hasFullIndexCompleted(): Promise<boolean> {
    const ver = await this.getCurrentIndexVersion();
    return ver !== undefined && ver >= this.desiredIndexVersion;
  }

  async markFullIndexComplete(): Promise<void> {
    await this.ds.set(KV_INDEX_VERSION_KEY, this.desiredIndexVersion);
    await this.ds.delete(KV_REINDEX_IN_PROGRESS_KEY);
  }

  async markFullIndexIncomplete(): Promise<void> {
    await this.ds.delete(KV_INDEX_VERSION_KEY);
  }

  async markReindexInProgress(): Promise<void> {
    await this.ds.set(KV_REINDEX_IN_PROGRESS_KEY, true);
  }

  async isReindexInProgress(): Promise<boolean> {
    return (await this.ds.get(KV_REINDEX_IN_PROGRESS_KEY)) === true;
  }

  forgetScans(tags?: Iterable<string>): void {
    this.scans.invalidate(tags);
  }

  scanTagRawRows(tag: string): AsyncIterable<KV> {
    return this.scans.rows(tag);
  }

  private async leadingRows(
    tag: string,
    n: number,
    enricher?: (key: KvKey, item: any) => any,
  ): Promise<any[]> {
    const results: any[] = [];
    if (n <= 0) return results;
    // Nothing in this loop may await: IndexedDB ends the transaction on it
    for await (const { key, value } of this.ds.query({
      prefix: [KV_INDEX_KEY, tag],
    })) {
      if (enricher && enricher(key, value) === undefined) continue;
      // Some stores hand out their own objects
      const item = structuredClone(value);
      results.push(enricher ? enricher(key, item) : item);
      if (results.length >= n) break;
    }
    return results;
  }

  /**
   * Drop-in equivalent of `ds.luaQuery(["idx", tag], ...)` backed by the
   * memoized `TagScanCache`.
   */
  async queryTag<T>(
    tag: string,
    query: LuaCollectionQuery,
    env: LuaEnv,
    sf: LuaStackFrame,
    enricher?: (key: KvKey, item: any) => any,
    config?: Config,
  ): Promise<T[]> {
    const leading = leadingRowsNeeded(query, config);
    if (leading !== undefined && !this.scans.isMemoized(tag)) {
      // Distinct rows can collapse: read a longer start until enough are
      // left, or settle for the full scan
      for (let n = leading; n <= 10_000; n *= 4) {
        const rows = await this.leadingRows(tag, n, enricher);
        const results = await applyQuery(rows, query, env, sf, config);
        if (rows.length < n || results.length >= query.limit!) return results;
      }
    }
    const materialize = (key: KvKey, value: any) => {
      const item = structuredClone(value);
      return enricher ? enricher(key, item) : item;
    };
    const results: any[] = [];
    const yieldEveryMs = this.limits.scanYieldEveryMs ?? YIELD_EVERY_MS;
    // Each `where` resolves as a microtask, so a scan over tens of thousands
    // of rows would otherwise hold the main thread until it is done
    let lastYield = performance.now();
    for await (const { key, value } of this.scans.rows(tag)) {
      if (performance.now() - lastYield >= yieldEveryMs) {
        await macrotaskYield();
        lastYield = performance.now();
      }
      if (query.where) {
        const probe = enricher ? enricher(key, value) : value;
        if (probe === undefined) continue;
        if (!(await matchesWhere(probe, query, env, sf))) continue;
      }
      const item = materialize(key, value);
      if (item !== undefined) results.push(item);
      if (leading !== undefined && results.length >= leading) break;
    }
    return applyQuery(
      results,
      query.where ? { ...query, where: undefined } : query,
      env,
      sf,
      config,
    );
  }

  private async writeInvalidating(
    tags: Set<string>,
    write: () => Promise<void>,
  ): Promise<MutationResult> {
    this.scans.invalidate(tags);
    try {
      await write();
    } finally {
      this.scans.invalidate(tags);
    }
    this.currentGeneration += 1;
    const changedTags = [...tags].sort();
    this.emitChanged({
      generation: this.currentGeneration,
      changedTags,
      remote: false,
    });
    return {
      generation: this.currentGeneration,
      changed_tags: changedTags,
    };
  }

  batchSet(page: string, kvs: KV[]): Promise<MutationResult> {
    const finalBatch: KV[] = [];
    const tags = new Set<string>();
    for (const { key, value } of kvs) {
      tags.add(String(key[0]));
      finalBatch.push(
        {
          key: [KV_INDEX_KEY, ...key, page],
          value,
        },
        {
          // Reverse key storage for quick deletions
          key: [KV_PAGE_KEY, page, ...key],
          value: true,
        },
      );
    }
    return this.writeInvalidating(tags, () => this.ds.batchSet(finalBatch));
  }

  batchDelete(page: string, keys: KvKey[]): Promise<MutationResult> {
    const finalBatch: KvKey[] = [];
    const tags = new Set<string>();
    for (const key of keys) {
      tags.add(String(key[0]));
      finalBatch.push([KV_INDEX_KEY, ...key, page]);
    }
    return this.writeInvalidating(tags, () => this.ds.batchDelete(finalBatch));
  }

  async replacePage(
    page: string,
    entries: IndexEntry[],
  ): Promise<MutationResult> {
    const existingKeys: KvKey[] = [];
    const tags = new Set<string>();
    for await (const { key } of this.ds.query({
      prefix: [KV_PAGE_KEY, page],
    })) {
      existingKeys.push(key);
      existingKeys.push([KV_INDEX_KEY, ...key.slice(2), page]);
      tags.add(String(key[2]));
    }

    const newBatch: KV[] = [];
    for (const entry of entries) {
      if (!entry.object?.tag) continue;
      const refKey = cleanRefKey(entry.object.ref ?? page, page);
      for (const tag of new Set(entry.indexed_tags)) {
        tags.add(tag);
        newBatch.push(
          { key: [KV_INDEX_KEY, tag, refKey, page], value: entry.object },
          { key: [KV_PAGE_KEY, page, tag, refKey], value: true },
        );
      }
    }

    return this.writeInvalidating(tags, async () => {
      if (existingKeys.length > 0) {
        await this.ds.batchDelete(existingKeys);
      }
      if (newBatch.length > 0) {
        await this.ds.batchSet(newBatch);
      }
    });
  }

  upsertPageObjects(
    page: string,
    entries: IndexEntry[],
  ): Promise<MutationResult> {
    const finalBatch: KV[] = [];
    const tags = new Set<string>();
    for (const entry of entries) {
      if (!entry.object?.tag) continue;
      const refKey = cleanRefKey(entry.object.ref ?? page, page);
      for (const tag of new Set(entry.indexed_tags)) {
        tags.add(tag);
        finalBatch.push(
          { key: [KV_INDEX_KEY, tag, refKey, page], value: entry.object },
          { key: [KV_PAGE_KEY, page, tag, refKey], value: true },
        );
      }
    }
    return this.writeInvalidating(tags, () => this.ds.batchSet(finalBatch));
  }

  async clearPage(page: string): Promise<MutationResult> {
    const allKeys: KvKey[] = [];
    const tags = new Set<string>();
    for await (const { key } of this.ds.query({
      prefix: [KV_PAGE_KEY, page],
    })) {
      allKeys.push(key);
      allKeys.push([KV_INDEX_KEY, ...key.slice(2), page]);
      tags.add(String(key[2]));
    }
    return this.writeInvalidating(tags, () => this.ds.batchDelete(allKeys));
  }

  async deleteObject(
    page: string,
    tag: string,
    ref: string,
  ): Promise<MutationResult> {
    const refKey = cleanRefKey(ref, page);
    const existing = await this.ds.get([KV_INDEX_KEY, tag, refKey, page]);
    const tagsToRemove = new Set<string>([tag]);
    // Deleting by root tag deletes the whole canonical object and its secondary tags,
    // matching `IndexEngine::delete_object`.
    if (existing && existing.tag === tag && Array.isArray(existing.tags)) {
      for (const t of existing.tags) {
        if (typeof t === "string") tagsToRemove.add(t);
      }
    }
    const keysToDelete: KvKey[] = [];
    for (const t of tagsToRemove) {
      keysToDelete.push([KV_INDEX_KEY, t, refKey, page]);
      keysToDelete.push([KV_PAGE_KEY, page, t, refKey]);
    }
    return this.writeInvalidating(tagsToRemove, () =>
      this.ds.batchDelete(keysToDelete),
    );
  }

  async getByRef(
    page: string,
    tag: string,
    ref: string,
  ): Promise<ObjectValue | undefined> {
    const val = await this.ds.get([
      KV_INDEX_KEY,
      tag,
      cleanRefKey(ref, page),
      page,
    ]);
    return val === null || val === undefined ? undefined : structuredClone(val);
  }

  async hydrateLocators(locators: DocLocator[]): Promise<ObjectValue[]> {
    if (locators.length === 0) return [];
    const keys: KvKey[] = locators.map((loc) => [
      KV_INDEX_KEY,
      loc.tag,
      cleanRefKey(loc.ref, loc.page),
      loc.page,
    ]);
    const vals = await this.ds.batchGet(keys);
    const out: ObjectValue[] = [];
    for (const val of vals) {
      if (val !== null && val !== undefined) {
        out.push(structuredClone(val));
      }
    }
    return out;
  }

  async clearAll(): Promise<void> {
    this.scans.clear();
    const allKeys: KvKey[] = [];
    for await (const { key } of this.ds.query({ prefix: [KV_INDEX_KEY] })) {
      allKeys.push(key);
    }
    for await (const { key } of this.ds.query({ prefix: [KV_PAGE_KEY] })) {
      allKeys.push(key);
    }
    const deleteChunkSize = 500;
    for (let i = 0; i < allKeys.length; i += deleteChunkSize) {
      await this.ds.batchDelete(allKeys.slice(i, i + deleteChunkSize));
    }
    console.log("Deleted", allKeys.length, "keys from the index");
    this.currentGeneration += 1;
    this.emitChanged({
      generation: this.currentGeneration,
      changedTags: [],
      remote: false,
      fullReload: true,
    });
  }

  countTag(tag: string): Promise<number> {
    return this.ds.kv.countQuery({ prefix: [KV_INDEX_KEY, tag] });
  }

  async tagNames(): Promise<string[]> {
    const names = new Set<string>();
    for await (const entry of this.ds.query({
      prefix: [KV_INDEX_KEY, "tag"],
    })) {
      const value = entry.value as
        | { tag?: unknown; name?: unknown }
        | undefined;
      if (value && value.tag === "tag" && typeof value.name === "string") {
        names.add(value.name);
      }
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  onChanged(listener: (event: IndexChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChanged(event: IndexChangeEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private async collectCandidates(pred: Predicate): Promise<KvCandidate[]> {
    const scanTag = extractScanTag(pred);
    if (scanTag) {
      const out: KvCandidate[] = [];
      let docId = 0;
      for await (const { key, value } of this.scans.rows(scanTag)) {
        if (!value || typeof value !== "object") continue;
        const page = String(key[key.length - 1]);
        const refKey = String(key[2]);
        const rootTag = String(value.tag ?? scanTag);
        out.push({
          docId: docId++,
          page,
          rootTag,
          ref: String(value.ref ?? refKey),
          refKey,
          object: value,
          indexedTags: new Set([scanTag]),
        });
      }
      return out;
    }

    const byCanonical = new Map<string, KvCandidate>();
    let docId = 0;
    for await (const { key, value } of this.ds.query({
      prefix: [KV_INDEX_KEY],
    })) {
      if (!value || typeof value !== "object") continue;
      const idxTag = String(key[1]);
      const refKey = String(key[2]);
      const page = String(key[key.length - 1]);
      const rootTag = String(value.tag ?? idxTag);
      const canon = `${page}\0${rootTag}\0${refKey}`;
      let existing = byCanonical.get(canon);
      if (!existing) {
        existing = {
          docId: docId++,
          page,
          rootTag,
          ref: String(value.ref ?? refKey),
          refKey,
          object: value,
          indexedTags: new Set([idxTag]),
        };
        byCanonical.set(canon, existing);
      } else {
        existing.indexedTags!.add(idxTag);
      }
    }
    return [...byCanonical.values()];
  }

  private async executeSingle(query: SingleQuery): Promise<QueryResponse> {
    if (query.count_only && query.pred.kind === "tag") {
      return {
        kind: "count",
        count: await this.countTag(query.pred.tag),
        overflow_candidates: [],
      };
    }

    const strictErrors = query.strict_errors ?? false;
    const candidates = await this.collectCandidates(query.pred);
    const matched: KvCandidate[] = [];

    try {
      for (const cand of candidates) {
        if (evalPredicateOnCandidate(query.pred, cand, strictErrors)) {
          matched.push(cand);
        }
      }
    } catch (err) {
      if (err instanceof StrictPredicateBailout) {
        return {
          kind: "error_bailout",
          offending: err.offending,
          reason: err.reason,
        };
      }
      throw err;
    }

    if (query.count_only) {
      return {
        kind: "count",
        count: matched.length,
        overflow_candidates: [],
      };
    }

    if (query.group_by) {
      return this.executeGrouped(query, matched, strictErrors);
    }

    if (strictErrors) {
      try {
        if (query.order_by) {
          for (const spec of query.order_by) {
            for (const cand of matched) {
              assertValidDottedParent(cand, spec.field);
            }
          }
        }
        if (query.project) {
          for (const pf of query.project) {
            for (const cand of matched) {
              assertValidDottedParent(cand, pf.field);
            }
          }
        }
      } catch (err) {
        if (err instanceof StrictPredicateBailout) {
          return {
            kind: "error_bailout",
            offending: err.offending,
            reason: err.reason,
          };
        }
        throw err;
      }
    }

    if (query.order_by && query.order_by.length > 0) {
      matched.sort((a, b) => {
        for (const spec of query.order_by!) {
          const nullsFirst = spec.nulls_first ?? Boolean(spec.desc);
          const va = getFieldValue(a.object, a.page, spec.field);
          const vb = getFieldValue(b.object, b.page, spec.field);
          const cmp = compareScalarForSort(
            va,
            vb,
            nullsFirst,
            Boolean(spec.desc),
          );
          if (cmp !== 0) return cmp;
        }
        return 0;
      });
    }

    if (query.project) {
      let rows = matched.map((cand) => {
        const row: Record<string, any> = {};
        for (const pf of query.project!) {
          const val = getFieldValue(cand.object, cand.page, pf.field);
          row[pf.alias] = val === undefined ? null : val;
        }
        return row;
      });
      if (query.distinct) {
        const seen = new Set<string>();
        rows = rows.filter((r) => {
          const k = JSON.stringify(r);
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      }
      const totalMatched = rows.length;
      return {
        kind: "projected",
        total_matched: totalMatched,
        rows: sliceItems(rows, query.offset ?? 0, query.limit),
        overflow_candidates: [],
      };
    }

    const totalMatched = matched.length;
    const sliced = sliceItems(matched, query.offset ?? 0, query.limit);
    return {
      kind: "locators",
      total_matched: totalMatched,
      docs: sliced.map(toLocator),
      overflow_candidates: [],
    };
  }

  private executeGrouped(
    query: SingleQuery,
    matched: KvCandidate[],
    strictErrors: boolean,
  ): QueryResponse {
    if (matched.length === 0) {
      return { kind: "groups", groups: [] };
    }
    const groupFields = query.group_by ?? [];
    const aggs = query.aggregates ?? [];
    if (strictErrors) {
      try {
        for (const gf of groupFields) {
          for (const cand of matched) {
            assertValidDottedParent(cand, gf);
          }
        }
        for (const agg of aggs) {
          if (agg.field) {
            for (const cand of matched) {
              assertValidDottedParent(cand, agg.field);
            }
          }
        }
      } catch (err) {
        if (err instanceof StrictPredicateBailout) {
          return {
            kind: "error_bailout",
            offending: err.offending,
            reason: err.reason,
          };
        }
        throw err;
      }
    }
    const groups = new Map<
      string,
      { keyParts: unknown[]; docs: KvCandidate[] }
    >();

    for (const cand of matched) {
      const keyParts = groupFields.map((gf) => {
        const v = getFieldValue(cand.object, cand.page, gf);
        return v === undefined ? null : v;
      });
      const mapKey = JSON.stringify(keyParts);
      let g = groups.get(mapKey);
      if (!g) {
        g = { keyParts, docs: [] };
        groups.set(mapKey, g);
      }
      g.docs.push(cand);
    }

    let rows: { row: Record<string, any>; rep: KvCandidate }[] = [];
    try {
      for (const { keyParts, docs } of groups.values()) {
        const row: Record<string, any> = {};
        if (groupFields.length === 0) {
          row.key = null;
        } else if (groupFields.length === 1) {
          row.key = keyParts[0];
          row[groupFields[0]] = keyParts[0];
        } else {
          const keyObj: Record<string, any> = {};
          for (let i = 0; i < groupFields.length; i++) {
            keyObj[groupFields[i]] = keyParts[i];
            row[groupFields[i]] = keyParts[i];
          }
          row.key = keyObj;
        }
        for (const agg of aggs) {
          row[agg.alias] = computeAggregateValue(agg.op, agg.field, docs);
        }
        if (query.having && query.having.length > 0) {
          if (!evalHavingClause(query.having, row, docs[0], strictErrors)) {
            continue;
          }
        }
        rows.push({ row, rep: docs[0] });
      }
    } catch (err) {
      if (err instanceof StrictPredicateBailout) {
        return {
          kind: "error_bailout",
          offending: err.offending,
          reason: err.reason,
        };
      }
      throw err;
    }

    if (query.project) {
      rows = rows.map(({ row, rep }) => {
        const proj: Record<string, any> = {};
        for (const pf of query.project!) {
          proj[pf.alias] = row[pf.field] ?? null;
        }
        return { row: proj, rep };
      });
    }

    if (query.order_by && query.order_by.length > 0) {
      rows.sort((a, b) => {
        for (const spec of query.order_by!) {
          const nullsFirst = spec.nulls_first ?? Boolean(spec.desc);
          const cmp = compareScalarForSort(
            a.row[spec.field],
            b.row[spec.field],
            nullsFirst,
            Boolean(spec.desc),
          );
          if (cmp !== 0) return cmp;
        }
        return 0;
      });
    }

    let out = rows.map((r) => r.row);
    if (query.distinct) {
      const seen = new Set<string>();
      out = out.filter((r) => {
        const k = JSON.stringify(r);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    }

    return {
      kind: "groups",
      groups: sliceItems(out, query.offset ?? 0, query.limit),
    };
  }

  private async executeJoin(query: JoinQuery): Promise<QueryResponse> {
    const n = query.sources.length;
    if (n === 0) {
      return {
        kind: "join_pairs",
        total_matched: 0,
        tuples: [],
        overflow_candidates: [],
      };
    }

    const sourceDocs: KvCandidate[][] = [];
    for (const src of query.sources) {
      const candidates = await this.collectCandidates(src.pred);
      const filtered = candidates.filter((c) =>
        evalPredicateOnCandidate(src.pred, c, false),
      );
      if (filtered.length === 0) {
        return {
          kind: "join_pairs",
          total_matched: 0,
          tuples: [],
          overflow_candidates: [],
        };
      }
      sourceDocs.push(filtered);
    }

    let tuples: KvCandidate[][] = sourceDocs[0].map((c) => [c]);
    for (let srcIdx = 1; srcIdx < n; srcIdx++) {
      const activeEdges = query.edges.filter(
        (e) =>
          (e.left_source === srcIdx && e.right_source <= srcIdx) ||
          (e.right_source === srcIdx && e.left_source <= srcIdx),
      );
      const nextTuples: KvCandidate[][] = [];
      for (const prefix of tuples) {
        for (const cand of sourceDocs[srcIdx]) {
          const full = [...prefix, cand];
          const passes = activeEdges.every((e) =>
            checkJoinEdge(e, full[e.left_source], full[e.right_source]),
          );
          if (passes) nextTuples.push(full);
        }
      }
      tuples = nextTuples;
    }

    const selfEdges = query.edges.filter(
      (e) => e.left_source === 0 && e.right_source === 0,
    );
    if (selfEdges.length > 0) {
      tuples = tuples.filter((t) =>
        selfEdges.every((e) => checkJoinEdge(e, t[0], t[0])),
      );
    }

    if (query.order_by && query.order_by.length > 0) {
      const sourceIndex = new Map<string, number>();
      query.sources.forEach((s, i) => sourceIndex.set(s.alias, i));
      const resolveTupleVal = (
        tuple: KvCandidate[],
        fieldSpec: OrderBySpec,
      ): unknown => {
        const dot = fieldSpec.field.indexOf(".");
        if (dot <= 0) return null;
        const alias = fieldSpec.field.slice(0, dot);
        const field = fieldSpec.field.slice(dot + 1);
        const idx = sourceIndex.get(alias);
        if (idx === undefined) return null;
        return getFieldValue(tuple[idx].object, tuple[idx].page, field);
      };
      tuples.sort((a, b) => {
        for (const spec of query.order_by!) {
          const nullsFirst = spec.nulls_first ?? Boolean(spec.desc);
          const cmp = compareScalarForSort(
            resolveTupleVal(a, spec),
            resolveTupleVal(b, spec),
            nullsFirst,
            Boolean(spec.desc),
          );
          if (cmp !== 0) return cmp;
        }
        return 0;
      });
    }

    const totalMatched = tuples.length;
    const sliced = sliceItems(tuples, query.offset ?? 0, query.limit);
    return {
      kind: "join_pairs",
      total_matched: totalMatched,
      tuples: sliced.map((t) => t.map(toLocator)),
      overflow_candidates: [],
    };
  }

  execute(plan: QueryPlan, _opts?: ExecuteOptions): Promise<QueryResponse> {
    if (plan.kind === "single") {
      return this.executeSingle(plan);
    }
    return this.executeJoin(plan);
  }
}
