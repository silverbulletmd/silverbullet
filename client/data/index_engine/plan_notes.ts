import type { LuaExpression } from "../../space_lua/ast.ts";
import { prettyPrintExpression } from "../../space_lua/pretty_print.ts";

/** A clause of a `query[[...]]`, as the planner reports it. */
export type PlanClause =
  | "from"
  | "where"
  | "order_by"
  | "group_by"
  | "having"
  | "select"
  | "limit"
  | "offset"
  | "distinct"
  | "join";

/** Why part of a query stays in Lua. Stable codes: tools and tests match on them. */
export type PlanNoteReason =
  | "metatable_field"
  | "prose_field"
  | "relation_payload_field"
  | "page_field"
  | "not_a_field"
  | "non_literal_value"
  | "unsupported_range_value"
  | "function_call"
  | "unsupported_operator"
  | "unsupported_expression"
  | "nested_too_deep"
  | "order_using"
  | "order_by_projected"
  | "collation"
  | "select_shape"
  | "aggregate_overridden"
  | "unsupported_aggregate"
  | "group_without_select"
  | "not_grouped_field"
  | "grouped_in_lua"
  | "no_pushdown_for_source"
  | "short_circuit"
  | "after_lua_where"
  | "after_lua_order_by"
  | "after_lua_select"
  | "whole_object_distinct"
  | "no_join_edge"
  | "join_source_unsupported"
  | "unsupported_join_condition"
  | "throws_in_join"
  | "join_rows_in_lua"
  | "join_projection"
  | "source_not_index"
  | "source_not_explainable"
  | "kv_engine"
  | "kv_join"
  | "limit_not_evaluated";

export const REASON_MESSAGES: Record<PlanNoteReason, string> = {
  metatable_field:
    "Reads a field of a tag with a metatable, which may compute it, so only Lua can read it.",
  prose_field:
    "Reads a text field (like `name`, `text` or `body`) that the index engine doesn't keep for this source.",
  relation_payload_field:
    "Reads a link's `snippet` or `range`, which the index engine doesn't keep for this source.",
  page_field:
    "Reads `page`, which the index engine doesn't keep for this source.",
  not_a_field:
    "Isn't a plain field of the object, so the index engine can't look it up.",
  non_literal_value:
    "Compares with a value that isn't a fixed string, number, boolean or nil.",
  unsupported_range_value:
    "Compares with `<`, `<=`, `>` or `>=` against a value that isn't a string or number.",
  function_call: "Calls a function, which the index engine can't evaluate.",
  unsupported_operator: "Uses an operator the index engine can't evaluate.",
  unsupported_expression: "Uses an expression the index engine can't evaluate.",
  nested_too_deep:
    "Reads a field nested more than three levels deep, which the index engine doesn't follow.",
  order_using:
    "Sorts with a custom `using` comparison, which only Lua can run.",
  order_by_projected:
    "Sorts by a name that `select` also defines, which the index engine can't map back to a group key or aggregate.",
  collation: "Sorts text with the space's collation, which only Lua applies.",
  select_shape:
    "Builds a table with positional or repeated keys, which the index engine can't project.",
  aggregate_overridden:
    "Uses an aggregate this space redefines, so only Lua computes it.",
  unsupported_aggregate:
    "Uses an aggregate (or an aggregate form) the index engine doesn't support.",
  group_without_select:
    "Groups without `select`, so it returns whole groups of objects, which only Lua builds.",
  not_grouped_field:
    "Refers to a value that is neither a `group by` key nor a supported aggregate.",
  grouped_in_lua:
    "Stays in Lua because the grouped query runs as one unit and part of it runs in Lua.",
  no_pushdown_for_source:
    "This source reshapes objects after reading them. Lua checks the resulting rows even when the index narrows the candidates.",
  short_circuit:
    "Stays in Lua so `and` keeps evaluating left to right after a condition that runs in Lua.",
  after_lua_where: "Stays in Lua because part of `where` does.",
  after_lua_order_by: "Stays in Lua because `order by` does.",
  after_lua_select: "Stays in Lua because `select` does.",
  whole_object_distinct:
    "`select` returns whole objects, and only Lua compares whole objects for `distinct`.",
  no_join_edge:
    "No condition links the sources in a way the index engine can join on, so the join runs in Lua.",
  join_source_unsupported:
    "One of the sources can't be joined in the index engine, so the join runs in Lua.",
  unsupported_join_condition:
    "Relates the sources in a way the index engine can't join on: it joins on `==`, `table.includes` or `startsWith` between top-level fields.",
  throws_in_join:
    "Can raise an error on some objects, which the index engine doesn't report while filtering a join source, so it runs in Lua.",
  join_rows_in_lua:
    "Grouping and expressions that need the joined objects run in Lua.",
  join_projection:
    "Lua aligns missing columns across the joined rows before removing duplicates and applying the page limits.",
  source_not_index:
    "The source isn't an index query, so the whole query runs in Lua.",
  source_not_explainable:
    "The explainer only looks into `index.<name>(...)` sources with literal or variable arguments, so how this query runs is unknown. Write the source that way to see its plan.",
  kv_engine:
    "This space's index runs on the KV engine, which only reads the source's objects; every clause runs in Lua.",
  kv_join:
    "Joins run as a full cross product in Lua on the KV engine; expect this to be slow on large tags.",
  limit_not_evaluated:
    "Couldn't be worked out as a number while explaining, so the plan leaves it out.",
};

export type PlanNote = {
  clause: PlanClause;
  reason: PlanNoteReason;
  message: string;
  /** The part's Lua text, when the note is about one expression. */
  expr?: string;
};

/**
 * Collects why parts of a query stay in Lua. Helpers call `why()` when they
 * give up on something; the clause-level code calls `begin()` before trying a
 * part and `keep()` only once that part really stays in Lua, so reasons from
 * forms that were tried and then abandoned never become notes.
 */
export class PlanTrace {
  notes: PlanNote[] = [];
  private pending: PlanNoteReason | undefined;

  /** Record why the current attempt gave up; the last call wins. */
  why(reason: PlanNoteReason): void {
    this.pending = reason;
  }

  /** Start a new part: forget any reason left over from earlier attempts. */
  begin(): void {
    this.pending = undefined;
  }

  /** The current part stays in Lua: note the pending reason, or `fallback`. */
  keep(
    clause: PlanClause,
    fallback: PlanNoteReason,
    expr?: LuaExpression,
  ): void {
    const reason = this.pending ?? fallback;
    this.pending = undefined;
    this.notes.push({
      clause,
      reason,
      message: REASON_MESSAGES[reason],
      ...(expr ? { expr: prettyPrintExpression(expr) } : {}),
    });
  }

  /** Note `reason` for `clause` directly, ignoring any pending reason. */
  warn(clause: PlanClause, reason: PlanNoteReason): void {
    this.notes.push({ clause, reason, message: REASON_MESSAGES[reason] });
  }
}

/** A trace that records nothing: what a run plans with. */
class NoTrace extends PlanTrace {
  override why(): void {}
  override begin(): void {}
  override keep(): void {}
  override warn(): void {}
}

export const NO_TRACE: PlanTrace = new NoTrace();
