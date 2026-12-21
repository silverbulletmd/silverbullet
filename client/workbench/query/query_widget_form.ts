/**
 * Edits behind the "Display as" options form: what each control writes into
 * a `WidgetSelect`. Absent options are Default, so clearing deletes the key.
 */
import {
  formValue,
  isRecord,
  LuaSource,
  type OptionRecord,
  type OptionValue,
  type WidgetSelect,
} from "./query_model.ts";
import type { OptionControl, QueryWidgetDef } from "./query_widgets.ts";

/** A select's value for an unset option */
export const AUTO = "";
/** A select's value for the option's `off` choice, stored as `false` */
export const OFF = "__off__";

/** Sets `key`; an emptied list goes back to the default, as widgets refuse empty lists */
export function setOption(
  sel: WidgetSelect,
  key: string,
  value: OptionValue,
): WidgetSelect {
  if (Array.isArray(value) && value.length === 0) return clearOption(sel, key);
  // A key already set keeps its place, so the written table keeps its layout
  return { ...sel, options: { ...sel.options, [key]: value } };
}

/** Unsets `key`; an option set in Lua is the page's to change, not the form's */
export function clearOption(sel: WidgetSelect, key: string): WidgetSelect {
  const v = sel.options[key];
  if (v === undefined || v instanceof LuaSource) return sel;
  const { [key]: _, ...options } = sel.options;
  return { ...sel, options };
}

/** The attribute an `attribute` option names, plain or wrapped as `{ attribute }` */
function attributeOf(value: OptionValue | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (isRecord(value) && typeof value.attribute === "string") {
    return value.attribute;
  }
  return undefined;
}

/** The select value showing an `attribute` option */
export function attributeChoice(value: OptionValue | undefined): string {
  if (value === false) return OFF;
  return attributeOf(value) ?? AUTO;
}

/** What picking `choice` stores; undefined clears the option */
export function fromAttributeChoice(
  control: { wrap: boolean },
  choice: string,
): OptionValue | undefined {
  if (choice === AUTO) return undefined;
  if (choice === OFF) return false;
  return control.wrap ? { attribute: choice } : choice;
}

/** Attribute names of the given types (all when null), plus `current` if missing */
export function attributeNames(
  attributes: { name: string }[],
  typeOf: (name: string) => string,
  types: readonly string[] | null,
  current?: string,
): string[] {
  const names = attributes
    .map((f) => f.name)
    .filter((n) => !types || types.includes(typeOf(n)));
  return current && !names.includes(current) ? [...names, current] : names;
}

/**
 * The attribute whose values an `attributeValues` option lists: the one its
 * `of` option names, or while that is Auto, the first of its types that has
 * enum values (an approximation of what the widget picks itself)
 */
export function valuesAttribute(
  def: QueryWidgetDef,
  sel: WidgetSelect,
  control: Extract<OptionControl, { kind: "attributeValues" }>,
  attributes: { name: string; enumValues?: string[] }[],
  typeOf: (name: string) => string,
): string | null {
  const named = attributeOf(formValue(sel, control.of));
  if (named) return named;
  const of = def.options.find((o) => o.key === control.of)?.control;
  const types: readonly string[] | null =
    of?.kind === "attribute" ? of.types : null;
  const found = attributes.find(
    (f) => f.enumValues && (!types || types.includes(typeOf(f.name))),
  );
  return found?.name ?? null;
}

/** An entry of a list option: a scalar, or a record with its `required` key */
export function entryValue(entry: OptionValue, required: string): string {
  if (isRecord(entry)) return String(entry[required] ?? "");
  return String(entry);
}

/**
 * Sets (or with false/"" removes) `key` on an entry; with `scalar`, an entry
 * left with only its `required` key goes back to a plain value
 */
export function setEntryProp(
  entry: OptionValue,
  required: string,
  key: string,
  value: string | boolean,
  scalar: boolean,
): OptionValue {
  const record: OptionRecord = isRecord(entry)
    ? { ...entry }
    : { [required]: entry };
  if (value === false || value === "") {
    delete record[key];
  } else {
    record[key] = value;
  }
  const keys = Object.keys(record);
  return scalar && keys.length === 1 && keys[0] === required
    ? record[required]
    : record;
}

/** Turns `value` on or off in an `enumList`, keeping the values' own order */
export function toggleListValue(
  list: OptionValue[] | undefined,
  value: string,
  all: string[],
): string[] {
  const on = new Set((list ?? []).map(String));
  if (on.has(value)) on.delete(value);
  else on.add(value);
  return all.filter((v) => on.has(v));
}

/** Sets one end of an hour range; an unset range starts as the whole day */
export function setHour(
  range: OptionValue | undefined,
  i: 0 | 1,
  hour: number,
): [number, number] {
  const next: [number, number] =
    Array.isArray(range) && range.length === 2
      ? [Number(range[0]), Number(range[1])]
      : [0, 24];
  next[i] = Math.min(24, Math.max(0, hour));
  return next;
}

/**
 * Sets (undefined: clears) an option of `def`. A list of enum values that
 * leaves out the value picked in an enum of the same values clears that enum
 * too, since the widget can't start on a choice it doesn't offer (Calendar's
 * `view` among its `views`).
 */
export function setWidgetOption(
  def: QueryWidgetDef,
  sel: WidgetSelect,
  key: string,
  value: OptionValue | undefined,
): WidgetSelect {
  let next =
    value === undefined ? clearOption(sel, key) : setOption(sel, key, value);
  const list = def.options.find((o) => o.key === key)?.control;
  const picked = formValue(next, key);
  if (list?.kind !== "enumList" || !Array.isArray(picked)) return next;
  const same = (values: (string | number)[]) =>
    values.length === list.values.length &&
    values.every((v) => list.values.includes(String(v)));
  for (const o of def.options) {
    const v = formValue(next, o.key);
    if (
      o.control?.kind === "enum" &&
      same(o.control.values) &&
      v !== undefined &&
      v !== false &&
      !picked.includes(v)
    ) {
      next = clearOption(next, o.key);
    }
  }
  return next;
}
