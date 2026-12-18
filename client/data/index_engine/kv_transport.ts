import type { KV, KvKey } from "@silverbulletmd/silverbullet/type/datastore";
import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import { macrotaskYield } from "../../space_lua/budget.ts";
import type { DataStore } from "../datastore.ts";
import {
  cleanRefKey,
  DESIRED_INDEX_VERSION,
  type DocLocator,
  type IndexChangeEvent,
  type IndexEntry,
  type IndexTransport,
  type MutationResult,
  type Predicate,
  type QueryPlan,
  type QueryResponse,
  toWellFormed,
} from "./query_plan.ts";

export const KV_INDEX_KEY = "idx";
export const KV_PAGE_KEY = "ridx";
export const KV_INDEX_VERSION_KEY: KvKey = ["$indexVersion"];
export const KV_REINDEX_IN_PROGRESS_KEY: KvKey = ["$reindexInProgress"];

type KvCandidate = {
  docId: number;
  page: string;
  rootTag: string;
  ref: string;
  object: ObjectValue;
  indexedTags: Set<string>;
};

function unsupported(what: string): Error {
  return new Error(
    `KvIndexTransport evaluates source predicates only (pushdown: false), not ${what}`,
  );
}

function luaEq(a: unknown, b: unknown): boolean {
  return (a ?? null) === (b ?? null);
}

/**
 * The tags whose rows hold every object `pred` can match, when it pins them
 * down: one tag it requires, or for an `or` the tags of all its branches.
 */
function scanTagsOf(pred: Predicate): string[] | undefined {
  switch (pred.kind) {
    case "tag":
    case "root_tag":
      return [toWellFormed(pred.tag)];
    case "and": {
      for (const kind of ["tag", "root_tag"] as const) {
        const p = pred.preds.find((p) => p.kind === kind);
        if (p) return scanTagsOf(p);
      }
      for (const p of pred.preds) {
        const nested = scanTagsOf(p);
        if (nested) return nested;
      }
      return undefined;
    }
    case "or": {
      const tags = new Set<string>();
      for (const p of pred.preds) {
        const branch = scanTagsOf(p);
        if (!branch) return undefined;
        for (const tag of branch) tags.add(tag);
      }
      return [...tags];
    }
    default:
      return undefined;
  }
}

/**
 * Whether `cand` meets `pred`, which must be one `buildSourcePredicate`
 * emits: the planner keeps every other clause in Lua for this transport.
 */
function matchesSource(pred: Predicate, cand: KvCandidate): boolean {
  switch (pred.kind) {
    case "all":
      return true;
    case "tag": {
      const tag = toWellFormed(pred.tag);
      return (
        cand.indexedTags.has(tag) ||
        cand.object.tag === tag ||
        (Array.isArray(cand.object.tags) && cand.object.tags.includes(tag))
      );
    }
    case "root_tag":
      return cand.rootTag === toWellFormed(pred.tag);
    case "eq":
      return luaEq(cand.object[pred.field], pred.value);
    case "ne":
      return !luaEq(cand.object[pred.field], pred.value);
    case "includes": {
      const val = cand.object[pred.field];
      return Array.isArray(val) && val.some((v) => luaEq(v, pred.value));
    }
    case "prefix": {
      const val = cand.object[pred.field];
      return typeof val === "string" && val.startsWith(pred.prefix);
    }
    case "and":
      return pred.preds.every((p) => matchesSource(p, cand));
    case "or":
      return pred.preds.some((p) => matchesSource(p, cand));
    case "not":
      return !matchesSource(pred.pred, cand);
    default:
      throw unsupported(`a '${pred.kind}' predicate`);
  }
}

function toLocator(cand: KvCandidate): DocLocator {
  return {
    doc_id: cand.docId,
    page: cand.page,
    tag: cand.rootTag,
    ref: cand.ref,
  };
}

/**
 * The fallback index when the Wasm engine can't start, and what tests run by
 * default: objects in the `DataStore`, under `[idx, tag, ref, page]`. Its
 * `execute` only reads the objects a source predicate selects; the planner
 * leaves every other clause to Lua (`pushdown: false`).
 */
export class KvIndexTransport implements IndexTransport {
  readonly pushdown = false;
  private listeners = new Set<(event: IndexChangeEvent) => void>();
  private currentGeneration = 0;

  constructor(
    private readonly ds: DataStore,
    private readonly desiredIndexVersion = DESIRED_INDEX_VERSION,
  ) {}

  async init(): Promise<void> {}

  async close(): Promise<void> {
    this.listeners.clear();
  }

  getReindexLockName(): string {
    return `sb-reindex:${(this.ds.kv as any).dbName ?? "default"}`;
  }

  /** Reads go to the shared KV store, so there is no local copy to refresh. */
  async catchUp(): Promise<void> {}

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

  private async commit(
    tags: Set<string>,
    write: () => Promise<void>,
  ): Promise<MutationResult> {
    await write();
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

  /** Every `ridx` key of a page: one per (tag, ref) the page indexes. */
  private async pageKeys(page: string): Promise<KvKey[]> {
    const keys: KvKey[] = [];
    for await (const { key } of this.ds.query({
      prefix: [KV_PAGE_KEY, page],
    }))
      keys.push(key);
    return keys;
  }

  /**
   * The tags the stored object with this root tag and ref is indexed under.
   * The same ref can belong to an object of another root tag, so each `idx`
   * row is checked.
   */
  private async storedTags(
    page: string,
    refKey: string,
    rootTag: string,
    pageKeys: KvKey[],
  ): Promise<string[]> {
    const tags = pageKeys
      .filter((key) => key[3] === refKey)
      .map((key) => String(key[2]));
    const stored = await this.ds.batchGet(
      tags.map((t) => [KV_INDEX_KEY, t, refKey, page]),
    );
    return tags.filter((_, j) => stored[j]?.tag === rootTag);
  }

  async upsertPageObjects(
    page: string,
    entries: IndexEntry[],
  ): Promise<MutationResult> {
    const finalBatch: KV[] = [];
    const staleKeys: KvKey[] = [];
    const tags = new Set<string>();
    const objects = entries.filter((entry) => entry.object?.tag);
    const refKeys = objects.map((entry) =>
      cleanRefKey(entry.object.ref ?? page, page),
    );
    // Like the engine, an object replaces the one with its root tag and ref:
    // the tags the old one had and the new one lacks are unindexed, and are
    // announced with the new tags and the root tag.
    const olds = await this.ds.batchGet(
      objects.map((entry, i) => [
        KV_INDEX_KEY,
        entry.object.tag,
        refKeys[i],
        page,
      ]),
    );
    let pageKeys: KvKey[] | undefined;
    for (const [i, entry] of objects.entries()) {
      const rootTag = entry.object.tag;
      const refKey = refKeys[i];
      tags.add(rootTag);
      if (olds[i]) {
        pageKeys ??= await this.pageKeys(page);
        const kept = new Set(entry.indexed_tags);
        for (const t of await this.storedTags(
          page,
          refKey,
          rootTag,
          pageKeys,
        )) {
          tags.add(t);
          if (!kept.has(t)) {
            staleKeys.push(
              [KV_INDEX_KEY, t, refKey, page],
              [KV_PAGE_KEY, page, t, refKey],
            );
          }
        }
      }
      for (const tag of new Set(entry.indexed_tags)) {
        tags.add(tag);
        finalBatch.push(
          { key: [KV_INDEX_KEY, tag, refKey, page], value: entry.object },
          { key: [KV_PAGE_KEY, page, tag, refKey], value: true },
        );
      }
    }
    return this.commit(tags, async () => {
      if (staleKeys.length > 0) await this.ds.batchDelete(staleKeys);
      await this.ds.batchSet(finalBatch);
    });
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
    return this.commit(tags, () => this.ds.batchDelete(allKeys));
  }

  async deleteObject(
    page: string,
    tag: string,
    ref: string,
  ): Promise<MutationResult> {
    const refKey = cleanRefKey(ref, page);
    const existing = await this.ds.get([KV_INDEX_KEY, tag, refKey, page]);
    const changed = new Set<string>();
    const tagsToRemove = new Set<string>([tag]);
    if (existing) {
      // A secondary tag's delete changes what root-tag sources naming it
      // (`index.tasks("urgent")`) find, and those listen on the root tag.
      changed.add(tag);
      if (typeof existing.tag === "string") changed.add(existing.tag);
      // Deleting by root tag deletes the whole canonical object, whatever tags
      // it is indexed under (matching `IndexEngine::delete_object`).
      if (existing.tag === tag) {
        const pageKeys = await this.pageKeys(page);
        for (const t of await this.storedTags(page, refKey, tag, pageKeys)) {
          tagsToRemove.add(t);
          changed.add(t);
        }
      }
    }
    const keysToDelete: KvKey[] = [];
    for (const t of tagsToRemove) {
      keysToDelete.push([KV_INDEX_KEY, t, refKey, page]);
      keysToDelete.push([KV_PAGE_KEY, page, t, refKey]);
    }
    return this.commit(changed, () => this.ds.batchDelete(keysToDelete));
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
      await macrotaskYield();
    }
    if (allKeys.length > 0) {
      console.log("Deleted", allKeys.length, "keys from the index");
    }
    this.currentGeneration += 1;
    this.emitChanged({
      generation: this.currentGeneration,
      changedTags: [],
      remote: false,
      fullReload: true,
    });
  }

  countTag(tag: string): Promise<number> {
    return this.ds.kv.countQuery({ prefix: [KV_INDEX_KEY, toWellFormed(tag)] });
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
    const prefixes = scanTagsOf(pred)?.map((tag) => [KV_INDEX_KEY, tag]) ?? [
      [KV_INDEX_KEY],
    ];
    // An object stored under several of the tags is one candidate
    const byCanonical = new Map<string, KvCandidate>();
    for (const prefix of prefixes) {
      await this.collectRows(prefix, byCanonical);
    }
    return [...byCanonical.values()];
  }

  private async collectRows(
    prefix: KvKey,
    byCanonical: Map<string, KvCandidate>,
  ): Promise<void> {
    for await (const { key, value } of this.ds.query({ prefix })) {
      if (!value || typeof value !== "object") continue;
      const idxTag = String(key[1]);
      const refKey = String(key[2]);
      const page = String(key[key.length - 1]);
      const rootTag = String(value.tag ?? idxTag);
      const canon = `${page}\0${rootTag}\0${refKey}`;
      const existing = byCanonical.get(canon);
      if (existing) {
        existing.indexedTags.add(idxTag);
        continue;
      }
      byCanonical.set(canon, {
        docId: byCanonical.size,
        page,
        rootTag,
        ref: String(value.ref ?? refKey),
        object: value,
        indexedTags: new Set([idxTag]),
      });
    }
  }

  async execute(plan: QueryPlan): Promise<QueryResponse> {
    if (plan.kind !== "single") throw unsupported("a join");
    if (plan.group_by || plan.aggregates || plan.having?.length) {
      throw unsupported("grouping");
    }
    if (plan.order_by?.length) throw unsupported("sorting");
    if (plan.project || plan.distinct) throw unsupported("select");

    if (plan.count_only && plan.pred.kind === "tag") {
      return {
        kind: "count",
        count: await this.countTag(plan.pred.tag),
        overflow_candidates: [],
      };
    }
    const matched = (await this.collectCandidates(plan.pred)).filter((cand) =>
      matchesSource(plan.pred, cand),
    );
    if (plan.count_only) {
      return { kind: "count", count: matched.length, overflow_candidates: [] };
    }
    const start = Math.max(0, plan.offset ?? 0);
    const end =
      plan.limit === null || plan.limit === undefined
        ? undefined
        : start + Math.max(0, plan.limit);
    return {
      kind: "locators",
      total_matched: matched.length,
      docs: matched.slice(start, end).map(toLocator),
      overflow_candidates: [],
    };
  }
}
