/**
 * Reads a widget call, `F(query[[…]], { … })`, into a `WidgetSelect`: the
 * reverse of `query_widget_lua.ts`. An option the form has a control for,
 * written as plain literals, becomes its value; anything else is kept as its
 * Lua source.
 */

import type {
  LuaExpression,
  LuaTableConstructor,
} from "../../space_lua/ast.ts";
import { hasLuaComment } from "../../space_lua/directive_scan.ts";
import {
  LuaSource,
  type OptionRecord,
  type OptionValue,
  type WidgetSelect,
} from "./query_model.ts";
import { refuse } from "./query_refuse.ts";
import type {
  OptionControl,
  QueryWidgetDef,
  WidgetOptionDef,
} from "./query_widgets.ts";

/** A `F(query[[…]], …)` call, before its function is looked up */
export type WidgetCall = {
  name: string;
  args: LuaExpression[];
  from: number;
  to: number;
};

/** `slice` gives the source text between two of the parser's positions */
export function readWidgetCall(
  call: WidgetCall,
  widgets: QueryWidgetDef[],
  slice: (from: number, to: number) => string,
): { def: QueryWidgetDef; select: WidgetSelect } {
  const def = widgets.find((d) => d.call === call.name);
  if (!def) refuse(`${call.name} isn't a query widget the builder knows`);
  const src = (n: LuaExpression) => slice(n.ctx.from ?? 0, n.ctx.to ?? 0);
  // Saving rewrites everything in the call but the query, losing comments
  const [query] = call.args;
  const around =
    slice(call.from, query.ctx.from ?? 0) + slice(query.ctx.to ?? 0, call.to);
  if (hasLuaComment(around)) refuse("its options have comments");
  const select: WidgetSelect = {
    mode: "widget",
    widget: def.name,
    call: def.call,
    options: {},
  };
  if (call.args.length === 1) return { def, select };
  const table = call.args[1];
  if (call.args.length > 2 || table.type !== "TableConstructor") {
    refuse(`The builder can only show ${call.name}(query[[…]], { … })`);
  }
  for (const { key, value } of optionFields(table)) {
    if (key in select.options) refuse(`its options repeat ${key}`);
    const option = def.options.find((o) => o.key === key);
    const read =
      option && plainLiterals(value, src)
        ? optionValue(option, value)
        : undefined;
    select.options[key] = read ?? new LuaSource(src(value));
  }
  return { def, select };
}

/**
 * Whether the literals in `node` are written so that writing their value
 * back means the same: no escapes, no hex or exponent numbers
 */
function plainLiterals(
  node: unknown,
  src: (n: LuaExpression) => string,
): boolean {
  if (!node || typeof node !== "object") return true;
  const n = node as LuaExpression;
  if (n.type === "String" && src(n).includes("\\")) return false;
  if (n.type === "Number" && !/^\d+$/.test(src(n))) return false;
  return Object.entries(node).every(
    ([k, v]) =>
      k === "ctx" ||
      (Array.isArray(v)
        ? v.every((x) => plainLiterals(x, src))
        : plainLiterals(v, src)),
  );
}

/** The options table's fields as key and value; positional fields refused */
function optionFields(
  table: LuaTableConstructor,
): { key: string; value: LuaExpression }[] {
  return table.fields.map((f) => {
    if (f.type === "PropField") return { key: f.key, value: f.value };
    if (f.type === "DynamicField" && f.key.type === "String") {
      return { key: f.key.value, value: f.value };
    }
    refuse("Every widget option needs a name");
  });
}

/** A literal's value: strings, numbers (negative too) and booleans */
function literal(node: LuaExpression): string | number | boolean | undefined {
  switch (node.type) {
    case "String":
    case "Number":
    case "Boolean":
      return node.value;
    case "Unary":
      return node.operator === "-" && node.argument.type === "Number"
        ? -node.argument.value
        : undefined;
    default:
      return undefined;
  }
}

/** A table's positional values; undefined when it has named fields */
function listOf(node: LuaExpression): LuaExpression[] | undefined {
  if (node.type !== "TableConstructor") return undefined;
  const items: LuaExpression[] = [];
  for (const f of node.fields) {
    if (f.type !== "ExpressionField") return undefined;
    items.push(f.value);
  }
  return items;
}

function recordOf(
  node: LuaExpression,
): Record<string, string | number | boolean> | undefined {
  if (node.type !== "TableConstructor") return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const f of node.fields) {
    if (f.type !== "PropField") return undefined;
    const v = literal(f.value);
    if (v === undefined) return undefined;
    out[f.key] = v;
  }
  return out;
}

/** A record of `required` plus extras of their declared types */
function recordWith(
  node: LuaExpression,
  required: string,
  extras: Record<string, "string" | "boolean">,
): OptionRecord | undefined {
  const r = recordOf(node);
  if (!r || typeof r[required] !== "string") return undefined;
  for (const [k, v] of Object.entries(r)) {
    if (k !== required && typeof v !== extras[k]) return undefined;
  }
  return r;
}

function every<T>(
  items: LuaExpression[] | undefined,
  read: (n: LuaExpression) => T | undefined,
): T[] | undefined {
  if (!items) return undefined;
  const out: T[] = [];
  for (const n of items) {
    const v = read(n);
    if (v === undefined) return undefined;
    out.push(v);
  }
  return out;
}

/** The form's value for an option written as `node`, or undefined to keep it opaque */
function optionValue(
  option: WidgetOptionDef,
  node: LuaExpression,
): OptionValue | undefined {
  const v = literal(node);
  if (v === false && option.off !== undefined) return false;
  return option.control ? controlValue(option.control, node, v) : undefined;
}

function controlValue(
  control: OptionControl,
  node: LuaExpression,
  v: string | number | boolean | undefined,
): OptionValue | undefined {
  switch (control.kind) {
    case "string":
    case "date":
      return typeof v === "string" ? v : undefined;
    case "number":
      return typeof v === "number" ? v : undefined;
    case "boolean":
      return typeof v === "boolean" ? v : undefined;
    case "enum":
      return (typeof v === "string" || typeof v === "number") &&
        control.values.includes(v)
        ? v
        : undefined;
    case "enumList":
      return every(listOf(node), (n) => {
        const s = literal(n);
        return typeof s === "string" && control.values.includes(s)
          ? s
          : undefined;
      });
    case "attribute":
      if (!control.wrap) return typeof v === "string" ? v : undefined;
      return recordWith(node, "attribute", {});
    case "attributeValues":
      return every(listOf(node), (n): OptionValue | undefined => {
        const s = literal(n);
        if (typeof s === "string") return s;
        return recordWith(n, "value", control.extras);
      });
    case "fields":
      return every(listOf(node), (n) =>
        recordWith(n, "attribute", control.extras),
      );
    case "hourRange": {
      const range = every(listOf(node), (n) => {
        const h = literal(n);
        return typeof h === "number" ? h : undefined;
      });
      return range?.length === 2 ? range : undefined;
    }
  }
}
