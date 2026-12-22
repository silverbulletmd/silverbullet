/**
 * The query builder's model: what the user picked, from which the query text
 * is generated (`query_text.ts`).
 */
import {
  type AttributeInfo,
  type AttributeType,
  effectiveType,
  isLuaName,
} from "./query_attributes.ts";
import { type QuerySource, sourceType } from "./query_from.ts";
import type { Filter, OperatorType } from "./query_ops.ts";

/** What a sort orders by */
export type SortBy =
  | { kind: "attribute"; attribute: string }
  | { kind: "expr"; lua: string }
  /** While grouped: the group key of this attribute */
  | { kind: "groupKey"; attribute: string }
  /** While grouped: the group column with this id */
  | { kind: "column"; id: string };

export type Sort = { by: SortBy; desc: boolean; nulls?: "first" | "last" };

export type TableColumn = {
  /** Stable while the column is edited or moved */
  id: string;
  header: string;
  kind: "attribute" | "link" | "expr";
  value: string;
};

/** A column of grouped results: a group key, or an aggregate over each group */
export type GroupColumn = {
  /** Stable while the column is renamed or moved, so a sort can refer to it */
  id: string;
  header: string;
} & (
  | { kind: "key"; attribute: string }
  | {
      kind: "agg";
      agg: string;
      attribute: string;
      sorted: boolean;
      where?: string;
    }
);

export type ListSelect = { template: string } | { custom: string };

export type OptionValue =
  | string
  | number
  | boolean
  | OptionValue[]
  | OptionRecord;

export type OptionRecord = { [key: string]: OptionValue };

export function isRecord(v: OptionValue | undefined): v is OptionRecord {
  return typeof v === "object" && !Array.isArray(v);
}

/** An option the form can't edit, kept as the Lua source it was read as */
export class LuaSource {
  constructor(readonly source: string) {}
}

export type WidgetSelect = {
  mode: "widget";
  widget: string;
  /** Copied from the definition so text can be generated if it disappears */
  call: string;
  /** In the order they were read (new ones last), so editing keeps the layout */
  options: Record<string, OptionValue | LuaSource>;
};

/** An option's value as the form sees it: undefined when unset or Lua-only */
export function formValue(
  sel: WidgetSelect,
  key: string,
): OptionValue | undefined {
  const v = sel.options[key];
  return v instanceof LuaSource ? undefined : v;
}

export type QuerySelect =
  | { mode: "table"; columns: TableColumn[] }
  | { mode: "list"; list: ListSelect }
  | WidgetSelect;

export type QueryModel = {
  source: QuerySource;
  /** The objects' variable (`from t = …`); null for `from index.tasks()`, where `_` is the object */
  binding: string | null;
  filters: Filter[];
  /** The group keys; a group key needn't have a column */
  group: string[];
  sorts: Sort[];
  select: QuerySelect;
  /** Used instead of `select` while grouped */
  groupColumns: GroupColumn[];
  limit: number | null;
  overrides: Record<string, AttributeType>;
};

/** The variable the query's Lua uses for each object */
export function objectVar(m: QueryModel): string {
  return m.binding ?? "_";
}

export function bindingVar(tag: string): string {
  if (tag === "task") return "t";
  const first = tag[0]?.toLowerCase() ?? "";
  return /[a-z]/.test(first) ? first : "o";
}

let lastId = 0;

/** An id for a column, unique for the session */
export function newId(): string {
  return `c${++lastId}`;
}

/**
 * Lua reading `path` from the object `v`. A nested path reads each record
 * first, `(t.a and t.a.b)`, so an object without the record gives nil
 * rather than an error.
 */
export function attributeAccess(v: string, path: string): string {
  const steps = path
    .split(".")
    .map((seg) => (isLuaName(seg) ? `.${seg}` : `[${JSON.stringify(seg)}]`));
  if (steps.length === 1) return v + steps[0];
  const prefixes = steps.map((_, i) => v + steps.slice(0, i + 1).join(""));
  return `(${prefixes.join(" and ")})`;
}

/** The type `name` is treated as: its override, else its inferred type */
export function attributeType(
  m: QueryModel,
  attributes: AttributeInfo[],
  name: string,
): OperatorType {
  const f = attributes.find((x) => x.name === name);
  return f ? effectiveType(f, m.overrides[name]) : "text";
}

/** Values to pick from: one-of values, list items or seen values, with counts */
export function attributeChoices(
  attributes: AttributeInfo[],
  name: string,
): [string, number][] {
  const f = attributes.find((x) => x.name === name);
  if (!f) return [];
  if (f.enumValues) {
    const counts = new Map(f.values);
    return f.enumValues.map((v) => [v, counts.get(v) ?? 0]);
  }
  return f.values;
}

export function attributeColumn(attribute: string): TableColumn {
  return {
    id: newId(),
    header: attribute,
    kind: "attribute",
    value: attribute,
  };
}

export function tableColumns(attributes: AttributeInfo[]): TableColumn[] {
  const pages = arePages(attributes);
  return attributes
    .filter((f) => !f.system)
    .map((f) =>
      // A page's name is almost always wanted as a link to it
      pages && f.name === "name"
        ? { ...attributeColumn(f.name), kind: "link" as const }
        : attributeColumn(f.name),
    );
}

/** Whether the sampled objects are pages: their root `tag` is `page` throughout */
function arePages(attributes: AttributeInfo[]): boolean {
  const tag = attributes.find((f) => f.name === "tag");
  return !!tag?.values.length && tag.values.every(([v]) => v === "page");
}

export function emptyModel(
  source: QuerySource,
  attributes: AttributeInfo[],
): QueryModel {
  // Declared attributes no sampled object has would only add empty columns
  const sampled = attributes.some((f) => f.present > 0);
  return {
    source,
    binding: bindingVar(sourceType(source)),
    filters: [],
    group: [],
    sorts: [],
    select: {
      mode: "table",
      columns: tableColumns(
        sampled ? attributes.filter((f) => f.present > 0) : attributes,
      ),
    },
    groupColumns: [],
    limit: null,
    overrides: {},
  };
}
