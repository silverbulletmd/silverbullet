/**
 * One shape for the column lists the query editor shows: a plain table's
 * `select` columns and a widget's field list (`queryWidget.fields`). Both
 * render through `ColumnEditor`; an adapter translates each side's items to
 * rows and applies a row's changes back.
 */
import type { AttributeInfo } from "./query_attributes.ts";
import { changeColumnKind } from "./query_edits.ts";
import {
  attributeColumn,
  isRecord,
  type OptionValue,
  type TableColumn,
  tableColumns,
} from "./query_model.ts";
import { entryValue, setEntryProp } from "./query_widget_form.ts";

export type ColumnKind = TableColumn["kind"];

export type ColumnRow = {
  key: string;
  kind: ColumnKind;
  /** An attribute name, or the Lua of an expression column */
  value: string;
  /** Empty: the column is labelled with its attribute */
  label: string;
  flags: Record<string, boolean>;
};

export type ColumnChange =
  | { kind: ColumnKind }
  | { value: string }
  | { label: string }
  | { flag: string; on: boolean };

export type ColumnAdapter<T> = {
  toRow: (item: T, i: number) => ColumnRow;
  apply: (item: T, change: ColumnChange) => T;
  /** A new row, for "+ Column" */
  create: () => T;
  /** The schema's attributes not in `items` yet, for "+ All schema attributes" */
  missing: (items: T[]) => T[];
};

/**
 * A plain table's columns. `v` is the query's object variable, used when a
 * column becomes an expression.
 */
export function tableAdapter(
  v: string,
  firstAttribute: string,
  attributes: AttributeInfo[],
): ColumnAdapter<TableColumn> {
  return {
    toRow: (c) => ({
      key: c.id,
      kind: c.kind,
      value: c.value,
      label: c.header === c.value ? "" : c.header,
      flags: {},
    }),
    apply: (c, change) => {
      if ("kind" in change) {
        return changeColumnKind(c, change.kind, v, firstAttribute);
      }
      if ("value" in change) {
        const custom = c.header !== "" && c.header !== c.value;
        return { ...c, value: change.value, header: custom ? c.header : "" };
      }
      if ("label" in change) return { ...c, header: change.label };
      return c;
    },
    create: () => attributeColumn(firstAttribute),
    missing: (columns) =>
      tableColumns(attributes).filter(
        (n) => !columns.some((c) => c.kind !== "expr" && c.value === n.value),
      ),
  };
}

/** A widget's field list: plain names or `{ attribute, label?, flags… }` */
export function fieldAdapter(
  flags: string[],
  firstAttribute: string,
  attributes: AttributeInfo[],
): ColumnAdapter<OptionValue> {
  const set = (e: OptionValue, key: string, value: string | boolean) =>
    setEntryProp(e, "attribute", key, value, false);
  return {
    toRow: (e, i) => {
      const record = isRecord(e) ? e : {};
      return {
        key: String(i),
        kind: "attribute",
        value: entryValue(e, "attribute"),
        label: typeof record.label === "string" ? record.label : "",
        flags: Object.fromEntries(flags.map((f) => [f, record[f] === true])),
      };
    },
    apply: (e, change) => {
      if ("value" in change) return set(e, "attribute", change.value);
      if ("label" in change) return set(e, "label", change.label);
      if ("flag" in change) return set(e, change.flag, change.on);
      return e;
    },
    create: () => ({ attribute: firstAttribute }),
    missing: (list) => {
      const present = list.map((e) => entryValue(e, "attribute"));
      return attributes
        .filter((a) => !a.system && !present.includes(a.name))
        .map((a) => ({ attribute: a.name }));
    },
  };
}
