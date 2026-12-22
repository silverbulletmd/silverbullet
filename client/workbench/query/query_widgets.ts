/**
 * Query widget definitions (`queryWidget.define`) read from config into the
 * shapes the "Display as" picker and its option form work with.
 */
import type { Client } from "../../client.ts";
import { LuaStackFrame, luaValueToJS } from "../../space_lua/runtime.ts";
import type { AttributeType } from "./query_attributes.ts";
import type { OptionValue } from "./query_model.ts";

export type ExtraType = "string" | "boolean";

export type OptionControl =
  | { kind: "string" }
  | { kind: "number" }
  | { kind: "boolean" }
  | { kind: "date" }
  | { kind: "enum"; values: (string | number)[]; labels?: string[] }
  | { kind: "enumList"; values: string[] }
  | { kind: "attribute"; types: AttributeType[] | null; wrap: boolean }
  | {
      kind: "attributeValues";
      of: string;
      extras: Record<string, ExtraType>;
    }
  | {
      kind: "fields";
      extras: Record<string, ExtraType>;
      /** What one row is called ("field", "column") */
      item: string;
    }
  | { kind: "hourRange" };

export type WidgetOptionDef = {
  key: string;
  label: string;
  auto?: string;
  /** The schema's `default`: what the option is while unset */
  default?: OptionValue;
  advanced: boolean;
  off?: string;
  /** null: the option can only be set in Lua */
  control: OptionControl | null;
};

export type QueryWidgetDef = {
  name: string;
  label: string;
  call: string;
  icon?: string;
  description?: string;
  /** Heading the widget is listed under in the picker's menu */
  category?: string;
  options: WidgetOptionDef[];
};

const attributeTypes = new Set<string>([
  "text",
  "enum",
  "number",
  "boolean",
  "date",
  "datetime",
  "list",
  "pagelink",
  "url",
  "record",
  "mixed",
]);

type Schema = Record<string, any>;

function isObject(v: unknown): v is Schema {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function extrasOf(items: unknown): Record<string, ExtraType> {
  const extras: Record<string, ExtraType> = {};
  const props = isObject(items) ? items.properties : undefined;
  if (isObject(props)) {
    for (const [key, prop] of Object.entries(props)) {
      const type = isObject(prop) ? prop.type : undefined;
      if (type === "string" || type === "boolean") {
        extras[key] = type;
      }
    }
  }
  return extras;
}

/** Maps an option's JSON schema to a form control; null when only Lua can set it. */
export function controlFor(schema: unknown): OptionControl | null {
  if (!isObject(schema)) {
    return null;
  }
  switch (schema.format) {
    case "sb-attribute": {
      const types = Array.isArray(schema.types)
        ? schema.types.filter(
            (t): t is AttributeType =>
              typeof t === "string" && attributeTypes.has(t),
          )
        : null;
      return { kind: "attribute", types, wrap: schema.wrap === "attribute" };
    }
    case "sb-attribute-values":
      return typeof schema.of === "string"
        ? {
            kind: "attributeValues",
            of: schema.of,
            extras: extrasOf(schema.items),
          }
        : null;
    case "sb-fields":
      return {
        kind: "fields",
        extras: extrasOf(schema.items),
        item:
          isObject(schema.items) && typeof schema.items.title === "string"
            ? schema.items.title
            : "field",
      };
    case "sb-hour-range":
      return { kind: "hourRange" };
    case undefined:
    case "date":
      break;
    default:
      return null;
  }
  if (schema.format === "date" && schema.type === "string") {
    return { kind: "date" };
  }
  if (Array.isArray(schema.enum)) {
    const control: OptionControl = { kind: "enum", values: schema.enum };
    if (Array.isArray(schema.labels)) {
      control.labels = schema.labels;
    }
    return control;
  }
  switch (schema.type) {
    case "string":
    case "number":
    case "boolean":
      return { kind: schema.type };
    case "array":
      return isObject(schema.items) && Array.isArray(schema.items.enum)
        ? { kind: "enumList", values: schema.items.enum }
        : null;
    default:
      return null;
  }
}

function optionDef(raw: unknown): WidgetOptionDef | null {
  if (!isObject(raw) || typeof raw.key !== "string") {
    return null;
  }
  const def: WidgetOptionDef = {
    key: raw.key,
    label: typeof raw.label === "string" ? raw.label : raw.key,
    advanced: raw.advanced === true,
    control: controlFor(raw.schema),
  };
  if (typeof raw.auto === "string") {
    def.auto = raw.auto;
  }
  if (typeof raw.off === "string") {
    def.off = raw.off;
  }
  if (isObject(raw.schema) && raw.schema.default !== undefined) {
    def.default = raw.schema.default;
  }
  return def;
}

/** Config value (possibly Lua tables) → widget definitions, sorted by label. */
export function widgetDefs(raw: unknown): QueryWidgetDef[] {
  const value = luaValueToJS(raw, LuaStackFrame.lostFrame);
  if (!isObject(value)) {
    return [];
  }
  const defs: QueryWidgetDef[] = [];
  for (const item of Object.values(value)) {
    // Config keeps each definition as a LuaTable inside a plain object
    const entry = luaValueToJS(item, LuaStackFrame.lostFrame);
    if (
      !isObject(entry) ||
      typeof entry.name !== "string" ||
      typeof entry.label !== "string" ||
      typeof entry.call !== "string"
    ) {
      continue;
    }
    // An empty Lua `options = {}` arrives as an object, which has no entries
    const rawOptions = Array.isArray(entry.options) ? entry.options : [];
    const def: QueryWidgetDef = {
      name: entry.name,
      label: entry.label,
      call: entry.call,
      options: rawOptions
        .map(optionDef)
        .filter((o): o is WidgetOptionDef => o !== null),
    };
    if (typeof entry.icon === "string") {
      def.icon = entry.icon;
    }
    if (typeof entry.description === "string") {
      def.description = entry.description;
    }
    if (typeof entry.category === "string") {
      def.category = entry.category;
    }
    defs.push(def);
  }
  return defs.sort((a, b) => a.label.localeCompare(b.label));
}

export function loadQueryWidgets(
  client: Pick<Client, "config">,
): QueryWidgetDef[] {
  return widgetDefs(client.config.get<unknown>("queryWidgets", {}));
}

/** The functions a query can be passed to and still open in the Workbench */
export function queryWidgetCalls(client: Pick<Client, "config">): string[] {
  return loadQueryWidgets(client).map((d) => d.call);
}

export function widgetByCall(
  defs: QueryWidgetDef[],
  call: string,
): QueryWidgetDef | undefined {
  return defs.find((d) => d.call === call);
}
