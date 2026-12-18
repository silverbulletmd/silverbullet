import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import { relationToLink } from "../../../plugs/index/link.ts";
import fieldPolicy from "../../../server-index/field_policy.json";
import type { Config } from "../../config.ts";
import type { LuaExpression } from "../../space_lua/ast.ts";
import type {
  LuaGroupByEntry,
  LuaOrderBy,
  LuaQueryCollection,
} from "../../space_lua/query_collection.ts";
import { jsToLuaValue, LuaTable } from "../../space_lua/runtime.ts";
import type { PlanNoteReason, PlanTrace } from "./plan_notes.ts";
import type {
  IndexTransport,
  JoinQuery,
  Predicate,
  SingleQuery,
} from "./query_plan.ts";

/** Pure data: which objects an index collection holds. */
export type IndexSourceSpec =
  | {
      kind: "all";
    }
  | {
      kind: "tag";
      tag: string;
      /**
       * Set at plan time when the engine found no task, item or paragraph
       * carrying the tag: then every row stores `name`/`text` as columns.
       */
      proseStored?: boolean;
    }
  | {
      kind: "root_tag";
      rootTag: string;
      tag?: string;
    }
  | {
      kind: "content_pages";
      tag?: string;
    }
  | {
      kind: "library_pages";
      tag?: string;
    }
  | {
      kind: "sub_pages";
      page: string;
    }
  | {
      kind: "relations";
      relationKind?: string;
    }
  | {
      kind: "links";
    }
  | {
      kind: "tag_records";
    }
  | {
      kind: "data";
      tag?: string;
      rootTags?: string[];
    };

/**
 * How a collection returns its rows: "lua" gives each the tag's metatable;
 * "raw" returns the stored objects as plain values, so no `__index` can
 * shadow a stored field and every field may push.
 */
export type IndexRows = "lua" | "raw";

export type IndexQueryCollection = LuaQueryCollection & {
  readonly indexSource: IndexSourceSpec;
  readonly transport: IndexTransport;
  readonly config: Config;
  readonly rows: IndexRows;
};

/**
 * A source ready to plan: its spec (prepared against the engine), how its
 * rows are shaped, and for `index.data()` the data root tags read from the
 * index.
 */
export type PreparedSource = {
  spec: IndexSourceSpec;
  rows: IndexRows;
  dataRootTags?: string[];
};

/** What the planner reads besides the query and its sources. */
export type PlanContext = {
  /**
   * The transport's `pushdown` capability: without it the engine reads only
   * the source and every clause runs in Lua.
   */
  pushdown: boolean;
  config: Config;
  /** Records why parts stay in Lua; no-op by default. */
  trace?: PlanTrace;
};

export type MultiKeyProjectionInfo = {
  aliases: string[];
  keyNames: string[];
  rustFields: string[];
};

export type ResidualPlan = {
  where?: LuaExpression;
  orderBy?: LuaOrderBy[];
  groupBy?: LuaGroupByEntry[];
  having?: LuaExpression;
  select?: LuaExpression;
  limit?: number;
  offset?: number;
  distinct: boolean;
  isEmpty: boolean;
  scalarProjectAlias?: string;
  multiKeyProjection?: MultiKeyProjectionInfo;
};

export type SinglePlan = {
  plan: SingleQuery;
  residual: ResidualPlan;
};

export type JoinPlan = {
  plan: JoinQuery;
  residual: ResidualPlan;
};

export type SourceFieldPolicy = {
  source: IndexSourceSpec;
  hasMetatable: boolean;
  allowProseFields: boolean;
  allowRelationPayloadFields: boolean;
  allowPageField: boolean;
  /** Records why fields stay in Lua (a no-op outside `index.explainQuery`). */
  trace: PlanTrace;
};

const MAX_NESTED_DEPTH = 3;

// Field policy shared with the Rust engine (`server-index/field_policy.json`).
// `payloadOnly.engineOnly` (`ref`) is engine-side only: the planner pushes `ref` down.
const ALWAYS_PAYLOAD_ONLY = new Set<string>(fieldPolicy.payloadOnly.always);

export const PROSE_ROOT_TAGS = new Set<string>(
  fieldPolicy.payloadOnly.proseRootTags,
);

const PROSE_FIELDS = new Set<string>(fieldPolicy.payloadOnly.proseFields);

const RELATION_PAYLOAD_FIELDS = new Set<string>(
  fieldPolicy.payloadOnly.relationFields,
);

// Only `ref` and `tag` are guaranteed own properties across every indexed object;
// `page` objects omit `.page` and untagged objects omit `.tags`, so those must
// stay residual when a tag metatable may implement `__index`.
const METATABLE_SAFE_FIELDS = new Set(["ref", "tag"]);

export const NON_ARRAY_BUILTIN_FIELDS = new Set(["page", "tag", "ref"]);

export const NUMERIC_BUILTIN_FIELDS = new Set([
  "lastModified",
  "created",
  "size",
  "pos",
  "level",
]);

export function isIndexQueryCollection(
  val: unknown,
): val is IndexQueryCollection {
  return (
    typeof val === "object" &&
    val !== null &&
    !(val instanceof LuaTable) &&
    "indexSource" in val &&
    typeof (val as { indexSource?: unknown }).indexSource === "object" &&
    (val as { indexSource?: unknown }).indexSource !== null &&
    "transport" in val &&
    typeof (val as { transport?: unknown }).transport === "object" &&
    (val as { transport?: unknown }).transport !== null &&
    "query" in val &&
    typeof (val as { query?: unknown }).query === "function"
  );
}

/**
 * Whether the source reshapes its rows after reading them (`links` projects
 * relations, dropping malformed ones), so nothing but the source pushes.
 */
export function reshapesRows(source: IndexSourceSpec): boolean {
  return source.kind === "links";
}

/** Build the base Rust `Predicate` representing an `IndexSourceSpec`. */
export function buildSourcePredicate(
  source: IndexSourceSpec,
  resolvedDataRootTags?: string[],
): Predicate {
  switch (source.kind) {
    case "all":
      return { kind: "all" };
    case "tag":
      return { kind: "tag", tag: source.tag };
    case "root_tag":
      return source.tag
        ? {
            kind: "and",
            preds: [
              { kind: "tag", tag: source.tag },
              { kind: "root_tag", tag: source.rootTag },
            ],
          }
        : { kind: "tag", tag: source.rootTag };
    case "content_pages":
      return source.tag
        ? {
            kind: "and",
            preds: [
              { kind: "tag", tag: source.tag },
              { kind: "root_tag", tag: "page" },
              {
                kind: "not",
                pred: { kind: "prefix", field: "name", prefix: "Library/" },
              },
            ],
          }
        : {
            kind: "and",
            preds: [
              { kind: "tag", tag: "page" },
              {
                kind: "not",
                pred: { kind: "prefix", field: "name", prefix: "Library/" },
              },
            ],
          };
    case "library_pages":
      return source.tag
        ? {
            kind: "and",
            preds: [
              { kind: "tag", tag: source.tag },
              { kind: "root_tag", tag: "page" },
              { kind: "prefix", field: "name", prefix: "Library/" },
            ],
          }
        : {
            kind: "and",
            preds: [
              { kind: "tag", tag: "page" },
              { kind: "prefix", field: "name", prefix: "Library/" },
            ],
          };
    case "sub_pages":
      return {
        kind: "and",
        preds: [
          { kind: "tag", tag: "page" },
          { kind: "prefix", field: "name", prefix: `${source.page}/` },
        ],
      };
    case "relations":
      return source.relationKind
        ? {
            kind: "and",
            preds: [
              { kind: "root_tag", tag: "relation" },
              { kind: "eq", field: "kind", value: source.relationKind },
            ],
          }
        : { kind: "tag", tag: "relation" };
    case "links":
      return {
        kind: "and",
        preds: [
          { kind: "root_tag", tag: "relation" },
          { kind: "ne", field: "kind", value: "co-mention" },
        ],
      };
    case "tag_records":
      return {
        kind: "and",
        preds: [
          { kind: "tag", tag: "tag" },
          { kind: "root_tag", tag: "tag" },
        ],
      };
    case "data": {
      if (source.tag) {
        return {
          kind: "and",
          preds: [
            { kind: "tag", tag: source.tag },
            { kind: "includes", field: "itags", value: "data" },
          ],
        };
      }
      const rootTags = resolvedDataRootTags ?? source.rootTags;
      if (rootTags && rootTags.length > 0) {
        const rootPreds: Predicate[] = rootTags.map((rt) => ({
          kind: "and",
          preds: [
            { kind: "tag", tag: rt },
            { kind: "root_tag", tag: rt },
          ],
        }));
        const rootPred: Predicate =
          rootPreds.length === 1
            ? rootPreds[0]
            : { kind: "or", preds: rootPreds };
        return {
          kind: "and",
          preds: [
            rootPred,
            { kind: "includes", field: "itags", value: "data" },
          ],
        };
      }
      return { kind: "includes", field: "itags", value: "data" };
    }
  }
}

export function getCollectionMetatableTag(
  source: IndexSourceSpec,
  obj?: ObjectValue,
): string | undefined {
  switch (source.kind) {
    case "all":
      return obj?.tag;
    case "tag":
      return source.tag;
    case "root_tag":
      return source.tag ?? source.rootTag;
    case "content_pages":
    case "library_pages":
      return source.tag ?? "page";
    case "sub_pages":
      return "page";
    case "relations":
    case "links":
      return "relation";
    case "tag_records":
      return "tag";
    case "data":
      return source.tag ?? obj?.tag;
  }
}

export function enrichIndexObject(
  obj: ObjectValue,
  source: IndexSourceSpec,
  rows: IndexRows,
  config: Config,
): any {
  const projected = source.kind === "links" ? relationToLink(obj) : obj;
  if (projected === undefined) return undefined;
  if (rows === "raw") return projected;

  const mtTag = getCollectionMetatableTag(source, obj);
  const mt = mtTag
    ? config.get<LuaTable | undefined>(["tags", mtTag, "metatable"], undefined)
    : undefined;
  if (!mt) {
    return projected;
  }
  const luaVal = jsToLuaValue(projected);
  if (luaVal instanceof LuaTable) {
    luaVal.metatable = mt;
  }
  return luaVal;
}

function sourceHasMetatable(source: IndexSourceSpec, config: Config): boolean {
  const tagsConfig = config.get<Record<string, any>>("tags", {});
  if (!tagsConfig || typeof tagsConfig !== "object") return false;

  const hasMt = (tag: string | undefined): boolean =>
    Boolean(
      tag && config.get(["tags", tag, "metatable"], undefined) !== undefined,
    );

  switch (source.kind) {
    case "all":
      return Object.values(tagsConfig).some(
        (entry) => entry && entry.metatable !== undefined,
      );
    case "tag":
      return hasMt(source.tag);
    case "root_tag":
      return hasMt(source.tag) || hasMt(source.rootTag);
    case "content_pages":
    case "library_pages":
      return hasMt(source.tag) || hasMt("page");
    case "sub_pages":
      return hasMt("page");
    case "relations":
      return hasMt("relation");
    case "links":
      return hasMt("relation") || hasMt("link");
    case "tag_records":
      return hasMt("tag");
    case "data": {
      if (hasMt(source.tag) || hasMt("data")) return true;
      if (source.rootTags) {
        return source.rootTags.some((rt) => hasMt(rt));
      }
      return Object.values(tagsConfig).some(
        (entry) => entry && entry.metatable !== undefined,
      );
    }
  }
}

function canPushProseFields(source: IndexSourceSpec): boolean {
  switch (source.kind) {
    case "content_pages":
    case "library_pages":
    case "sub_pages":
    case "relations":
    case "tag_records":
      return true;
    case "root_tag":
      return !PROSE_ROOT_TAGS.has(source.rootTag);
    case "data":
      return (
        !source.tag &&
        (!source.rootTags ||
          source.rootTags.every((rt) => !PROSE_ROOT_TAGS.has(rt)))
      );
    case "tag":
      return source.proseStored === true;
    case "all":
    case "links":
      return false;
  }
}

function canPushRelationPayloadFields(source: IndexSourceSpec): boolean {
  switch (source.kind) {
    case "content_pages":
    case "library_pages":
    case "sub_pages":
    case "tag_records":
      return true;
    case "root_tag":
      return source.rootTag !== "relation";
    case "data":
      return !source.tag && !source.rootTags?.includes("relation");
    case "all":
    case "tag":
    case "relations":
    case "links":
      return false;
  }
}

function canPushPageField(source: IndexSourceSpec): boolean {
  return source.kind !== "links";
}

export function isGuaranteedStringField(
  source: IndexSourceSpec,
  field: string,
): boolean {
  if (field === "ref" || field === "tag") return true;
  if (field === "page") {
    switch (source.kind) {
      case "relations":
      case "tag_records":
        return true;
      case "root_tag":
        return source.rootTag !== "page";
      case "data":
        return !source.tag && !source.rootTags?.includes("page");
      case "all":
      case "tag":
      case "content_pages":
      case "library_pages":
      case "sub_pages":
      case "links":
        return false;
    }
  }
  if (field === "name") {
    return (
      source.kind === "content_pages" ||
      source.kind === "library_pages" ||
      source.kind === "sub_pages" ||
      source.kind === "tag_records" ||
      (source.kind === "root_tag" && source.rootTag === "page")
    );
  }
  return false;
}

export function buildFieldPolicy(
  source: IndexSourceSpec,
  rows: IndexRows,
  config: Config,
  trace: PlanTrace,
): SourceFieldPolicy {
  return {
    source,
    hasMetatable: rows === "lua" && sourceHasMetatable(source, config),
    allowProseFields: canPushProseFields(source),
    allowRelationPayloadFields: canPushRelationPayloadFields(source),
    allowPageField: canPushPageField(source),
    trace,
  };
}

/** Why the index engine can't read `field` for this source, or `undefined` if it can. */
export function fieldBlocker(
  policy: SourceFieldPolicy,
  field: string,
): PlanNoteReason | undefined {
  if (reshapesRows(policy.source)) {
    return "no_pushdown_for_source";
  }
  if (policy.hasMetatable && !METATABLE_SAFE_FIELDS.has(field)) {
    return "metatable_field";
  }

  const segments = field.split(".");
  if (segments.length === 0 || segments.length > MAX_NESTED_DEPTH) {
    return "nested_too_deep";
  }
  const root = segments[0];
  if (ALWAYS_PAYLOAD_ONLY.has(root)) return "prose_field";
  if (root === "page" && !policy.allowPageField) return "page_field";
  if (PROSE_FIELDS.has(root) && !policy.allowProseFields) return "prose_field";
  if (RELATION_PAYLOAD_FIELDS.has(root) && !policy.allowRelationPayloadFields) {
    return "relation_payload_field";
  }
  return undefined;
}

export function isPushableField(
  policy: SourceFieldPolicy,
  field: string,
): boolean {
  return fieldBlocker(policy, field) === undefined;
}

/** Why `expr` (whose field path is `field`, if any) isn't a pushable field. */
export function fieldReason(
  expr: LuaExpression,
  field: string | null,
  policy: SourceFieldPolicy,
): PlanNoteReason {
  if (field) return fieldBlocker(policy, field) ?? "not_a_field";
  const e = unwrapParens(expr);
  return e.type === "FunctionCall" ||
    e.type === "FilteredCall" ||
    e.type === "AggregateCall"
    ? "function_call"
    : "not_a_field";
}

/** Whether `expr`, parentheses aside, is the variable `name`. */
export function isVariableNamed(expr: LuaExpression, name: string): boolean {
  const e = unwrapParens(expr);
  return e.type === "Variable" && e.name === name;
}

export function unwrapParens(expr: LuaExpression): LuaExpression {
  let cur = expr;
  while (cur.type === "Parenthesized") {
    cur = cur.expression;
  }
  return cur;
}
