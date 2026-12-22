/** Widget options as Lua: what `generateQuery` writes for a widget select. */
import { luaString } from "../shared/lua_string.ts";
import { tableKey } from "./query_attributes.ts";
import {
  LuaSource,
  type OptionValue,
  type WidgetSelect,
} from "./query_model.ts";

/** Lua for an option's value; a wrapped attribute is stored as `{ attribute }` already. */
export function optionLua(value: OptionValue): string {
  if (typeof value === "string") return luaString(value);
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) return `{ ${value.map(optionLua).join(", ")} }`;
  const entries = Object.entries(value).map(
    ([k, v]) => `${tableKey(k)} = ${optionLua(v)}`,
  );
  return entries.length ? `{ ${entries.join(", ")} }` : "{}";
}

/**
 * The options table written as the call's second argument, or null when
 * there is nothing to write. `extra` entries (such as `readOnly = true`) go last.
 */
export function widgetOptionsLua(
  sel: WidgetSelect,
  extra: string[] = [],
): string | null {
  const entries = Object.entries(sel.options).map(
    ([k, v]) =>
      `${tableKey(k)} = ${v instanceof LuaSource ? v.source : optionLua(v)}`,
  );
  entries.push(...extra);
  if (!entries.length) return null;
  return `{\n${entries.map((e) => `  ${e},\n`).join("")}}`;
}
