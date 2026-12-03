/**
 * A property schema's type as the Schema view edits it, read from and written
 * back to JSON Schema without losing what the editor doesn't show. The helper
 * shapes match `Library/Std/APIs/Schema`.
 */
import { deepEqual } from "@silverbulletmd/silverbullet/lib/json";
import {
  type EnumValues,
  enumValues,
  helperSchema,
  isPlainObject,
  type JsonSchema,
} from "../../../config_management/schema_lua.ts";

export type JsonType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "array"
  | "object"
  | "null";

export const JSON_TYPES: readonly JsonType[] = [
  "string",
  "number",
  "integer",
  "boolean",
  "array",
  "object",
  "null",
];

export type TypeChoice =
  | {
      kind: "type";
      type: JsonType;
      format?: string;
      allowDate?: boolean;
      enum?: string[];
      values?: EnumValues;
      items?: JsonSchema;
      nullable: boolean;
    }
  | { kind: "ref"; tag?: string; nullable: boolean }
  | { kind: "tags"; nullable: boolean }
  | { kind: "identities"; nullable: boolean; mention?: true | "callback" }
  | { kind: "advanced"; reason: string };

/** An entry of the type menu: a JSON type, or a shape the editor has controls for */
export type TypeKind = JsonType | "enum" | "ref" | "tags" | "identities";

export const TYPE_KINDS: readonly TypeKind[] = [
  ...JSON_TYPES.filter((t) => t !== "null"),
  "enum",
  "ref",
  "tags",
  "identities",
  "null",
];

export function typeKindOf(c: TypeChoice): TypeKind | null {
  if (c.kind === "advanced") return null;
  if (c.kind !== "type") return c.kind;
  return c.enum ? "enum" : c.type;
}

/**
 * The choice a type menu pick makes, keeping enum values when there are some;
 * a new enum starts from the values in use
 */
export function choiceFor(
  kind: TypeKind,
  nullable: boolean,
  prev: TypeChoice,
  inUse: string[] = [],
): TypeChoice {
  switch (kind) {
    case "ref":
      return { kind: "ref", nullable };
    case "tags":
      return { kind, nullable };
    case "identities":
      // Keeps a `mention` rule when only nullable changes
      return prev.kind === "identities"
        ? { ...prev, nullable }
        : { kind, nullable };
    case "enum":
      return {
        kind: "type",
        type: "string",
        enum: prev.kind === "type" && prev.enum ? prev.enum : [...inUse],
        ...(prev.kind === "type" && prev.enum && prev.values
          ? { values: prev.values }
          : {}),
        nullable,
      };
    case "array":
      return {
        kind: "type",
        type: "array",
        items: { type: "string" },
        nullable,
      };
    default:
      return { kind: "type", type: kind, nullable };
  }
}

/** An entry of an array's item type menu */
export type ItemKind =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "object"
  | "ref";

export const ITEM_KINDS: readonly ItemKind[] = [
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "ref",
];

/**
 * The item type menu's entry for an array's `items`, or null when they hold
 * more than the menu shows (a format, an enum, a nested array…)
 */
export function itemKindOf(items: JsonSchema | undefined): ItemKind | null {
  if (!items) return null;
  const c = readTypeChoice(items);
  if (c.kind !== "type" && c.kind !== "ref") return null;
  if (c.nullable) return null;
  if (c.kind === "ref") return "ref";
  if (c.format !== undefined || c.enum || c.items !== undefined) return null;
  return (ITEM_KINDS as readonly string[]).includes(c.type)
    ? (c.type as ItemKind)
    : null;
}

/** An array's `items` for an item menu pick, keeping their annotations */
export function itemsFor(
  kind: ItemKind,
  prev: JsonSchema | undefined,
  tag?: string,
): JsonSchema {
  const choice: TypeChoice =
    kind === "ref"
      ? tag
        ? { kind: "ref", tag, nullable: false }
        : { kind: "ref", nullable: false }
      : { kind: "type", type: kind, nullable: false };
  return applyTypeChoice(prev ?? {}, choice);
}

/** Keys a type choice owns; everything else is an annotation it keeps */
const STRUCTURAL = new Set([
  "type",
  "format",
  "enum",
  "values",
  "items",
  "anyOf",
  "tag",
  "mention",
]);
const COMPOSITION = ["oneOf", "allOf", "not", "$ref", "if"];

const NULL = helperSchema("null");
/** The branches of `schema.dateTime { allowDate = true }` */
const DATE_TIME_OR_DATE = helperSchema("dateTime", { allowDate: true }).anyOf;

/**
 * A nullable enum with its `values` beside the `anyOf`, moved into the enum
 * where `schema.nullable(schema.enum { … })` keeps them. Writes always put
 * them there.
 */
function withInnerEnumValues(schema: JsonSchema): JsonSchema {
  if (!Array.isArray(schema.anyOf) || schema.values === undefined) {
    return schema;
  }
  const { values, ...outer } = schema;
  return {
    ...outer,
    anyOf: schema.anyOf.map((branch) =>
      isPlainObject(branch) &&
      Array.isArray(branch.enum) &&
      branch.values === undefined
        ? { ...branch, values }
        : branch,
    ),
  };
}

function annotations(schema: JsonSchema): JsonSchema {
  return Object.fromEntries(
    Object.entries(schema).filter(([k]) => !STRUCTURAL.has(k)),
  );
}

/** A schema with nothing but a type and its type-specific keys */
function readSimple(schema: JsonSchema): TypeChoice {
  if (deepEqual(schema.anyOf, DATE_TIME_OR_DATE)) {
    return {
      kind: "type",
      type: "string",
      format: "date-time",
      allowDate: true,
      nullable: false,
    };
  }
  if (COMPOSITION.some((k) => k in schema)) {
    return { kind: "advanced", reason: COMPOSITION.find((k) => k in schema)! };
  }
  if (schema.format === "ref") {
    return schema.tag === undefined
      ? { kind: "ref", nullable: false }
      : { kind: "ref", tag: schema.tag, nullable: false };
  }
  if (
    typeof schema.type !== "string" ||
    !(JSON_TYPES as readonly string[]).includes(schema.type)
  ) {
    return { kind: "advanced", reason: "no single type" };
  }
  const choice: TypeChoice = {
    kind: "type",
    type: schema.type as JsonType,
    nullable: false,
  };
  if (typeof schema.format === "string") choice.format = schema.format;
  if (Array.isArray(schema.enum)) {
    choice.enum = [...schema.enum] as string[];
    const { values } = enumValues(choice.enum, schema.values);
    if (values) choice.values = values;
  }
  if (schema.items !== undefined) choice.items = schema.items;
  return choice;
}

function readMentionOption(raw: unknown): true | "callback" | undefined {
  if (raw === true) return true;
  if (typeof raw === "function") return "callback";
  return undefined;
}

export function readTypeChoice(raw: JsonSchema): TypeChoice {
  const schema = withInnerEnumValues(raw);
  if (
    Array.isArray(schema.anyOf) &&
    !deepEqual(schema.anyOf, DATE_TIME_OR_DATE)
  ) {
    for (const kind of ["tags", "identities"] as const) {
      if (deepEqual(schema.anyOf, helperSchema(kind).anyOf)) {
        const nullable = schema.nullable === true;
        const mention =
          kind === "identities" && readMentionOption(schema.mention);
        return mention
          ? { kind: "identities", nullable, mention }
          : { kind, nullable };
      }
    }
    const [a, b, ...rest] = schema.anyOf;
    const other = deepEqual(b, NULL) ? a : deepEqual(a, NULL) ? b : undefined;
    // The inner schema must hold nothing the editor would drop
    if (
      rest.length === 0 &&
      other &&
      typeof other === "object" &&
      Object.keys(other).every((k) => STRUCTURAL.has(k))
    ) {
      const base = readSimple(other);
      if (base.kind === "type" || base.kind === "ref") {
        return { ...base, nullable: true };
      }
    }
    return { kind: "advanced", reason: "anyOf" };
  }
  return readSimple(schema);
}

function core(choice: Exclude<TypeChoice, { kind: "advanced" }>): JsonSchema {
  switch (choice.kind) {
    case "ref":
      return choice.tag === undefined
        ? { type: "string", format: "ref" }
        : { type: "string", format: "ref", tag: choice.tag };
    case "tags":
    case "identities":
      return helperSchema(choice.kind);
    case "type": {
      if (choice.allowDate) return { anyOf: DATE_TIME_OR_DATE };
      const out: JsonSchema = { type: choice.type };
      if (choice.format !== undefined) out.format = choice.format;
      if (choice.enum !== undefined) {
        out.enum = [...choice.enum];
        const { values } = enumValues(choice.enum, choice.values);
        if (values) out.values = values;
      }
      if (choice.items !== undefined) out.items = choice.items;
      return out;
    }
  }
}

export function applyTypeChoice(
  schema: JsonSchema,
  choice: TypeChoice,
): JsonSchema {
  if (choice.kind === "advanced") return schema;
  const kept = annotations(schema);
  if (choice.kind === "tags" || choice.kind === "identities") {
    // The helpers take nullable (and mention for identities) as extra keys
    const { nullable: _, ...rest } = kept;
    // A callback can't be edited here, so it is the schema's own
    const mention = choice.kind === "identities" && choice.mention;
    return {
      ...core(choice),
      ...rest,
      ...(choice.nullable ? { nullable: true } : {}),
      ...(mention
        ? { mention: mention === "callback" ? schema.mention : true }
        : {}),
    };
  }
  if (choice.nullable) return { anyOf: [core(choice), NULL], ...kept };
  return { ...core(choice), ...kept };
}

export function typeLabel(schema: JsonSchema): string {
  const choice = readTypeChoice(schema);
  const q = (s: string, nullable: boolean) => (nullable ? `${s}?` : s);
  switch (choice.kind) {
    case "advanced":
      return choice.reason === "no single type" ? "custom" : choice.reason;
    case "ref":
      return q(choice.tag ? `ref → ${choice.tag}` : "ref", choice.nullable);
    case "tags":
    case "identities":
      return choice.kind;
    case "type": {
      if (choice.enum) return q("enum", choice.nullable);
      if (choice.type === "array" && choice.items) {
        return q(`array of ${typeLabel(choice.items)}`, choice.nullable);
      }
      const base = choice.format
        ? `${choice.type} · ${choice.format}${choice.allowDate ? " (or date)" : ""}`
        : choice.type;
      return q(base, choice.nullable);
    }
  }
}
