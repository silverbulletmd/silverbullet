import type { ObjectValue } from "@silverbulletmd/silverbullet/type/index";
import type { QueryCollationConfig } from "../../../plug-api/types/config.ts";
import fieldPolicy from "../../../server-index/field_policy.json";
import { relationToLink } from "../../../plugs/index/link.ts";
import { Config } from "../../config.ts";
import { getAggregateSpec } from "../../space_lua/aggregates.ts";
import type {
  LuaBinaryExpression,
  LuaExpression,
  LuaFunctionCallExpression,
  LuaMemoExpression,
  LuaPropField,
  LuaTableAccessExpression,
  LuaTableConstructor,
  LuaUnaryExpression,
} from "../../space_lua/ast.ts";
import { evalExpression } from "../../space_lua/compiler/compile.ts";
import { isTaggedFloat, untagNumber } from "../../space_lua/numeric.ts";
import type {
  LuaCollectionQuery,
  LuaGroupByEntry,
  LuaOrderBy,
  LuaQueryCollection,
} from "../../space_lua/query_collection.ts";
import {
  jsToLuaValue,
  LuaBuiltinFunction,
  type LuaEnv,
  type LuaStackFrame,
  LuaTable,
  type LuaValue,
  singleResult,
} from "../../space_lua/runtime.ts";
import { stringApi } from "../../space_lua/stdlib/string.ts";
import type { PlanClause, PlanNoteReason, PlanTrace } from "./plan_notes.ts";
import type {
  AggregateOp,
  AggregateSelect,
  CompareOp,
  HavingPredicate,
  IndexTransport,
  JoinEdge,
  JoinMode,
  JoinQuery,
  JoinSource,
  OrderBySpec,
  Predicate,
  ProjectField,
  SingleQuery,
} from "./query_plan.ts";

export type IndexEnricher = (obj: ObjectValue) => any;

export type IndexSourceSpec = (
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
    }
) &
  IndexSourceOptions;

/** Options every index source accepts. */
type IndexSourceOptions = {
  transport?: IndexTransport;
  enricher?: IndexEnricher;
  /**
   * Return stored objects as plain values, without the tag's metatable.
   * No `__index` can then shadow a stored field, so every field may push.
   */
  rawObjects?: boolean;
};

export type IndexQueryCollection = LuaQueryCollection & {
  readonly indexSource: IndexSourceSpec;
  readonly transport?: IndexTransport;
  readonly enricher?: IndexEnricher;
  readonly config?: Config;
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

export type PlannedJoin = {
  plan: JoinQuery;
  residual: ResidualPlan;
};

type PushableLiteral = string | number | boolean | null;

type CompiledPredicate = {
  pred: Predicate;
  canThrow: boolean;
};

type SourceFieldPolicy = {
  source: IndexSourceSpec;
  hasMetatable: boolean;
  allowProseFields: boolean;
  allowRelationPayloadFields: boolean;
  allowPageField: boolean;
  /** Records why fields stay in Lua; absent outside `index.explainQuery`. */
  trace?: PlanTrace;
};

const MAX_NESTED_DEPTH = 3;
const INTERNAL_SCALAR_ALIAS = "__scalar";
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
const NON_ARRAY_BUILTIN_FIELDS = new Set(["page", "tag", "ref"]);
const NUMERIC_BUILTIN_FIELDS = new Set([
  "lastModified",
  "created",
  "size",
  "pos",
  "level",
]);
const NUMERIC_AGGREGATES = new Set<AggregateOp>(["count", "sum", "avg"]);
const SUPPORTED_AGGREGATES = new Set<AggregateOp>([
  "count",
  "sum",
  "min",
  "max",
  "avg",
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
    "query" in val &&
    typeof (val as { query?: unknown }).query === "function"
  );
}

export function getCollectionTransport(
  col: IndexQueryCollection,
): IndexTransport | undefined {
  return col.transport ?? col.indexSource.transport;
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
  config: Config,
  enricher?: IndexEnricher,
): any {
  const projected = source.kind === "links" ? relationToLink(obj) : obj;
  if (projected === undefined) return undefined;

  const effectiveEnricher = enricher ?? source.enricher;
  if (effectiveEnricher) {
    return effectiveEnricher(projected);
  }

  if (source.rawObjects) return projected;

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
  if (source.rawObjects) return false;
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

function isGuaranteedStringField(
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

function buildFieldPolicy(
  source: IndexSourceSpec,
  config: Config,
  trace?: PlanTrace,
): SourceFieldPolicy {
  return {
    source,
    hasMetatable: sourceHasMetatable(source, config),
    allowProseFields: canPushProseFields(source),
    allowRelationPayloadFields: canPushRelationPayloadFields(source),
    allowPageField: canPushPageField(source),
    trace,
  };
}

/** Why the index engine can't read `field` for this source, or `undefined` if it can. */
function fieldBlocker(
  policy: SourceFieldPolicy,
  field: string,
): PlanNoteReason | undefined {
  if (policy.source.kind === "links" || policy.source.enricher) {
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

function isPushableField(policy: SourceFieldPolicy, field: string): boolean {
  return fieldBlocker(policy, field) === undefined;
}

/** Why `expr` (whose field path is `field`, if any) isn't a pushable field. */
function fieldReason(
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

function isConstantExpr(expr: LuaExpression): boolean {
  const e = unwrapParens(expr);
  return (
    e.type === "Nil" ||
    e.type === "Boolean" ||
    e.type === "Number" ||
    e.type === "String" ||
    e.type === "Memo"
  );
}

function unwrapParens(expr: LuaExpression): LuaExpression {
  let cur = expr;
  while (cur.type === "Parenthesized") {
    cur = cur.expression;
  }
  return cur;
}

/**
 * Extract a dotted field path for `sourceVar` (or bare/underscore fields when
 * `sourceVar` is undefined). Returns `null` for non-field expressions, dynamic
 * or numeric table indexing, or unbound identifiers present in `env`.
 */
function extractFieldPath(
  expr: LuaExpression,
  sourceVar: string | undefined,
  env: LuaEnv,
  enforceUnboundScope = true,
): string | null {
  const segments: string[] = [];
  let cur = unwrapParens(expr);

  while (true) {
    if (cur.type === "PropertyAccess") {
      segments.push(cur.property);
      cur = unwrapParens(cur.object);
      continue;
    }
    if (cur.type === "TableAccess") {
      const key = unwrapParens((cur as LuaTableAccessExpression).key);
      if (key.type !== "String" || key.value.includes(".")) {
        return null;
      }
      segments.push(key.value);
      cur = unwrapParens(cur.object);
      continue;
    }
    if (cur.type === "Variable") {
      if (sourceVar !== undefined) {
        if (cur.name !== sourceVar || segments.length === 0) {
          return null;
        }
        return segments.reverse().join(".");
      }
      if (cur.name === "_") {
        if (segments.length === 0) return null;
        return segments.reverse().join(".");
      }
      // Without `objectVariable`, `buildItemEnvLocal` shadows globals only when
      // a doc has that property; fall back to residual if `name` is bound in `env`.
      if (enforceUnboundScope && env.has(cur.name)) {
        const envVal = env.get(cur.name);
        if (envVal !== null && envVal !== undefined) {
          return null;
        }
      }
      segments.push(cur.name);
      return segments.reverse().join(".");
    }
    return null;
  }
}

function extractPushableField(
  expr: LuaExpression,
  sourceVar: string | undefined,
  policy: SourceFieldPolicy,
  env: LuaEnv,
): string | null {
  const field = extractFieldPath(expr, sourceVar, env);
  if (field && isPushableField(policy, field)) return field;
  policy.trace?.why(fieldReason(expr, field, policy));
  return null;
}

function containsUnsafeNode(
  node: unknown,
  rowVars: ReadonlySet<string>,
  allowFunctionsAndVars: boolean,
): boolean {
  if (node === null || typeof node !== "object") return false;
  if (Array.isArray(node)) {
    return node.some((item) =>
      containsUnsafeNode(item, rowVars, allowFunctionsAndVars),
    );
  }
  const n = node as Record<string, any>;
  if (typeof n.type === "string") {
    switch (n.type) {
      case "Variable":
        if (!allowFunctionsAndVars) return true;
        return rowVars.has(n.name);
      case "FunctionDefinition":
      case "FunctionBody":
      case "Query":
        return true;
      case "FunctionCall": {
        if (!allowFunctionsAndVars) return true;
        const fc = n as LuaFunctionCallExpression;
        if (
          !fc.name &&
          fc.prefix.type === "PropertyAccess" &&
          fc.prefix.property === "random" &&
          fc.prefix.object.type === "Variable" &&
          fc.prefix.object.name === "math"
        ) {
          return true;
        }
        break;
      }
      case "FilteredCall":
      case "AggregateCall":
        return true;
    }
  }
  for (const key of Object.keys(n)) {
    if (key === "ctx" || key === "cell") continue;
    if (containsUnsafeNode(n[key], rowVars, allowFunctionsAndVars)) {
      return true;
    }
  }
  return false;
}

function isRowInvariantExpr(
  expr: LuaExpression,
  rowVars: ReadonlySet<string>,
): boolean {
  const unwrapped = unwrapParens(expr);
  if (unwrapped.type === "Memo") {
    return true;
  }
  // When `rowVars` is empty (unbound collection query), bare identifiers may
  // resolve per-row against item fields, so only variable-free constants count.
  const allowFunctionsAndVars = rowVars.size > 0;
  return !containsUnsafeNode(unwrapped, rowVars, allowFunctionsAndVars);
}

function normalizeLiteralValue(
  raw: LuaValue,
): { ok: true; value: PushableLiteral } | { ok: false } {
  const val = singleResult(raw);
  if (val === null || val === undefined) {
    return { ok: true, value: null };
  }
  if (typeof val === "boolean" || typeof val === "string") {
    return { ok: true, value: val };
  }
  const num = isTaggedFloat(val) ? untagNumber(val) : val;
  if (typeof num === "number" && Number.isFinite(num)) {
    return { ok: true, value: Object.is(num, -0) ? 0 : num };
  }
  return { ok: false };
}

async function evalPushableLiteral(
  expr: LuaExpression,
  rowVars: ReadonlySet<string>,
  env: LuaEnv,
  sf: LuaStackFrame,
  trace?: PlanTrace,
): Promise<{ ok: true; value: PushableLiteral } | { ok: false }> {
  const unwrapped = unwrapParens(expr);
  if (unwrapped.type === "Memo") {
    const memo = unwrapped as LuaMemoExpression;
    if (memo.cell.state === "value") {
      const lit = normalizeLiteralValue(memo.cell.value);
      if (!lit.ok) trace?.why("non_literal_value");
      return lit;
    }
    if (memo.cell.state === "error") {
      trace?.why("non_literal_value");
      return { ok: false };
    }
    try {
      const value = singleResult(
        await evalExpression(memo.expression, env, sf),
      );
      memo.cell = { state: "value", value };
      const lit = normalizeLiteralValue(value);
      if (!lit.ok) trace?.why("non_literal_value");
      return lit;
    } catch {
      trace?.why("non_literal_value");
      return { ok: false };
    }
  }

  if (!isRowInvariantExpr(unwrapped, rowVars)) {
    trace?.why("non_literal_value");
    return { ok: false };
  }

  try {
    const raw = await evalExpression(unwrapped, env, sf);
    const lit = normalizeLiteralValue(raw);
    if (!lit.ok) trace?.why("non_literal_value");
    return lit;
  } catch {
    trace?.why("non_literal_value");
    return { ok: false };
  }
}

function isBuiltinTableIncludes(env: LuaEnv): boolean {
  const tbl = env.get("table");
  if (tbl === undefined || tbl === null) return true;
  if (!(tbl instanceof LuaTable) || tbl.metatable) return false;
  const fn = tbl.rawGet("includes");
  return (
    fn instanceof LuaBuiltinFunction &&
    fn.info?.description ===
      "Returns whether any table value is Lua-equal to a requested value."
  );
}

function isBuiltinTableSelect(env: LuaEnv): boolean {
  const tbl = env.get("table");
  if (tbl === undefined || tbl === null) return true;
  if (!(tbl instanceof LuaTable) || tbl.metatable) return false;
  const fn = tbl.rawGet("select");
  return (
    fn instanceof LuaBuiltinFunction &&
    fn.info?.description ===
      "Copies selected keys from a table into a new table."
  );
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `table.select(t, "a", "b")` or `table.select(t, {"a", "b"})` on the row
 * variable, as the `{a = t.a, b = t.b}` it builds: the builtin leaves out a
 * key whose value is nil, as a table constructor does. Null for anything
 * else, including duplicate or non-identifier keys.
 */
function tableSelectAsConstructor(
  expr: LuaExpression,
  objectVariable: string | undefined,
  env: LuaEnv,
): LuaTableConstructor | null {
  if (expr.type !== "FunctionCall" || expr.name || !objectVariable) {
    return null;
  }
  const prefix = unwrapParens(expr.prefix);
  if (
    prefix.type !== "PropertyAccess" ||
    prefix.property !== "select" ||
    unwrapParens(prefix.object).type !== "Variable" ||
    (unwrapParens(prefix.object) as { name: string }).name !== "table" ||
    !isBuiltinTableSelect(env)
  ) {
    return null;
  }
  const [row, ...rest] = expr.args.map(unwrapParens);
  if (row?.type !== "Variable" || row.name !== objectVariable) return null;
  let keyExprs: LuaExpression[] = rest;
  if (rest.length === 1 && rest[0].type === "TableConstructor") {
    const fields = rest[0].fields;
    if (fields.some((f) => f.type !== "ExpressionField")) return null;
    keyExprs = fields.map((f) => unwrapParens(f.value));
  }
  if (keyExprs.length === 0) return null;
  const fields: LuaPropField[] = [];
  const seen = new Set<string>();
  for (const k of keyExprs) {
    if (k.type !== "String" || !IDENTIFIER.test(k.value) || seen.has(k.value)) {
      return null;
    }
    seen.add(k.value);
    fields.push({
      type: "PropField",
      key: k.value,
      value: {
        type: "PropertyAccess",
        object: row,
        property: k.value,
        ctx: k.ctx,
      },
      ctx: k.ctx,
    });
  }
  return { type: "TableConstructor", fields, ctx: expr.ctx };
}

/** `string.<name>` in `env` is Space Lua's own. */
function isBuiltinStringFn(env: LuaEnv, name: string): boolean {
  const str = env.get("string");
  if (str === undefined || str === null) return true;
  if (!(str instanceof LuaTable) || str.metatable) return false;
  const fn = str.rawGet(name);
  const builtin = stringApi.rawGet(name);
  return (
    fn instanceof LuaBuiltinFunction &&
    builtin instanceof LuaBuiltinFunction &&
    fn.info?.description === builtin.info?.description
  );
}

function isBuiltinStringStartsWith(env: LuaEnv): boolean {
  return isBuiltinStringFn(env, "startsWith");
}

/** `string.<name>(s, ...)` or `s:<name>(...)`, its arguments subject first. */
function stringLibCall(
  expr: LuaExpression,
): { name: string; args: LuaExpression[] } | null {
  const e = unwrapParens(expr);
  if (e.type !== "FunctionCall") return null;
  const fc = e as LuaFunctionCallExpression;
  if (fc.orderBy && fc.orderBy.length > 0) return null;
  if (fc.name) return { name: fc.name, args: [fc.prefix, ...fc.args] };
  const prefix = unwrapParens(fc.prefix);
  if (prefix.type !== "PropertyAccess") return null;
  const object = unwrapParens(prefix.object);
  if (object.type !== "Variable" || object.name !== "string") return null;
  return { name: prefix.property, args: fc.args };
}

const LUA_PATTERN_MAGIC = new Set("^$()%.[]*+-?");

/**
 * The literal an anchored Lua pattern tests as a prefix: `"^a%.b"` is `"a.b"`.
 * Null when anything after the `^` is live magic: classes, sets, captures,
 * quantifiers, a `$` anchor, or a `%` escaping anything but a magic character.
 */
export function anchoredPatternPrefix(pattern: string): string | null {
  if (!pattern.startsWith("^")) return null;
  let out = "";
  for (let i = 1; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "%") {
      const escaped = pattern[i + 1];
      if (escaped === undefined || !LUA_PATTERN_MAGIC.has(escaped)) {
        return null;
      }
      out += escaped;
      i++;
    } else if (LUA_PATTERN_MAGIC.has(c)) {
      return null;
    } else {
      out += c;
    }
  }
  return out;
}

/**
 * `string.find(f, "^lit")` or `string.match(f, "^lit")`, either syntax, as a
 * truthy test: the prefix `lit`. Only with exactly a subject and a pattern:
 * `init` moves the anchor and `plain` makes `^` literal. The engine errors on
 * a non-string field, where `string.find` would format a number instead; that
 * bails out to Space Lua, which then decides the row as it always would.
 */
async function compileAnchoredMatch(
  call: { name: string; args: LuaExpression[] },
  objectVariable: string | undefined,
  rowVars: ReadonlySet<string>,
  policy: SourceFieldPolicy,
  env: LuaEnv,
  sf: LuaStackFrame,
): Promise<CompiledPredicate | null> {
  if (call.name !== "find" && call.name !== "match") return null;
  if (call.args.length !== 2 || !isBuiltinStringFn(env, call.name)) {
    return null;
  }
  // The pattern first: a call that is no prefix test says so, not its field.
  const lit = await evalPushableLiteral(call.args[1], rowVars, env, sf);
  const prefix =
    lit.ok && typeof lit.value === "string"
      ? anchoredPatternPrefix(lit.value)
      : null;
  if (prefix === null) {
    policy.trace?.why("function_call");
    return null;
  }
  const field = extractPushableField(call.args[0], objectVariable, policy, env);
  if (!field) return null;
  return { pred: { kind: "prefix", field, prefix }, canThrow: true };
}

/**
 * `string.sub(f, 1, n) == "lit"`, either syntax, where `n` is the literal's
 * length in UTF-16 code units, which is what Space Lua's `sub` counts.
 */
async function compileSubPrefix(
  call: { name: string; args: LuaExpression[] },
  litExpr: LuaExpression,
  objectVariable: string | undefined,
  rowVars: ReadonlySet<string>,
  policy: SourceFieldPolicy,
  env: LuaEnv,
  sf: LuaStackFrame,
): Promise<CompiledPredicate | null> {
  if (call.name !== "sub" || call.args.length !== 3) return null;
  if (!isBuiltinStringFn(env, "sub")) return null;
  // The bounds and literal first: a mismatch says so, not the field.
  const lit = await evalPushableLiteral(litExpr, rowVars, env, sf);
  const from = await evalPushableLiteral(call.args[1], rowVars, env, sf);
  const to = await evalPushableLiteral(call.args[2], rowVars, env, sf);
  if (
    !lit.ok ||
    typeof lit.value !== "string" ||
    !from.ok ||
    from.value !== 1 ||
    !to.ok ||
    to.value !== lit.value.length
  ) {
    policy.trace?.why("function_call");
    return null;
  }
  const field = extractPushableField(call.args[0], objectVariable, policy, env);
  if (!field) return null;
  return { pred: { kind: "prefix", field, prefix: lit.value }, canThrow: true };
}

/**
 * `call == other` as a prefix test: an anchored `find`/`match` compared with
 * `nil` (no match), or `sub(f, 1, n)` compared with a string literal.
 */
async function compilePrefixEquality(
  callExpr: LuaExpression,
  other: LuaExpression,
  objectVariable: string | undefined,
  rowVars: ReadonlySet<string>,
  policy: SourceFieldPolicy,
  env: LuaEnv,
  sf: LuaStackFrame,
): Promise<CompiledPredicate | null> {
  const call = stringLibCall(callExpr);
  if (!call) return null;
  if (unwrapParens(other).type === "Nil") {
    const matched = await compileAnchoredMatch(
      call,
      objectVariable,
      rowVars,
      policy,
      env,
      sf,
    );
    return matched && negatePredicate(matched);
  }
  return compileSubPrefix(
    call,
    other,
    objectVariable,
    rowVars,
    policy,
    env,
    sf,
  );
}

function negatePredicate(c: CompiledPredicate): CompiledPredicate {
  return c.pred.kind === "not"
    ? { pred: c.pred.pred, canThrow: c.canThrow }
    : { pred: { kind: "not", pred: c.pred }, canThrow: c.canThrow };
}

function flattenAnd(
  expr: LuaExpression,
  out: LuaExpression[] = [],
): LuaExpression[] {
  const unwrapped = unwrapParens(expr);
  if (unwrapped.type === "Binary" && unwrapped.operator === "and") {
    flattenAnd(unwrapped.left, out);
    flattenAnd(unwrapped.right, out);
  } else {
    out.push(expr);
  }
  return out;
}

function rebuildAnd(exprs: LuaExpression[]): LuaExpression | undefined {
  if (exprs.length === 0) return undefined;
  let cur = exprs[0];
  for (let i = 1; i < exprs.length; i++) {
    cur = {
      type: "Binary",
      operator: "and",
      left: cur,
      right: exprs[i],
      ctx: cur.ctx,
    };
  }
  return cur;
}

function flipComparisonOp(op: string): string {
  switch (op) {
    case "<":
      return ">";
    case "<=":
      return ">=";
    case ">":
      return "<";
    case ">=":
      return "<=";
    default:
      return op;
  }
}

function rangePredicate(
  field: string,
  op: string,
  val: string | number,
): CompiledPredicate {
  switch (op) {
    case "<":
      return {
        pred: { kind: "range", field, max: { value: val, inclusive: false } },
        canThrow: true,
      };
    case "<=":
      return {
        pred: { kind: "range", field, max: { value: val, inclusive: true } },
        canThrow: true,
      };
    case ">":
      return {
        pred: { kind: "range", field, min: { value: val, inclusive: false } },
        canThrow: true,
      };
    case ">=":
      return {
        pred: { kind: "range", field, min: { value: val, inclusive: true } },
        canThrow: true,
      };
    default:
      throw new Error(`Unsupported range operator: ${op}`);
  }
}

async function compileSinglePredicate(
  expr: LuaExpression,
  objectVariable: string | undefined,
  rowVars: ReadonlySet<string>,
  policy: SourceFieldPolicy,
  env: LuaEnv,
  sf: LuaStackFrame,
): Promise<CompiledPredicate | null> {
  const e = unwrapParens(expr);

  if (e.type === "Unary" && (e as LuaUnaryExpression).operator === "not") {
    const arg = (e as LuaUnaryExpression).argument;
    const bareField = extractPushableField(arg, objectVariable, policy, env);
    if (bareField) {
      return {
        pred: { kind: "falsy", field: bareField },
        canThrow: bareField.includes("."),
      };
    }
    const inner = await compileSinglePredicate(
      arg,
      objectVariable,
      rowVars,
      policy,
      env,
      sf,
    );
    if (!inner) return null;
    return {
      pred: { kind: "not", pred: inner.pred },
      canThrow: inner.canThrow,
    };
  }

  if (e.type === "Binary") {
    const bin = e as LuaBinaryExpression;
    if (bin.operator === "and" || bin.operator === "or") {
      const left = await compileSinglePredicate(
        bin.left,
        objectVariable,
        rowVars,
        policy,
        env,
        sf,
      );
      if (!left) return null;
      const right = await compileSinglePredicate(
        bin.right,
        objectVariable,
        rowVars,
        policy,
        env,
        sf,
      );
      if (!right) return null;
      return {
        pred: {
          kind: bin.operator,
          preds: [left.pred, right.pred],
        },
        canThrow: left.canThrow || right.canThrow,
      };
    }

    const op = bin.operator === "!=" ? "~=" : bin.operator;
    if (
      op === "==" ||
      op === "~=" ||
      op === "<" ||
      op === "<=" ||
      op === ">" ||
      op === ">="
    ) {
      if (op === "==" || op === "~=") {
        const eq =
          (await compilePrefixEquality(
            bin.left,
            bin.right,
            objectVariable,
            rowVars,
            policy,
            env,
            sf,
          )) ??
          (await compilePrefixEquality(
            bin.right,
            bin.left,
            objectVariable,
            rowVars,
            policy,
            env,
            sf,
          ));
        if (eq) return op === "==" ? eq : negatePredicate(eq);
      }

      let field = extractPushableField(bin.left, objectVariable, policy, env);
      let litExpr = bin.right;
      let effectiveOp = op;

      if (!field) {
        field = extractPushableField(bin.right, objectVariable, policy, env);
        litExpr = bin.left;
        effectiveOp = flipComparisonOp(op);
      }

      if (!field) {
        if (policy.trace) {
          // Explain the side that isn't a constant: `0 == f(t.x)` is about `f(t.x)`.
          const side = isConstantExpr(bin.left) ? bin.right : bin.left;
          policy.trace.why(
            fieldReason(
              side,
              extractFieldPath(side, objectVariable, env),
              policy,
            ),
          );
        }
        return null;
      }

      const lit = await evalPushableLiteral(
        litExpr,
        rowVars,
        env,
        sf,
        policy.trace,
      );
      if (!lit.ok) return null;

      if (effectiveOp === "==") {
        return {
          pred: { kind: "eq", field, value: lit.value },
          canThrow: field.includes("."),
        };
      }
      if (effectiveOp === "~=") {
        return {
          pred: { kind: "ne", field, value: lit.value },
          canThrow: field.includes("."),
        };
      }
      if (typeof lit.value !== "string" && typeof lit.value !== "number") {
        policy.trace?.why("unsupported_range_value");
        return null;
      }
      return rangePredicate(field, effectiveOp, lit.value);
    }

    policy.trace?.why("unsupported_operator");
    return null;
  }

  if (e.type === "FunctionCall") {
    const fc = e as LuaFunctionCallExpression;
    // Recognized forms below replace this with a more specific reason.
    policy.trace?.why("function_call");
    if (fc.orderBy && fc.orderBy.length > 0) return null;

    // table.includes(field, stringLit)
    if (!fc.name && fc.args.length === 2 && isBuiltinTableIncludes(env)) {
      const prefix = unwrapParens(fc.prefix);
      if (
        prefix.type === "PropertyAccess" &&
        prefix.property === "includes" &&
        unwrapParens(prefix.object).type === "Variable" &&
        (unwrapParens(prefix.object) as { name: string }).name === "table"
      ) {
        const field = extractPushableField(
          fc.args[0],
          objectVariable,
          policy,
          env,
        );
        if (field && !NON_ARRAY_BUILTIN_FIELDS.has(field)) {
          const lit = await evalPushableLiteral(
            fc.args[1],
            rowVars,
            env,
            sf,
            policy.trace,
          );
          if (lit.ok && typeof lit.value === "string") {
            return {
              pred: { kind: "includes", field, value: lit.value },
              canThrow: field.includes("."),
            };
          }
        }
      }
    }

    // string.startsWith(field, stringPrefix) or field:startsWith(stringPrefix)
    if (isBuiltinStringStartsWith(env)) {
      let subjectExpr: LuaExpression | undefined;
      let prefixExpr: LuaExpression | undefined;

      if (!fc.name && fc.args.length === 2) {
        const prefix = unwrapParens(fc.prefix);
        if (
          prefix.type === "PropertyAccess" &&
          prefix.property === "startsWith" &&
          unwrapParens(prefix.object).type === "Variable" &&
          (unwrapParens(prefix.object) as { name: string }).name === "string"
        ) {
          subjectExpr = fc.args[0];
          prefixExpr = fc.args[1];
        }
      } else if (fc.name === "startsWith" && fc.args.length === 1) {
        subjectExpr = fc.prefix;
        prefixExpr = fc.args[0];
      }

      if (subjectExpr && prefixExpr) {
        const field = extractPushableField(
          subjectExpr,
          objectVariable,
          policy,
          env,
        );
        if (field) {
          const lit = await evalPushableLiteral(
            prefixExpr,
            rowVars,
            env,
            sf,
            policy.trace,
          );
          if (lit.ok && typeof lit.value === "string") {
            return {
              pred: { kind: "prefix", field, prefix: lit.value },
              canThrow: true,
            };
          }
        }
      }
    }

    // string.find(field, "^lit") or field:match("^lit"), and the like
    const call = stringLibCall(fc);
    if (call) {
      const matched = await compileAnchoredMatch(
        call,
        objectVariable,
        rowVars,
        policy,
        env,
        sf,
      );
      if (matched) return matched;
    }

    return null;
  }

  // Bare truthy field check: `where p.active` or `where active`
  const bareField = extractPushableField(e, objectVariable, policy, env);
  if (bareField) {
    return {
      pred: { kind: "truthy", field: bareField },
      canThrow: bareField.includes("."),
    };
  }

  return null;
}

function combinePredicates(base: Predicate, extra: Predicate[]): Predicate {
  if (extra.length === 0) return base;
  if (base.kind === "all") {
    return extra.length === 1 ? extra[0] : { kind: "and", preds: extra };
  }
  if (base.kind === "and") {
    return { kind: "and", preds: [...base.preds, ...extra] };
  }
  return { kind: "and", preds: [base, ...extra] };
}

function isCollationConflictField(
  field: string,
  collation: QueryCollationConfig | undefined,
): boolean {
  if (!collation?.enabled) return false;
  return !NUMERIC_BUILTIN_FIELDS.has(field);
}

function rootVariableName(expr: LuaExpression): string | undefined {
  let cur = unwrapParens(expr);
  while (cur.type === "PropertyAccess" || cur.type === "TableAccess") {
    cur = unwrapParens(cur.object);
  }
  return cur.type === "Variable" ? cur.name : undefined;
}

function toOrderBySpecs(
  orderBy: LuaOrderBy[],
  extractField: (
    expr: LuaExpression,
  ) => { field: string; isNumeric: boolean } | null,
  collation: QueryCollationConfig | undefined,
  trace?: PlanTrace,
): OrderBySpec[] | null {
  if (orderBy.length === 0) return [];
  const specs: OrderBySpec[] = [];
  for (const ob of orderBy) {
    if (ob.using !== undefined) {
      trace?.why("order_using");
      return null;
    }
    const resolved = extractField(ob.expr);
    if (!resolved) return null;
    if (collation?.enabled && !resolved.isNumeric) {
      trace?.why("collation");
      return null;
    }
    const nullsFirst =
      ob.nulls === "first" ? true : ob.nulls === "last" ? false : ob.desc;
    specs.push({
      field: resolved.field,
      desc: ob.desc,
      nulls_first: nullsFirst,
    });
  }
  return specs;
}

function hasBuiltinAggregateOverride(name: string, config: Config): boolean {
  return config.get(`aggregates.${name}`, null) !== null;
}

function containsAggregateAst(expr: LuaExpression, config: Config): boolean {
  const e = unwrapParens(expr);
  switch (e.type) {
    case "FilteredCall":
    case "AggregateCall":
      return true;
    case "FunctionCall": {
      const fc = e as LuaFunctionCallExpression;
      if (
        !fc.name &&
        fc.prefix.type === "Variable" &&
        getAggregateSpec(fc.prefix.name, config)
      ) {
        return true;
      }
      return fc.args.some((a) => containsAggregateAst(a, config));
    }
    case "Binary": {
      const bin = e as LuaBinaryExpression;
      return (
        containsAggregateAst(bin.left, config) ||
        containsAggregateAst(bin.right, config)
      );
    }
    case "Unary":
      return containsAggregateAst((e as LuaUnaryExpression).argument, config);
    case "TableConstructor":
      return e.fields.some((f) => {
        if (f.type === "PropField" || f.type === "ExpressionField") {
          return containsAggregateAst(f.value, config);
        }
        return (
          containsAggregateAst(f.key, config) ||
          containsAggregateAst(f.value, config)
        );
      });
    default:
      return false;
  }
}

type GroupEntryPlan = {
  rustField: string;
  luaName?: string;
};

type GroupPlanResult = {
  groupBy: string[];
  aggregates: AggregateSelect[];
  having: HavingPredicate[] | null;
  project: ProjectField[];
  orderBy: OrderBySpec[];
  scalarProjectAlias?: string;
  multiKeyProjection?: MultiKeyProjectionInfo;
};

function parseBuiltinAggCall(
  expr: LuaExpression,
  objectVariable: string | undefined,
  policy: SourceFieldPolicy,
  env: LuaEnv,
  config: Config,
  hasExplicitGroupVar: boolean,
): { op: AggregateOp; field: string | null } | null {
  const e = unwrapParens(expr);

  // `#group` counts rows in the current group
  if (
    hasExplicitGroupVar &&
    e.type === "Unary" &&
    (e as LuaUnaryExpression).operator === "#" &&
    unwrapParens((e as LuaUnaryExpression).argument).type === "Variable" &&
    (unwrapParens((e as LuaUnaryExpression).argument) as { name: string })
      .name === "group"
  ) {
    return { op: "count", field: null };
  }

  const trace = policy.trace;
  if (e.type === "FilteredCall" || e.type === "AggregateCall") {
    trace?.why("unsupported_aggregate");
    return null;
  }
  if (e.type !== "FunctionCall") return null;

  const fc = e as LuaFunctionCallExpression;
  if (fc.orderBy && fc.orderBy.length > 0) {
    trace?.why("unsupported_aggregate");
    return null;
  }
  if (fc.name || fc.prefix.type !== "Variable") {
    trace?.why("function_call");
    return null;
  }

  const name = fc.prefix.name;
  if (!SUPPORTED_AGGREGATES.has(name as AggregateOp)) {
    trace?.why(
      getAggregateSpec(name, config)
        ? "unsupported_aggregate"
        : "function_call",
    );
    return null;
  }
  if (hasBuiltinAggregateOverride(name, config)) {
    trace?.why("aggregate_overridden");
    return null;
  }

  const op = name as AggregateOp;
  if (op === "count") {
    if (fc.args.length === 0) {
      return { op: "count", field: null };
    }
    if (fc.args.length !== 1) {
      trace?.why("unsupported_aggregate");
      return null;
    }
    const arg = unwrapParens(fc.args[0]);
    if (
      arg.type === "Number" ||
      arg.type === "Boolean" ||
      arg.type === "String"
    ) {
      return { op: "count", field: null };
    }
    const field = extractPushableField(arg, objectVariable, policy, env);
    return field ? { op: "count", field } : null;
  }

  if (fc.args.length !== 1) {
    trace?.why("unsupported_aggregate");
    return null;
  }
  const field = extractPushableField(fc.args[0], objectVariable, policy, env);
  return field ? { op, field } : null;
}

async function tryPlanGroupedQuery(
  source: IndexSourceSpec,
  policy: SourceFieldPolicy,
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config,
  collation: QueryCollationConfig | undefined,
): Promise<GroupPlanResult | null> {
  // Each failing stage notes its own clause; the caller notes the rest.
  const trace = policy.trace;
  const groupClause: PlanClause = query.groupBy
    ? "group_by"
    : query.select
      ? "select"
      : "having";
  if (source.kind === "links" || source.enricher) {
    trace?.warn(groupClause, "no_pushdown_for_source");
    return null;
  }
  if (policy.hasMetatable) {
    trace?.warn(groupClause, "metatable_field");
    return null;
  }
  // Without `select`, Space Lua returns `{ key, group }` containing all item tables.
  if (!query.select) {
    trace?.warn(groupClause, "group_without_select");
    return null;
  }

  const entries = query.groupBy ?? [];
  const groupPlan: GroupEntryPlan[] = [];
  const seenFields = new Set<string>();
  const reservedAliases = new Set<string>(["key"]);

  for (const entry of entries) {
    trace?.begin();
    const field = extractPushableField(
      entry.expr,
      query.objectVariable,
      policy,
      env,
    );
    if (!field || seenFields.has(field)) {
      trace?.keep("group_by", "unsupported_expression", entry.expr);
      return null;
    }
    seenFields.add(field);
    reservedAliases.add(field);

    const unwrapped = unwrapParens(entry.expr);
    const derivedName =
      entry.alias ??
      (unwrapped.type === "Variable"
        ? unwrapped.name
        : unwrapped.type === "PropertyAccess"
          ? unwrapped.property
          : undefined);
    groupPlan.push({ rustField: field, luaName: derivedName });
  }

  const groupFields = groupPlan.map((g) => g.rustField);
  const aggregates: AggregateSelect[] = [];
  const aggKeyMap = new Map<string, { alias: string; op: AggregateOp }>();

  let nextAggIdx = 0;
  const internAggregate = (op: AggregateOp, field: string | null): string => {
    const k = `${op}:${field ?? "*"}`;
    const existing = aggKeyMap.get(k);
    if (existing) return existing.alias;
    let alias = `__agg_${nextAggIdx++}`;
    while (reservedAliases.has(alias)) {
      alias = `__agg_${nextAggIdx++}`;
    }
    reservedAliases.add(alias);
    aggregates.push({ alias, op, field });
    aggKeyMap.set(k, { alias, op });
    return alias;
  };

  const resolveGroupRef = (
    expr: LuaExpression,
    projectedLookup?: Map<string, { field: string; isNumeric: boolean }>,
  ): {
    field: string;
    isMultiKeyWhole?: boolean;
    isNumeric: boolean;
  } | null => {
    const e = unwrapParens(expr);

    if (e.type === "Variable" && projectedLookup?.has(e.name)) {
      return projectedLookup.get(e.name)!;
    }

    const agg = parseBuiltinAggCall(
      e,
      query.objectVariable,
      policy,
      env,
      config,
      true,
    );
    if (agg) {
      const alias = internAggregate(agg.op, agg.field);
      return {
        field: alias,
        isNumeric: NUMERIC_AGGREGATES.has(agg.op),
      };
    }

    if (e.type === "Variable" && e.name === "key") {
      if (groupPlan.length === 1) {
        return {
          field: "key",
          isNumeric: NUMERIC_BUILTIN_FIELDS.has(groupPlan[0].rustField),
        };
      }
      return {
        field: "key",
        isMultiKeyWhole: groupPlan.length > 1,
        isNumeric: false,
      };
    }

    if (
      e.type === "TableAccess" &&
      unwrapParens(e.object).type === "Variable" &&
      (unwrapParens(e.object) as { name: string }).name === "key"
    ) {
      const kExpr = unwrapParens(e.key);
      if (
        kExpr.type === "Number" &&
        Number.isInteger(kExpr.value) &&
        kExpr.value >= 1 &&
        kExpr.value <= groupPlan.length
      ) {
        const g = groupPlan[kExpr.value - 1];
        return {
          field: g.rustField,
          isNumeric: NUMERIC_BUILTIN_FIELDS.has(g.rustField),
        };
      }
      if (kExpr.type === "String") {
        const matched = groupPlan.find((g) => g.luaName === kExpr.value);
        if (matched) {
          return {
            field: matched.rustField,
            isNumeric: NUMERIC_BUILTIN_FIELDS.has(matched.rustField),
          };
        }
      }
      trace?.why("not_grouped_field");
      return null;
    }

    if (
      e.type === "PropertyAccess" &&
      unwrapParens(e.object).type === "Variable" &&
      (unwrapParens(e.object) as { name: string }).name === "key"
    ) {
      const matched = groupPlan.find((g) => g.luaName === e.property);
      if (matched) {
        return {
          field: matched.rustField,
          isNumeric: NUMERIC_BUILTIN_FIELDS.has(matched.rustField),
        };
      }
      trace?.why("not_grouped_field");
      return null;
    }

    if (e.type === "Variable") {
      const matched = groupPlan.find((g) => g.luaName === e.name);
      if (matched) {
        return {
          field: matched.rustField,
          isNumeric: NUMERIC_BUILTIN_FIELDS.has(matched.rustField),
        };
      }
    }

    // Qualified `p.status` inside grouped select/having resolves to firstItem[status]
    // which equals the group field if and only if `status` is one of `groupFields`.
    const itemField = extractFieldPath(e, query.objectVariable, env, false);
    if (itemField && seenFields.has(itemField)) {
      return {
        field: itemField,
        isNumeric: NUMERIC_BUILTIN_FIELDS.has(itemField),
      };
    }

    // Calls already got their reason from `parseBuiltinAggCall`.
    if (
      e.type !== "FunctionCall" &&
      e.type !== "FilteredCall" &&
      e.type !== "AggregateCall"
    ) {
      trace?.why("not_grouped_field");
    }
    return null;
  };

  // 1. Parse `having`
  let having: HavingPredicate[] | null = null;
  if (query.having) {
    const conjuncts = flattenAnd(query.having);
    having = [];
    for (const c of conjuncts) {
      trace?.begin();
      const uc = unwrapParens(c);
      if (uc.type !== "Binary") {
        trace?.keep("having", "unsupported_expression", c);
        return null;
      }
      const bin = uc as LuaBinaryExpression;
      const rawOp = bin.operator === "!=" ? "~=" : bin.operator;
      const opMap: Record<string, CompareOp> = {
        "==": "eq",
        "~=": "ne",
        "<": "lt",
        "<=": "le",
        ">": "gt",
        ">=": "ge",
      };
      if (!(rawOp in opMap)) {
        trace?.keep("having", "unsupported_operator", c);
        return null;
      }

      let ref = resolveGroupRef(bin.left);
      let litExpr = bin.right;
      let effectiveOp = rawOp;

      if (!ref || ref.isMultiKeyWhole) {
        ref = resolveGroupRef(bin.right);
        litExpr = bin.left;
        effectiveOp = flipComparisonOp(rawOp);
      }
      if (!ref || ref.isMultiKeyWhole) {
        trace?.keep("having", "not_grouped_field", c);
        return null;
      }

      const rowVars = new Set(
        query.objectVariable
          ? [query.objectVariable, "key", "group"]
          : ["key", "group"],
      );
      for (const g of groupPlan) {
        if (g.luaName) rowVars.add(g.luaName);
      }
      const lit = await evalPushableLiteral(litExpr, rowVars, env, sf, trace);
      if (!lit.ok) {
        trace?.keep("having", "non_literal_value", c);
        return null;
      }
      if (
        (effectiveOp === "<" ||
          effectiveOp === "<=" ||
          effectiveOp === ">" ||
          effectiveOp === ">=") &&
        typeof lit.value !== "string" &&
        typeof lit.value !== "number"
      ) {
        trace?.keep("having", "unsupported_range_value", c);
        return null;
      }

      having.push({
        alias: ref.field,
        op: opMap[effectiveOp],
        value: lit.value,
      });
    }
  }

  // 2. Parse `select`
  const project: ProjectField[] = [];
  let scalarProjectAlias: string | undefined;
  const multiKeyAliases: string[] = [];
  const projectedLookup = new Map<
    string,
    { field: string; isNumeric: boolean }
  >();

  const sel = unwrapParens(query.select);
  if (sel.type === "TableConstructor") {
    const seenAliases = new Set<string>();
    for (const field of sel.fields) {
      trace?.begin();
      if (field.type !== "PropField" || seenAliases.has(field.key)) {
        trace?.keep("select", "select_shape", sel);
        return null;
      }
      seenAliases.add(field.key);

      const ref = resolveGroupRef(field.value);
      if (!ref) {
        trace?.keep("select", "not_grouped_field", field.value);
        return null;
      }
      if (ref.isMultiKeyWhole) {
        multiKeyAliases.push(field.key);
      }
      project.push({ alias: field.key, field: ref.field });
      projectedLookup.set(field.key, {
        field: field.key,
        isNumeric: ref.isNumeric,
      });
    }
  } else {
    trace?.begin();
    const ref = resolveGroupRef(sel);
    if (!ref) {
      trace?.keep("select", "not_grouped_field", sel);
      return null;
    }
    if (ref.isMultiKeyWhole) {
      multiKeyAliases.push(INTERNAL_SCALAR_ALIAS);
    }
    scalarProjectAlias = INTERNAL_SCALAR_ALIAS;
    project.push({ alias: INTERNAL_SCALAR_ALIAS, field: ref.field });
  }

  // 3. Parse `orderBy`
  let orderBy: OrderBySpec[] = [];
  if (query.orderBy && query.orderBy.length > 0) {
    const projectedTargets = new Map<string, string>(
      project.map((p) => [p.alias, p.field]),
    );
    trace?.begin();
    const specs = toOrderBySpecs(
      query.orderBy,
      (expr) => {
        const e = unwrapParens(expr);
        if (e.type === "Variable" && projectedLookup.has(e.name)) {
          return projectedLookup.get(e.name)!;
        }
        const rootVar = rootVariableName(e);
        if (rootVar && projectedTargets.has(rootVar)) {
          trace?.why("order_by_projected");
          return null;
        }
        const ref = resolveGroupRef(e);
        if (!ref) return null;
        // Rust `lookup_grouped_val` checks `proj_map` before `group_map`; if a
        // `select` alias shadows the referenced group field with a different
        // value, keep the grouped query residual to preserve Space Lua scoping.
        const projTarget = projectedTargets.get(ref.field);
        if (projTarget !== undefined && projTarget !== ref.field) {
          const singleKeyEquiv =
            groupPlan.length === 1 &&
            (ref.field === "key" || ref.field === groupFields[0]) &&
            (projTarget === "key" || projTarget === groupFields[0]);
          if (!singleKeyEquiv) {
            trace?.why("order_by_projected");
            return null;
          }
        }
        return ref;
      },
      collation,
      trace,
    );
    if (!specs) {
      trace?.keep("order_by", "unsupported_expression");
      return null;
    }
    orderBy = specs;
  }

  const multiKeyProjection: MultiKeyProjectionInfo | undefined =
    multiKeyAliases.length > 0 && groupPlan.length > 1
      ? {
          aliases: multiKeyAliases,
          keyNames: groupPlan.map((g) => g.luaName ?? ""),
          rustFields: groupFields,
        }
      : undefined;

  return {
    groupBy: groupFields,
    aggregates,
    having,
    project,
    orderBy,
    scalarProjectAlias,
    multiKeyProjection,
  };
}

/** Note every clause of a grouped query left to Lua that has no note yet. */
function noteGroupedResidual(
  trace: PlanTrace,
  query: LuaCollectionQuery,
  reason: PlanNoteReason,
): void {
  const parts: [PlanClause, boolean][] = [
    ["group_by", Boolean(query.groupBy?.length)],
    ["having", query.having !== undefined],
    ["select", query.select !== undefined],
    ["distinct", query.select !== undefined && Boolean(query.distinct)],
    ["order_by", Boolean(query.orderBy?.length)],
    ["limit", query.limit !== undefined],
    ["offset", query.offset !== undefined],
  ];
  for (const [clause, present] of parts) {
    if (present && !trace.notes.some((n) => n.clause === clause)) {
      trace.warn(clause, reason);
    }
  }
}

function tryPlanSelectFields(
  selectExpr: LuaExpression,
  objectVariable: string | undefined,
  policy: SourceFieldPolicy,
  env: LuaEnv,
): { project: ProjectField[]; scalarProjectAlias?: string } | null {
  const unwrapped = unwrapParens(selectExpr);
  const sel =
    tableSelectAsConstructor(unwrapped, objectVariable, env) ?? unwrapped;
  if (sel.type === "TableConstructor") {
    const seenKeys = new Set<string>();
    const project: ProjectField[] = [];
    for (const f of sel.fields) {
      if (f.type !== "PropField" || seenKeys.has(f.key)) {
        policy.trace?.why("select_shape");
        return null;
      }
      seenKeys.add(f.key);
      const field = extractPushableField(f.value, objectVariable, policy, env);
      if (!field) return null;
      project.push({ alias: f.key, field });
    }
    return { project };
  }

  const singleField = extractPushableField(sel, objectVariable, policy, env);
  if (singleField) {
    return {
      project: [{ alias: INTERNAL_SCALAR_ALIAS, field: singleField }],
      scalarProjectAlias: INTERNAL_SCALAR_ALIAS,
    };
  }
  return null;
}

/** Whether the source's transport reads only the source (`pushdown: false`). */
function readsSourceOnly(source: IndexSourceSpec): boolean {
  return source.transport?.pushdown === false;
}

export async function planSingleQuery(
  source: IndexSourceSpec,
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config = new Config(),
  resolvedDataRootTags?: string[],
  trace?: PlanTrace,
): Promise<{ plan: SingleQuery; residual: ResidualPlan }> {
  if (readsSourceOnly(source)) {
    trace?.warn("from", "kv_engine");
    const { where, orderBy, groupBy, having, select, limit, offset } = query;
    const distinct = query.distinct ?? false;
    return {
      plan: { pred: buildSourcePredicate(source, resolvedDataRootTags) },
      residual: {
        where,
        orderBy,
        groupBy,
        having,
        select,
        limit,
        offset,
        distinct,
        isEmpty:
          !where &&
          !orderBy?.length &&
          !groupBy &&
          !having &&
          !select &&
          limit === undefined &&
          offset === undefined &&
          !distinct,
      },
    };
  }
  const policy = buildFieldPolicy(source, config, trace);
  const collation = config.get<QueryCollationConfig>("queryCollation", {});
  const rowVars = new Set<string>(
    query.objectVariable ? [query.objectVariable] : [],
  );

  const pushedPreds: Predicate[] = [];
  const residualConjuncts: LuaExpression[] = [];
  let seenResidual = false;

  const hasPostFilterProjection =
    source.kind === "links" || Boolean(source.enricher);

  if (query.where) {
    const conjuncts = flattenAnd(query.where);
    for (const conjunct of conjuncts) {
      trace?.begin();
      const compiled = hasPostFilterProjection
        ? null
        : await compileSinglePredicate(
            conjunct,
            query.objectVariable,
            rowVars,
            policy,
            env,
            sf,
          );
      // Short-circuit parity: potentially-throwing predicates (`<`, `startsWith`)
      // must never run ahead of an earlier unpushable residual conjunct.
      if (compiled && !(seenResidual && compiled.canThrow)) {
        pushedPreds.push(compiled.pred);
      } else {
        seenResidual = true;
        residualConjuncts.push(conjunct);
        if (compiled) {
          // It compiled; drop reasons left by forms tried along the way.
          trace?.begin();
          trace?.keep("where", "short_circuit", conjunct);
        } else {
          trace?.keep(
            "where",
            hasPostFilterProjection
              ? "no_pushdown_for_source"
              : "unsupported_expression",
            conjunct,
          );
        }
      }
    }
  }

  const residualWhere = rebuildAnd(residualConjuncts);
  const basePred = buildSourcePredicate(source, resolvedDataRootTags);
  const combinedPred = combinePredicates(basePred, pushedPreds);

  const isGrouped =
    Boolean(query.groupBy) ||
    (query.select !== undefined &&
      containsAggregateAst(query.select, config)) ||
    (query.having !== undefined && containsAggregateAst(query.having, config));

  if (isGrouped) {
    const grouped = !residualWhere
      ? await tryPlanGroupedQuery(
          source,
          policy,
          query,
          env,
          sf,
          config,
          collation,
        )
      : null;

    if (grouped) {
      const plan: SingleQuery = {
        pred: combinedPred,
        group_by: grouped.groupBy,
        aggregates: grouped.aggregates,
        having: grouped.having,
        project: grouped.project,
        order_by: grouped.orderBy,
        distinct: query.distinct ?? false,
        limit: query.limit ?? null,
        offset: query.offset ?? 0,
        strict_errors: true,
      };
      return {
        plan,
        residual: {
          distinct: false,
          isEmpty: true,
          scalarProjectAlias: grouped.scalarProjectAlias,
          multiKeyProjection: grouped.multiKeyProjection,
        },
      };
    }

    if (trace) {
      noteGroupedResidual(
        trace,
        query,
        residualWhere ? "after_lua_where" : "grouped_in_lua",
      );
    }
    const residual: ResidualPlan = {
      where: residualWhere,
      groupBy: query.groupBy,
      having: query.having,
      orderBy: query.orderBy,
      select: query.select,
      limit: query.limit,
      offset: query.offset,
      distinct: query.distinct ?? false,
      isEmpty: false,
    };
    return {
      plan: { pred: combinedPred, strict_errors: true },
      residual,
    };
  }

  // Non-grouped query: `orderBy`
  let pushedOrderBy: OrderBySpec[] | undefined;
  let residualOrderBy = query.orderBy;

  if (!residualWhere && query.orderBy && query.orderBy.length > 0) {
    trace?.begin();
    const specs = toOrderBySpecs(
      query.orderBy,
      (expr) => {
        const field = extractPushableField(
          expr,
          query.objectVariable,
          policy,
          env,
        );
        if (!field) return null;
        return {
          field,
          isNumeric: !isCollationConflictField(field, collation),
        };
      },
      collation,
      trace,
    );
    if (specs) {
      pushedOrderBy = specs;
      residualOrderBy = undefined;
    } else {
      trace?.keep("order_by", "unsupported_expression");
    }
  } else if (!query.orderBy || query.orderBy.length === 0) {
    residualOrderBy = undefined;
  } else {
    trace?.warn("order_by", "after_lua_where");
  }

  // Non-grouped `select` & `distinct`
  let pushedProject: ProjectField[] | null | undefined;
  let residualSelect = query.select;
  let scalarProjectAlias: string | undefined;
  let pushedDistinct = false;
  let residualDistinct = false;
  let selectIsRow = false;

  if (query.select) {
    // Ungrouped `orderBy` runs before `select` on full rows; if `orderBy` or
    // `where` stays residual, keep `select` residual too.
    const sel = unwrapParens(query.select);
    if (
      sel.type === "Variable" &&
      sel.name === query.objectVariable &&
      !hasPostFilterProjection &&
      !policy.hasMetatable
    ) {
      // The row itself: nothing to compute, but only Lua compares whole
      // objects for `distinct`
      residualSelect = undefined;
      residualDistinct = query.distinct ?? false;
      selectIsRow = true;
    } else if (!residualWhere && !residualOrderBy) {
      trace?.begin();
      const selPlan = tryPlanSelectFields(
        query.select,
        query.objectVariable,
        policy,
        env,
      );
      if (selPlan) {
        pushedProject = selPlan.project;
        scalarProjectAlias = selPlan.scalarProjectAlias;
        residualSelect = undefined;
        pushedDistinct = query.distinct ?? false;
      } else {
        trace?.keep("select", "unsupported_expression", query.select);
      }
    } else {
      trace?.warn(
        "select",
        residualWhere ? "after_lua_where" : "after_lua_order_by",
      );
    }
    if (residualSelect || selectIsRow) {
      residualDistinct = query.distinct ?? false;
    }
  }

  // `limit` / `offset` can only push when no residual stage alters cardinality or order.
  let pushedLimit: number | null | undefined;
  let pushedOffset = 0;
  let residualLimit = query.limit;
  let residualOffset = query.offset;

  if (
    !hasPostFilterProjection &&
    !residualWhere &&
    !residualOrderBy &&
    !residualDistinct &&
    (!residualSelect || !pushedDistinct)
  ) {
    if (!residualSelect || residualDistinct === false) {
      pushedLimit = query.limit ?? null;
      pushedOffset = query.offset ?? 0;
      residualLimit = undefined;
      residualOffset = undefined;
    }
  }

  if (trace) {
    // The stage that keeps `distinct`, `limit` and `offset` in Lua, first in pipeline order.
    const after: PlanNoteReason = hasPostFilterProjection
      ? "no_pushdown_for_source"
      : residualWhere
        ? "after_lua_where"
        : residualOrderBy
          ? "after_lua_order_by"
          : selectIsRow
            ? "whole_object_distinct"
            : "after_lua_select";
    if (residualDistinct) {
      trace.warn(
        "distinct",
        after === "no_pushdown_for_source" ? "after_lua_select" : after,
      );
    }
    if (residualLimit !== undefined) trace.warn("limit", after);
    if (residualOffset !== undefined) trace.warn("offset", after);
  }

  const residual: ResidualPlan = {
    where: residualWhere,
    orderBy: residualOrderBy,
    select: residualSelect,
    limit: residualLimit,
    offset: residualOffset,
    distinct: residualDistinct,
    isEmpty:
      !residualWhere &&
      !residualOrderBy &&
      !residualSelect &&
      residualLimit === undefined &&
      residualOffset === undefined &&
      !residualDistinct,
    scalarProjectAlias,
  };

  const plan: SingleQuery = {
    pred: combinedPred,
    ...(pushedOrderBy ? { order_by: pushedOrderBy } : {}),
    limit: pushedLimit,
    offset: pushedOffset,
    distinct: pushedDistinct,
    ...(pushedProject ? { project: pushedProject } : {}),
    strict_errors: true,
  };

  return { plan, residual };
}

function extractQualifiedSourceField(
  expr: LuaExpression,
  sourceIndexByName: Map<string, number>,
  policies: SourceFieldPolicy[],
  trace?: PlanTrace,
): { sourceIdx: number; field: string } | null {
  const segments: string[] = [];
  let cur = unwrapParens(expr);

  while (true) {
    if (cur.type === "PropertyAccess") {
      segments.push(cur.property);
      cur = unwrapParens(cur.object);
      continue;
    }
    if (cur.type === "TableAccess") {
      const key = unwrapParens((cur as LuaTableAccessExpression).key);
      if (key.type !== "String" || key.value.includes(".")) {
        trace?.why("not_a_field");
        return null;
      }
      segments.push(key.value);
      cur = unwrapParens(cur.object);
      continue;
    }
    if (cur.type === "Variable") {
      const sourceIdx = sourceIndexByName.get(cur.name);
      if (sourceIdx === undefined || segments.length === 0) {
        trace?.why("not_a_field");
        return null;
      }
      const field = segments.reverse().join(".");
      const blocker = fieldBlocker(policies[sourceIdx], field);
      if (blocker) {
        trace?.why(blocker);
        return null;
      }
      return { sourceIdx, field };
    }
    trace?.why(fieldReason(cur, null, policies[0]));
    return null;
  }
}

function collectReferencedJoinSources(
  node: unknown,
  sourceIndexByName: Map<string, number>,
  out = new Set<number>(),
): Set<number> {
  if (node === null || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectReferencedJoinSources(item, sourceIndexByName, out);
    }
    return out;
  }
  const n = node as Record<string, any>;
  if (n.type === "Variable" && typeof n.name === "string") {
    const idx = sourceIndexByName.get(n.name);
    if (idx !== undefined) out.add(idx);
  }
  for (const key of Object.keys(n)) {
    if (key === "ctx" || key === "cell") continue;
    collectReferencedJoinSources(n[key], sourceIndexByName, out);
  }
  return out;
}

function tryExtractJoinEdge(
  expr: LuaExpression,
  sourceIndexByName: Map<string, number>,
  policies: SourceFieldPolicy[],
  env: LuaEnv,
  trace?: PlanTrace,
): { edge: JoinEdge; canThrow: boolean } | null {
  const e = unwrapParens(expr);

  if (e.type === "Binary" && e.operator === "==") {
    const left = extractQualifiedSourceField(
      e.left,
      sourceIndexByName,
      policies,
      trace,
    );
    const right = extractQualifiedSourceField(
      e.right,
      sourceIndexByName,
      policies,
      trace,
    );
    if (left && right && left.sourceIdx !== right.sourceIdx) {
      if (left.field.includes(".") || right.field.includes(".")) {
        trace?.why("unsupported_join_condition");
        return null;
      }
      return {
        edge: {
          left_source: left.sourceIdx,
          left_field: left.field,
          right_source: right.sourceIdx,
          right_field: right.field,
          mode: "eq" as JoinMode,
        },
        canThrow: false,
      };
    }
  }

  if (e.type === "FunctionCall" && (!e.orderBy || e.orderBy.length === 0)) {
    // Calls that turn out to have an edge's shape replace this reason below.
    trace?.why("function_call");
    // table.includes(a.arr, b.f)
    if (!e.name && e.args.length === 2 && isBuiltinTableIncludes(env)) {
      const prefix = unwrapParens(e.prefix);
      if (
        prefix.type === "PropertyAccess" &&
        prefix.property === "includes" &&
        unwrapParens(prefix.object).type === "Variable" &&
        (unwrapParens(prefix.object) as { name: string }).name === "table"
      ) {
        const arrRef = extractQualifiedSourceField(
          e.args[0],
          sourceIndexByName,
          policies,
          trace,
        );
        const valRef = extractQualifiedSourceField(
          e.args[1],
          sourceIndexByName,
          policies,
          trace,
        );
        if (arrRef && valRef && arrRef.sourceIdx !== valRef.sourceIdx) {
          if (
            NON_ARRAY_BUILTIN_FIELDS.has(arrRef.field) ||
            arrRef.field.includes(".") ||
            valRef.field.includes(".")
          ) {
            trace?.why("unsupported_join_condition");
            return null;
          }
          return {
            edge: {
              left_source: arrRef.sourceIdx,
              left_field: arrRef.field,
              right_source: valRef.sourceIdx,
              right_field: valRef.field,
              mode: "left_includes_right",
            },
            canThrow: false,
          };
        }
      }
    }

    // string.startsWith(a.f, b.g) or a.f:startsWith(b.g)
    if (isBuiltinStringStartsWith(env)) {
      let subjectExpr: LuaExpression | undefined;
      let prefixExpr: LuaExpression | undefined;

      if (!e.name && e.args.length === 2) {
        const prefix = unwrapParens(e.prefix);
        if (
          prefix.type === "PropertyAccess" &&
          prefix.property === "startsWith" &&
          unwrapParens(prefix.object).type === "Variable" &&
          (unwrapParens(prefix.object) as { name: string }).name === "string"
        ) {
          subjectExpr = e.args[0];
          prefixExpr = e.args[1];
        }
      } else if (e.name === "startsWith" && e.args.length === 1) {
        subjectExpr = e.prefix;
        prefixExpr = e.args[0];
      }

      if (subjectExpr && prefixExpr) {
        const left = extractQualifiedSourceField(
          subjectExpr,
          sourceIndexByName,
          policies,
          trace,
        );
        const right = extractQualifiedSourceField(
          prefixExpr,
          sourceIndexByName,
          policies,
          trace,
        );
        if (left && right && left.sourceIdx !== right.sourceIdx) {
          if (
            !isGuaranteedStringField(
              policies[left.sourceIdx].source,
              left.field,
            ) ||
            !isGuaranteedStringField(
              policies[right.sourceIdx].source,
              right.field,
            )
          ) {
            trace?.why("unsupported_join_condition");
            return null;
          }
          return {
            edge: {
              left_source: left.sourceIdx,
              left_field: left.field,
              right_source: right.sourceIdx,
              right_field: right.field,
              mode: "left_prefix_right",
            },
            canThrow: true,
          };
        }
      }
    }
  }

  return null;
}

export async function planJoinQuery(
  sources: {
    name: string;
    source: IndexSourceSpec;
    resolvedDataRootTags?: string[];
  }[],
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  config: Config = new Config(),
  trace?: PlanTrace,
): Promise<PlannedJoin | null> {
  if (sources.some((s) => readsSourceOnly(s.source))) {
    trace?.warn("from", "kv_engine");
    trace?.warn("join", "kv_join");
    return null;
  }
  if (sources.length < 2) {
    trace?.warn("join", "no_join_edge");
    return null;
  }
  if (
    sources.some((s) => s.source.kind === "links" || Boolean(s.source.enricher))
  ) {
    trace?.warn("join", "join_source_unsupported");
    return null;
  }

  const sourceIndexByName = new Map<string, number>();
  for (let i = 0; i < sources.length; i++) {
    if (sourceIndexByName.has(sources[i].name)) {
      trace?.warn("join", "join_source_unsupported");
      return null;
    }
    sourceIndexByName.set(sources[i].name, i);
  }

  // Notes from here on are dropped if no edge turns up and the join leaves.
  const firstNote = trace?.notes.length ?? 0;
  const rowVars = new Set(sources.map((s) => s.name));
  const policies = sources.map((s) =>
    buildFieldPolicy(s.source, config, trace),
  );
  const perSourcePreds: Predicate[][] = sources.map(() => []);
  const edges: JoinEdge[] = [];
  const residualConjuncts: LuaExpression[] = [];
  let seenResidual = false;

  if (query.where) {
    const conjuncts = flattenAnd(query.where);
    for (const conjunct of conjuncts) {
      trace?.begin();
      const edgeMatch = tryExtractJoinEdge(
        conjunct,
        sourceIndexByName,
        policies,
        env,
        trace,
      );
      if (edgeMatch) {
        if (seenResidual && edgeMatch.canThrow) {
          residualConjuncts.push(conjunct);
          trace?.begin();
          trace?.keep("where", "short_circuit", conjunct);
        } else {
          edges.push(edgeMatch.edge);
        }
        continue;
      }

      const refs = collectReferencedJoinSources(conjunct, sourceIndexByName);
      if (refs.size === 1) {
        // Not an edge after all: only the single-source compile's reason counts.
        trace?.begin();
        const [srcIdx] = [...refs];
        const compiled = await compileSinglePredicate(
          conjunct,
          sources[srcIdx].name,
          rowVars,
          policies[srcIdx],
          env,
          sf,
        );
        // `execute_join` evaluates per-source predicates with `strict_errors = false`,
        // so only non-throwing single-source predicates push to `JoinSource.pred`.
        if (compiled && !compiled.canThrow) {
          perSourcePreds[srcIdx].push(compiled.pred);
          continue;
        }
        if (compiled) {
          trace?.begin();
          trace?.keep("where", "throws_in_join", conjunct);
        } else {
          trace?.keep("where", "unsupported_expression", conjunct);
        }
      } else {
        trace?.keep(
          "where",
          refs.size > 1
            ? "unsupported_join_condition"
            : "unsupported_expression",
          conjunct,
        );
      }

      seenResidual = true;
      residualConjuncts.push(conjunct);
    }
  }

  if (edges.length === 0) {
    if (trace) {
      trace.notes.length = firstNote;
      trace.warn("join", "no_join_edge");
    }
    return null;
  }

  const joinSources: JoinSource[] = sources.map((s, idx) => ({
    alias: s.name,
    pred: combinePredicates(
      buildSourcePredicate(s.source, s.resolvedDataRootTags),
      perSourcePreds[idx],
    ),
  }));

  const residualWhere = rebuildAnd(residualConjuncts);
  const collation = config.get<QueryCollationConfig>("queryCollation", {});
  const isGrouped =
    Boolean(query.groupBy) ||
    (query.select !== undefined &&
      containsAggregateAst(query.select, config)) ||
    (query.having !== undefined && containsAggregateAst(query.having, config));

  let pushedOrderBy: OrderBySpec[] = [];
  let residualOrderBy = query.orderBy;

  if (
    !residualWhere &&
    !isGrouped &&
    query.orderBy &&
    query.orderBy.length > 0
  ) {
    trace?.begin();
    const specs = toOrderBySpecs(
      query.orderBy,
      (expr) => {
        const ref = extractQualifiedSourceField(
          expr,
          sourceIndexByName,
          policies,
          trace,
        );
        if (!ref) return null;
        return {
          field: `${sources[ref.sourceIdx].name}.${ref.field}`,
          isNumeric: !isCollationConflictField(ref.field, collation),
        };
      },
      collation,
      trace,
    );
    if (specs) {
      pushedOrderBy = specs;
      residualOrderBy = undefined;
    } else {
      trace?.keep("order_by", "unsupported_expression");
    }
  } else if (query.orderBy && query.orderBy.length > 0) {
    trace?.warn(
      "order_by",
      residualWhere ? "after_lua_where" : "join_rows_in_lua",
    );
  }

  const residualDistinct = Boolean(query.select) && (query.distinct ?? false);
  let pushedLimit: number | null = null;
  let pushedOffset = 0;
  let residualLimit = query.limit;
  let residualOffset = query.offset;

  if (
    !residualWhere &&
    !residualOrderBy &&
    !isGrouped &&
    !residualDistinct &&
    !query.select
  ) {
    pushedLimit = query.limit ?? null;
    pushedOffset = query.offset ?? 0;
    residualLimit = undefined;
    residualOffset = undefined;
  }

  if (trace) {
    // The index engine never groups or projects join rows.
    if (query.groupBy) trace.warn("group_by", "join_rows_in_lua");
    if (query.having) trace.warn("having", "join_rows_in_lua");
    if (query.select) trace.warn("select", "join_rows_in_lua");
    if (residualDistinct) trace.warn("distinct", "after_lua_select");
    // The stage that keeps `limit` and `offset` in Lua, first in pipeline order.
    const after: PlanNoteReason = residualWhere
      ? "after_lua_where"
      : isGrouped
        ? "join_rows_in_lua"
        : residualOrderBy
          ? "after_lua_order_by"
          : "after_lua_select";
    if (residualLimit !== undefined) trace.warn("limit", after);
    if (residualOffset !== undefined) trace.warn("offset", after);
  }

  const plan: JoinQuery = {
    sources: joinSources,
    edges,
    order_by: pushedOrderBy,
    limit: pushedLimit,
    offset: pushedOffset,
  };

  const residual: ResidualPlan = {
    where: residualWhere,
    orderBy: residualOrderBy,
    groupBy: query.groupBy,
    having: query.having,
    select: query.select,
    limit: residualLimit,
    offset: residualOffset,
    distinct: residualDistinct,
    isEmpty:
      !residualWhere &&
      !residualOrderBy &&
      !query.groupBy &&
      !query.having &&
      !query.select &&
      residualLimit === undefined &&
      residualOffset === undefined &&
      !residualDistinct,
  };

  return { plan, residual };
}
