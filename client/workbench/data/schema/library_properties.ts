/**
 * Which script outside the Workbench's schemas block defines each property
 * of a tag, so the Schema view can say when the block overrides one.
 */
import { SCHEMAS_MARKER } from "../../../config_management/config_block.ts";
import { readSchemaBlock } from "../../../config_management/schema_block.ts";
import {
  type ScannedStatement,
  scanStatements,
} from "../../../config_management/managed_lua.ts";
import type { LuaExpression } from "../../../space_lua/ast.ts";
import { parseExpressionString } from "../../../space_lua/parse.ts";
import type { TagSource } from "./tag_sources.ts";

function fieldNamed(
  table: LuaExpression,
  name: string,
): LuaExpression | undefined {
  if (table.type !== "TableConstructor") return undefined;
  for (const f of table.fields) {
    if (f.type === "PropField" && f.key === name) return f.value;
    if (
      f.type === "DynamicField" &&
      f.key.type === "String" &&
      f.key.value === name
    ) {
      return f.value;
    }
  }
  return undefined;
}

function keysOf(table: LuaExpression | undefined): string[] {
  if (table?.type !== "TableConstructor") return [];
  const keys: string[] = [];
  for (const f of table.fields) {
    if (f.type === "PropField") keys.push(f.key);
    else if (f.type === "DynamicField" && f.key.type === "String") {
      keys.push(f.key.value);
    }
  }
  return keys;
}

/**
 * The properties top-level `tag.define { name = tag, schema = { properties = { … } } }`
 * calls give `tag`, each with the script that defines it. Properties a
 * script computes can't be seen here.
 */
export function libraryProperties(
  scripts: { ref: string; page: string; script: string }[],
  tag: string,
): Map<string, TagSource> {
  const result = new Map<string, TagSource>();
  for (const { ref, page, script } of scripts) {
    if (script.includes(SCHEMAS_MARKER)) continue;
    let statements: ScannedStatement[];
    try {
      statements = scanStatements(script);
    } catch {
      continue;
    }
    for (const st of statements) {
      if (st.kind !== "define" || st.tag !== tag || !st.schemaRange) continue;
      let schema: LuaExpression;
      try {
        schema = parseExpressionString(
          script.slice(st.schemaRange.start, st.schemaRange.end),
        );
      } catch {
        continue;
      }
      const source = { ref, page: page ?? ref.replace(/@\d+$/, "") };
      for (const name of keysOf(fieldNamed(schema, "properties"))) {
        result.set(name, source);
      }
    }
  }
  return result;
}

/**
 * The properties of `tag` the schemas block in `configText` replaces whole,
 * with `config.set({"tags", tag, "schema", "properties", name}, …)`; one that
 * only sets a description leaves the rest of the definition alone.
 */
export function replacedProperties(
  configText: string,
  tag: string,
): Set<string> {
  const names = new Set<string>();
  for (const { path } of readSchemaBlock(configText).sets) {
    if (
      path.length === 5 &&
      path[0] === "tags" &&
      path[1] === tag &&
      path[2] === "schema" &&
      path[3] === "properties"
    ) {
      names.add(path[4]);
    }
  }
  return names;
}
