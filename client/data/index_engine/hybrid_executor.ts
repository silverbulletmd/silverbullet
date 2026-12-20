import type { Config } from "../../config.ts";
import { macrotaskYield, YIELD_EVERY_MS } from "../../space_lua/budget.ts";
import { evalExpression } from "../../space_lua/compiler/compile.ts";
import {
  applyQuery,
  distinctKey,
  type LuaCollectionQuery,
  normalizeSelectResults,
  planQuery,
} from "../../space_lua/query_collection.ts";
import {
  jsToLuaValue,
  LuaEnv,
  type LuaStackFrame,
  LuaTable,
  type LuaValue,
  luaKeys,
  singleResult,
} from "../../space_lua/runtime.ts";
import { SLIQ_NULL } from "../../space_lua/sliq_null.ts";
import {
  buildSourcePredicate,
  enrichIndexObject,
  type MultiKeyProjectionInfo,
  type PreparedSource,
  type ResidualPlan,
  type SinglePlan,
} from "./planner_source.ts";
import type {
  DocLocator,
  IndexTransport,
  ProjectField,
  QueryResponse,
} from "./query_plan.ts";

/** A single-source query, planned and ready to run (`runPlanned`). */
export type PlannedSingle = SinglePlan & {
  kind: "single";
  transport: IndexTransport;
  source: PreparedSource;
  query: LuaCollectionQuery;
  env: LuaEnv;
  sf: LuaStackFrame;
  config: Config;
};

/** A planned query as it runs: the plan plus how it reads its rows. */
type HybridRun = PlannedSingle & {
  /** The objects at `locators`, shaped as the collection returns rows. */
  hydrate(locators: DocLocator[]): Promise<any[]>;
};

const LOCATOR_CHUNK_SIZE = 500;

/** The plan's response for the `LOCATOR_CHUNK_SIZE` locators from `offset`. */
type LocatorChunks = (offset: number) => Promise<QueryResponse>;

/**
 * Reads the plan's locators a chunk at a time. An engine that pushes down
 * slices them itself; one that doesn't scans its whole source on every
 * call, so it is asked once and its locators are sliced here.
 */
function locatorChunks({ transport, plan }: HybridRun): LocatorChunks {
  if (transport.pushdown) {
    return (offset) =>
      transport.execute({
        kind: "single",
        ...plan,
        offset,
        limit: LOCATOR_CHUNK_SIZE,
      });
  }
  let all: Promise<QueryResponse> | undefined;
  return async (offset) => {
    all ??= transport.execute({ kind: "single", ...plan });
    const resp = await all;
    if (resp.kind !== "locators") return resp;
    return {
      ...resp,
      docs: resp.docs.slice(offset, offset + LOCATOR_CHUNK_SIZE),
    };
  };
}

/** Every locator a response names, overflow candidates included. */
export function responseLocators(resp: QueryResponse): DocLocator[] {
  return resp.kind === "locators"
    ? [...resp.docs, ...resp.overflow_candidates]
    : resp.kind === "overflow_bailout"
      ? resp.docs
      : [];
}

async function hydrateRows(
  { transport, source, config }: PlannedSingle,
  locators: DocLocator[],
): Promise<any[]> {
  if (locators.length === 0) return [];
  const out: any[] = [];
  for (const obj of await transport.hydrateLocators(locators)) {
    const row = enrichIndexObject(obj, source.spec, source.rows, config);
    if (row !== undefined) out.push(row);
  }
  return out;
}

function toSelectValue(val: unknown): LuaValue {
  if (val === null || val === undefined) {
    return SLIQ_NULL;
  }
  return jsToLuaValue(val);
}

function buildMultiKeyTable(
  rawObj: Record<string, any>,
  multiKey: MultiKeyProjectionInfo,
): LuaTable {
  const kt = new LuaTable();
  for (let i = 0; i < multiKey.rustFields.length; i++) {
    const rawVal = rawObj[multiKey.rustFields[i]] ?? null;
    const luaVal = jsToLuaValue(rawVal);
    kt.rawSetArrayIndex(i + 1, luaVal);
    const keyName = multiKey.keyNames[i];
    if (keyName) {
      void kt.rawSet(keyName, luaVal);
    }
  }
  return kt;
}

/**
 * A projected row as Lua's `select { k = v, ... }` builds it: a nil field
 * leaves its key out, and `normalizeSelectResults` then fills in SQL nulls
 * only for keys another row has.
 */
function projectedRowToLuaTable(row: Record<string, any>): LuaTable {
  const tbl = new LuaTable();
  for (const [k, v] of Object.entries(row)) {
    if (v !== null && v !== undefined) void tbl.rawSet(k, jsToLuaValue(v));
  }
  return tbl;
}

function recordToSelectLuaTable(
  row: Record<string, any>,
  multiKey?: MultiKeyProjectionInfo,
): LuaTable {
  const tbl = new LuaTable();
  const multiAliases = multiKey ? new Set(multiKey.aliases) : undefined;
  for (const [k, v] of Object.entries(row)) {
    if (
      multiKey &&
      multiAliases?.has(k) &&
      v !== null &&
      typeof v === "object" &&
      !Array.isArray(v)
    ) {
      void tbl.rawSet(
        k,
        buildMultiKeyTable(v as Record<string, any>, multiKey),
      );
    } else {
      void tbl.rawSet(k, toSelectValue(v));
    }
  }
  return tbl;
}

async function evalSelectForOverflowItem(
  item: any,
  query: LuaCollectionQuery,
  projectFields: ProjectField[] | null | undefined,
  env: LuaEnv,
  sf: LuaStackFrame,
): Promise<LuaValue> {
  const itemEnv = new LuaEnv(env);
  if (query.objectVariable) {
    itemEnv.setLocal(query.objectVariable, item);
  } else {
    itemEnv.setLocal("_", item);
    if (item && typeof item === "object") {
      for (const k of luaKeys(item)) {
        itemEnv.setLocal(
          k,
          item instanceof LuaTable ? item.rawGet(k) : (item as any)[k],
        );
      }
    }
  }
  const result = singleResult(await evalExpression(query.select!, itemEnv, sf));
  if (!(result instanceof LuaTable)) return result;

  if (projectFields) {
    for (const pf of projectFields) {
      const v = result.rawGet(pf.alias);
      if (v === null || v === undefined) {
        void result.rawSet(pf.alias, SLIQ_NULL);
      }
    }
  }
  for (const k of luaKeys(result)) {
    const v = result.rawGet(k);
    if (v === null || v === undefined) {
      void result.rawSet(k, SLIQ_NULL);
    }
  }
  return result;
}

export function hasPostWhereResidualStages(residual: ResidualPlan): boolean {
  return Boolean(
    residual.orderBy ||
      residual.groupBy ||
      residual.having ||
      residual.select ||
      residual.limit !== undefined ||
      residual.offset !== undefined ||
      residual.distinct,
  );
}

function buildPostWhereQuery(
  query: LuaCollectionQuery,
  residual: ResidualPlan,
): LuaCollectionQuery {
  return {
    objectVariable: query.objectVariable,
    orderBy: residual.orderBy,
    groupBy: residual.groupBy,
    having: residual.having,
    select: residual.select,
    limit: residual.limit,
    offset: residual.offset,
    distinct: residual.distinct,
  };
}

/**
 * The engine hit an error evaluating a pushed clause on `offending`: Space
 * Lua's `where` on that object throws the exact error with AST context. If
 * it doesn't (the error was in `having` or `min`/`max`), the whole query
 * runs in Lua.
 */
async function errorBailout(
  run: HybridRun,
  offending: DocLocator,
): Promise<any[]> {
  const { transport, source, query, env, sf, config } = run;
  const offendingDocs = await run.hydrate([offending]);
  if (offendingDocs.length > 0 && query.where) {
    await planQuery(query, env, sf).matches(offendingDocs[0]);
  }
  const allResp = await transport.execute({
    kind: "single",
    pred: buildSourcePredicate(source.spec, source.dataRootTags),
    strict_errors: false,
  });
  const allDocs = await run.hydrate(responseLocators(allResp));
  return applyQuery(allDocs, query, env, sf, config);
}

/** A bailout's rows, or undefined for a response the strategy reads on. */
async function bailout(
  run: HybridRun,
  resp: QueryResponse,
): Promise<any[] | undefined> {
  if (resp.kind === "error_bailout") return errorBailout(run, resp.offending);
  if (resp.kind === "overflow_bailout") {
    const docs = await run.hydrate(resp.docs);
    return applyQuery(docs, run.query, run.env, run.sf, run.config);
  }
  return undefined;
}

export async function filterDocsWithWhere(
  docs: any[],
  query: LuaCollectionQuery,
  env: LuaEnv,
  sf: LuaStackFrame,
  maxPass?: number,
): Promise<any[]> {
  if (!query.where) {
    return maxPass !== undefined ? docs.slice(0, maxPass) : docs;
  }
  const { matches } = planQuery(query, env, sf);
  const out: any[] = [];
  // Each match resolves as a microtask, so a long scan (every row of a
  // source on KV) would otherwise hold the main thread until it is done
  let lastYield = performance.now();
  for (const doc of docs) {
    if (performance.now() - lastYield >= YIELD_EVERY_MS) {
      await macrotaskYield();
      lastYield = performance.now();
    }
    if (await matches(doc)) {
      out.push(doc);
      if (maxPass !== undefined && out.length >= maxPass) {
        break;
      }
    }
  }
  return out;
}

/**
 * Whether a residual `where` and a `limit` are left without residual
 * sorts, groupings or `distinct`, so locators can be read a chunk at a time
 * until the limit is filled.
 */
function canStreamChunks({ plan, residual, query }: HybridRun): boolean {
  return (
    residual.where !== undefined &&
    !residual.orderBy &&
    !residual.groupBy &&
    !residual.having &&
    !residual.distinct &&
    (!plan.order_by || plan.order_by.length === 0) &&
    !plan.group_by &&
    !plan.project &&
    query.limit !== undefined &&
    query.limit > 0
  );
}

async function streamChunks(run: HybridRun): Promise<any[]> {
  const { query, residual, env, sf, config } = run;
  const chunks = locatorChunks(run);
  const need = (query.offset ?? 0) + query.limit!;
  const survivors: any[] = [];
  const residualWhereQuery: LuaCollectionQuery = {
    objectVariable: query.objectVariable,
    where: residual.where,
  };

  let chunkOffset = 0;
  let checkedOverflow = false;

  while (survivors.length < need) {
    const resp = await chunks(chunkOffset);
    const bailed = await bailout(run, resp);
    if (bailed) return bailed;
    if (resp.kind !== "locators") {
      throw new Error(
        `Unexpected response kind '${resp.kind}' during chunked locator streaming`,
      );
    }

    const [batchDocs, overflowDocs] = await Promise.all([
      run.hydrate(resp.docs),
      checkedOverflow ? [] : run.hydrate(resp.overflow_candidates),
    ]);

    if (!checkedOverflow) {
      checkedOverflow = true;
      if (overflowDocs.length > 0) {
        survivors.push(
          ...(await filterDocsWithWhere(overflowDocs, query, env, sf)),
        );
      }
    }

    if (survivors.length < need && batchDocs.length > 0) {
      const remaining = need - survivors.length;
      const passingBatch = await filterDocsWithWhere(
        batchDocs,
        residualWhereQuery,
        env,
        sf,
        remaining,
      );
      survivors.push(...passingBatch);
    }

    chunkOffset += LOCATOR_CHUNK_SIZE;
    if (chunkOffset >= resp.total_matched || resp.docs.length === 0) {
      break;
    }
  }

  if (hasPostWhereResidualStages(residual)) {
    return applyQuery(
      survivors,
      buildPostWhereQuery(query, residual),
      env,
      sf,
      config,
    );
  }
  return survivors;
}

/**
 * Whether only a row-wise `select` and/or `distinct`, with `limit`/`offset`,
 * are left for Lua, so rows can be read in the engine's order until the
 * limit is filled. Rows past that point never run `select`, and
 * `normalizeSelectResults` sees only the rows read.
 */
function canStreamSelect({ plan, residual, query }: HybridRun): boolean {
  return (
    residual.where === undefined &&
    !residual.orderBy &&
    !residual.groupBy &&
    !residual.having &&
    (residual.select !== undefined || residual.distinct) &&
    residual.limit !== undefined &&
    residual.limit > 0 &&
    !plan.group_by &&
    !plan.aggregates &&
    !plan.project &&
    query.limit !== undefined
  );
}

/** How many locators to hydrate and select at a time. */
const SELECT_BATCH_MIN = 16;

async function streamSelect(run: HybridRun): Promise<any[] | undefined> {
  const { query, residual, env, sf, config } = run;
  const lua = planQuery(buildPostWhereQuery(query, residual), env, sf, config);
  // A `select` that isn't row-wise (an aggregate) needs every row
  if (residual.select !== undefined && !lua.select) return undefined;

  const chunks = locatorChunks(run);
  const limit = residual.limit!;
  const need = (residual.offset ?? 0) + limit;
  const batchSize = Math.max(SELECT_BATCH_MIN, need);
  const selected: any[] = [];
  const seen = new Set<unknown>();
  let finished: any[] | undefined;
  const filled = () =>
    (residual.distinct ? seen.size : selected.length) >= need;

  const take = async (
    locators: DocLocator[],
    undecided = false,
  ): Promise<boolean> => {
    for (let i = 0; i < locators.length; i += batchSize) {
      let docs = await run.hydrate(locators.slice(i, i + batchSize));
      // The engine couldn't decide the pushed `where` for these: Lua does
      if (undecided) docs = await filterDocsWithWhere(docs, query, env, sf);
      for (const doc of docs) {
        const value = lua.select ? await lua.select(doc) : doc;
        selected.push(value);
        if (residual.distinct) seen.add(distinctKey(value));
        if (filled()) {
          // `finish` may merge rows `seen` kept apart: then read on
          const results = await lua.finish(selected.slice());
          if (results.length >= limit) {
            finished = results;
            return true;
          }
        }
      }
    }
    return false;
  };

  let chunkOffset = 0;
  let checkedOverflow = false;
  while (true) {
    const resp = await chunks(chunkOffset);
    const bailed = await bailout(run, resp);
    if (bailed) return bailed;
    if (resp.kind !== "locators") {
      throw new Error(
        `Unexpected response kind '${resp.kind}' during select streaming`,
      );
    }

    // Overflow candidates only come without an engine sort (it bails out
    // instead). Like the chunked path, they go first, in no defined order.
    if (!checkedOverflow) {
      checkedOverflow = true;
      if (await take(resp.overflow_candidates, true)) return finished;
    }
    if (await take(resp.docs)) return finished;

    chunkOffset += LOCATOR_CHUNK_SIZE;
    if (chunkOffset >= resp.total_matched || resp.docs.length === 0) {
      break;
    }
  }
  return lua.finish(selected);
}

type ResponseOf<K extends QueryResponse["kind"]> = Extract<
  QueryResponse,
  { kind: K }
>;

function decodeGroups(resp: ResponseOf<"groups">, run: HybridRun): any[] {
  const { scalarProjectAlias: alias, multiKeyProjection: multiKey } =
    run.residual;
  return resp.groups.map((row) => {
    if (!alias) return recordToSelectLuaTable(row, multiKey);
    const val = row[alias];
    if (
      multiKey?.aliases.includes(alias) &&
      val !== null &&
      typeof val === "object" &&
      !Array.isArray(val)
    ) {
      return buildMultiKeyTable(val as Record<string, any>, multiKey);
    }
    return jsToLuaValue(val ?? null);
  });
}

export function projectedRows(
  rows: ResponseOf<"projected">["rows"],
  alias?: string,
): LuaValue[] {
  return rows.map((row) =>
    alias ? jsToLuaValue(row[alias] ?? null) : projectedRowToLuaTable(row),
  );
}

async function decodeProjected(
  resp: ResponseOf<"projected">,
  run: HybridRun,
): Promise<any[]> {
  const { plan, query, env, sf } = run;
  const alias = run.residual.scalarProjectAlias;
  const out = projectedRows(resp.rows, alias);

  if (resp.overflow_candidates.length > 0 && query.select) {
    const overflowDocs = await run.hydrate(resp.overflow_candidates);
    const passing = await filterDocsWithWhere(overflowDocs, query, env, sf);
    for (const doc of passing) {
      if (plan.limit !== null && plan.limit !== undefined) {
        if (out.length >= plan.limit) break;
      }
      out.push(
        await evalSelectForOverflowItem(doc, query, plan.project, env, sf),
      );
    }
  }
  return alias ? out : normalizeSelectResults(out);
}

async function decodeLocators(
  resp: ResponseOf<"locators">,
  run: HybridRun,
): Promise<any[]> {
  const { plan, residual, query, env, sf, config } = run;
  const [docs, overflowDocs] = await Promise.all([
    run.hydrate(resp.docs),
    run.hydrate(resp.overflow_candidates),
  ]);

  let combined: any[];
  if (residual.where) {
    const residualWhereQuery: LuaCollectionQuery = {
      objectVariable: query.objectVariable,
      where: residual.where,
    };
    const [passingDocs, passingOverflow] = await Promise.all([
      filterDocsWithWhere(docs, residualWhereQuery, env, sf),
      filterDocsWithWhere(overflowDocs, query, env, sf),
    ]);
    combined = [...passingDocs, ...passingOverflow];
  } else if (overflowDocs.length > 0) {
    const passingOverflow = await filterDocsWithWhere(
      overflowDocs,
      query,
      env,
      sf,
    );
    combined = [...docs, ...passingOverflow];
  } else {
    combined = docs;
  }

  if (hasPostWhereResidualStages(residual)) {
    return applyQuery(
      combined,
      buildPostWhereQuery(query, residual),
      env,
      sf,
      config,
    );
  }
  if (plan.limit !== null && plan.limit !== undefined) {
    return combined.slice(0, plan.limit);
  }
  return combined;
}

/** How each response to a one-shot plan becomes rows. */
const DECODE: {
  [K in QueryResponse["kind"]]?: (
    resp: ResponseOf<K>,
    run: HybridRun,
  ) => any[] | Promise<any[]>;
} = {
  groups: decodeGroups,
  projected: decodeProjected,
  locators: decodeLocators,
};

async function runOnce(run: HybridRun): Promise<any[]> {
  const resp = await run.transport.execute({ kind: "single", ...run.plan });
  const bailed = await bailout(run, resp);
  if (bailed) return bailed;
  const decode = DECODE[resp.kind] as
    | ((resp: QueryResponse, run: HybridRun) => any[] | Promise<any[]>)
    | undefined;
  if (!decode) throw new Error(`Unexpected response kind '${resp.kind}'`);
  return decode(resp, run);
}

/** Runs a planned single-source query: streamed when it can stop early. */
export async function runSingle(planned: PlannedSingle): Promise<any[]> {
  const run: HybridRun = {
    ...planned,
    hydrate: (locators) => hydrateRows(planned, locators),
  };
  if (canStreamSelect(run)) {
    const streamed = await streamSelect(run);
    if (streamed) return streamed;
  }
  if (canStreamChunks(run)) return streamChunks(run);
  return runOnce(run);
}
