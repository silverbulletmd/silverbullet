import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";

export type RangeBound = {
  value: unknown;
  inclusive?: boolean;
};

export type Predicate =
  | { kind: "all" }
  | { kind: "tag"; tag: string }
  | { kind: "root_tag"; tag: string }
  | { kind: "eq"; field: string; value: unknown }
  | { kind: "ne"; field: string; value: unknown }
  | { kind: "includes"; field: string; value: unknown }
  | { kind: "truthy"; field: string }
  | { kind: "falsy"; field: string }
  | { kind: "prefix"; field: string; prefix: string }
  | { kind: "range"; field: string; min?: RangeBound; max?: RangeBound }
  | { kind: "and"; preds: Predicate[] }
  | { kind: "or"; preds: Predicate[] }
  | { kind: "not"; pred: Predicate };

export type OrderBySpec = {
  field: string;
  desc?: boolean;
  nulls_first?: boolean | null;
};

export type AggregateOp = "count" | "sum" | "min" | "max" | "avg";

export type AggregateSelect = {
  alias: string;
  op: AggregateOp;
  field?: string | null;
};

export type CompareOp = "eq" | "ne" | "lt" | "le" | "gt" | "ge";

export type HavingPredicate = {
  alias: string;
  op: CompareOp;
  value: unknown;
};

export type ProjectField = {
  alias: string;
  field: string;
};

export type SingleQuery = {
  pred: Predicate;
  order_by?: OrderBySpec[];
  limit?: number | null;
  offset?: number;
  distinct?: boolean;
  group_by?: string[] | null;
  aggregates?: AggregateSelect[] | null;
  having?: HavingPredicate[] | null;
  project?: ProjectField[] | null;
  count_only?: boolean;
  /** A projection may stop when this page is full. */
  omit_total?: boolean;
  strict_errors?: boolean;
};

export type JoinSource = {
  alias: string;
  pred: Predicate;
};

export type JoinMode =
  | "eq"
  | "left_includes_right"
  | "right_includes_left"
  | "left_prefix_right";

export type JoinEdge = {
  left_source: number;
  left_field: string;
  right_source: number;
  right_field: string;
  mode: JoinMode;
};

export type JoinQuery = {
  distinct_limit?: number;
  omit_total?: boolean;
  sources: JoinSource[];
  edges: JoinEdge[];
  project?: ProjectField[];
  order_by?: OrderBySpec[];
  limit?: number | null;
  offset?: number;
};

export type QueryPlan =
  | ({ kind: "single" } & SingleQuery)
  | ({ kind: "join" } & JoinQuery);

export type DocLocator = {
  doc_id: number;
  page: string;
  tag: string;
  ref: string;
};

export type IndexEntry<T = any> = {
  object: ObjectValue<T>;
  indexed_tags: string[];
};

/**
 * One write to the index; the JSON form is the WAL record and the wire
 * command (`Mutation` in the Rust engine).
 */
export type Mutation =
  | { op: "replace_page"; page: string; entries: IndexEntry[] }
  | { op: "upsert_page_objects"; page: string; entries: IndexEntry[] }
  | { op: "clear_page"; page: string }
  | { op: "delete_object"; page: string; tag: string; ref: string };

export type MutationResult = {
  generation: number;
  changed_tags: string[];
};

export type QueryResponse =
  | {
      kind: "count";
      count: number;
      overflow_candidates: DocLocator[];
    }
  | {
      kind: "groups";
      groups: Record<string, any>[];
    }
  | {
      kind: "projected";
      total_matched?: number;
      rows: Record<string, any>[];
      overflow_candidates: DocLocator[];
    }
  | {
      kind: "locators";
      total_matched: number;
      docs: DocLocator[];
      overflow_candidates: DocLocator[];
    }
  | {
      kind: "join_pairs";
      total_matched?: number;
      tuples: DocLocator[][];
      overflow_candidates: DocLocator[][];
    }
  | {
      kind: "error_bailout";
      offending: DocLocator;
      reason: string;
    }
  | {
      kind: "overflow_bailout";
      docs: DocLocator[];
    };

export type IndexChangeEvent = {
  generation: number;
  changedTags: string[];
  remote: boolean;
  /**
   * The engine's whole state was replaced (reload, wipe, rebuild):
   * `changedTags` is incomplete, so treat every tag as changed.
   */
  fullReload?: boolean;
};

export type IndexTransport = {
  /**
   * Whether `execute` runs the whole plan. False when it evaluates only the
   * source predicates `buildSourcePredicate` emits (the KV fallback): the
   * planner then keeps every clause in Lua.
   */
  readonly pushdown: boolean;
  init(): Promise<void>;
  close(): Promise<void>;
  isAvailable(): Promise<boolean>;
  hasFullIndexCompleted(): Promise<boolean>;
  markFullIndexComplete(): Promise<void>;
  markFullIndexIncomplete(): Promise<void>;
  markReindexInProgress(): Promise<void>;
  isReindexInProgress(): Promise<boolean>;
  upsertPageObjects(
    page: string,
    entries: IndexEntry[],
  ): Promise<MutationResult>;
  clearPage(page: string): Promise<MutationResult>;
  deleteObject(page: string, tag: string, ref: string): Promise<MutationResult>;
  getByRef(
    page: string,
    tag: string,
    ref: string,
  ): Promise<ObjectValue | undefined>;
  execute(plan: QueryPlan): Promise<QueryResponse>;
  hydrateLocators(locators: DocLocator[]): Promise<ObjectValue[]>;
  clearAll(): Promise<void>;
  countTag(tag: string): Promise<number>;
  tagNames(): Promise<string[]>;
  onChanged(listener: (event: IndexChangeEvent) => void): () => void;
  /** Name of the cross-window lock that serializes global reindex work. */
  getReindexLockName(): string;
  /**
   * Brings this engine up to date with what other windows or runtimes
   * committed to a store it shares with them, without waiting for their
   * change messages. A Wasm engine reads the store's head; the KV engine
   * has no copy of its own, so there is nothing to do.
   */
  catchUp(): Promise<void>;
};

/**
 * The index format generation every transport builds to. Bump it every time a
 * full reindex is needed.
 * 16: slash templates gained displayName, icon, aliases and group
 */
export const DESIRED_INDEX_VERSION = 16;

const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** `String.prototype.toWellFormed`, with a fallback for older engines. */
export function toWellFormed(s: string): string {
  const native = (s as { toWellFormed?: () => string }).toWellFormed;
  return native ? native.call(s) : s.replace(LONE_SURROGATE, "\uFFFD");
}

/**
 * The object with a well-formed `ref`, `tag` and `page`, the fields that
 * key it. The Wasm engine only sees well-formed strings, so a lone
 * surrogate (say, from a `string.sub` that cuts an emoji in half) in a key
 * would otherwise be stored under one string and found under another.
 * Applied before any transport sees the object, so every engine and store
 * keys it the same way; other fields keep the string as written.
 */
export function wellFormedKeys<T extends Record<string, any>>(obj: T): T {
  let out: T | undefined;
  for (const field of ["ref", "tag", "page"] as const) {
    const value = obj[field];
    if (typeof value !== "string") continue;
    const fixed = toWellFormed(value);
    if (fixed !== value) {
      out ??= { ...obj };
      (out as Record<string, unknown>)[field] = fixed;
    }
  }
  return out ?? obj;
}

/** Normalize a ref relative to its owning page to match `IndexEngine::clean_key`. */
export function cleanRefKey(ref: string, page: string): string {
  if (ref.startsWith(`${page}@`)) {
    return ref.substring(page.length + 1);
  }
  return ref;
}
