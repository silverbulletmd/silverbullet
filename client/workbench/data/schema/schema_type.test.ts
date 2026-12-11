import { describe, expect, test } from "vitest";
import {
  applyTypeChoice,
  choiceFor,
  itemKindOf,
  itemsFor,
  readTypeChoice,
  typeKindOf,
  typeLabel,
} from "./schema_type.ts";
import { schemaToLua } from "../../../config_management/schema_lua.ts";

const tagsSchema = (extra = {}) => ({
  anyOf: [
    { type: "array", items: { type: "string", format: "tag" } },
    { type: "string", format: "tags" },
  ],
  ...extra,
});
const identitiesSchema = {
  anyOf: [
    { type: "array", items: { type: "string", format: "identity" } },
    { type: "string", format: "identities" },
  ],
};

describe("readTypeChoice", () => {
  test("plain types and string formats", () => {
    expect(readTypeChoice({ type: "integer" })).toEqual({
      kind: "type",
      type: "integer",
      nullable: false,
    });
    expect(readTypeChoice({ type: "string", format: "date" })).toEqual({
      kind: "type",
      type: "string",
      format: "date",
      nullable: false,
    });
    expect(readTypeChoice({ type: "string", format: "tag" })).toMatchObject({
      kind: "type",
      format: "tag",
    });
  });

  test("schema.ref reads as a ref with its target tag", () => {
    expect(
      readTypeChoice({ type: "string", format: "ref", tag: "person" }),
    ).toEqual({ kind: "ref", tag: "person", nullable: false });
  });

  test("schema.tags and schema.identities read as presets", () => {
    expect(readTypeChoice(tagsSchema())).toEqual({
      kind: "tags",
      nullable: false,
    });
    expect(readTypeChoice(identitiesSchema)).toEqual({
      kind: "identities",
      nullable: false,
    });
  });

  test("schema.tags with extra keys reads as tags", () => {
    expect(readTypeChoice(tagsSchema({ description: "Topics" }))).toEqual({
      kind: "tags",
      nullable: false,
    });
  });

  test("nullable anyOf reads as the base type with nullable set", () => {
    expect(
      readTypeChoice({ anyOf: [{ type: "number" }, { type: "null" }] }),
    ).toEqual({ kind: "type", type: "number", nullable: true });
    expect(
      readTypeChoice({
        anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }],
      }),
    ).toEqual({
      kind: "type",
      type: "array",
      items: { type: "string" },
      nullable: true,
    });
  });

  test("enum is a constraint on string, not a type", () => {
    expect(readTypeChoice({ type: "string", enum: ["a", "b"] })).toEqual({
      kind: "type",
      type: "string",
      enum: ["a", "b"],
      nullable: false,
    });
  });

  test("enum values metadata is read on plain and nullable enums", () => {
    expect(
      readTypeChoice({
        type: "string",
        enum: ["open", "done"],
        values: {
          done: { icon: "circle-check", color: "#16a34a", done: true },
          ignored: "not-an-object",
        },
      }),
    ).toEqual({
      kind: "type",
      type: "string",
      enum: ["open", "done"],
      values: { done: { icon: "circle-check", color: "#16a34a", done: true } },
      nullable: false,
    });
    expect(
      readTypeChoice({
        type: "string",
        enum: ["open", "done"],
        values: {},
      }),
    ).toEqual({
      kind: "type",
      type: "string",
      enum: ["open", "done"],
      nullable: false,
    });
    // Inner values on nullable anyOf (schema.nullable(schema.enum { ... }))
    expect(
      readTypeChoice({
        anyOf: [
          {
            type: "string",
            enum: ["open", "done"],
            values: { done: { icon: "circle-check", done: true } },
          },
          { type: "null" },
        ],
      }),
    ).toEqual({
      kind: "type",
      type: "string",
      enum: ["open", "done"],
      values: { done: { icon: "circle-check", done: true } },
      nullable: true,
    });
    // Fallback to outer values on nullable anyOf when inner has none
    expect(
      readTypeChoice({
        anyOf: [{ type: "string", enum: ["open", "done"] }, { type: "null" }],
        values: { done: { icon: "circle-check" } },
      }),
    ).toEqual({
      kind: "type",
      type: "string",
      enum: ["open", "done"],
      values: { done: { icon: "circle-check" } },
      nullable: true,
    });
    // Inner values win over outer values when both are present
    expect(
      readTypeChoice({
        anyOf: [
          {
            type: "string",
            enum: ["open", "done"],
            values: { done: { icon: "inner" } },
          },
          { type: "null" },
        ],
        values: { done: { icon: "outer" } },
      }),
    ).toEqual({
      kind: "type",
      type: "string",
      enum: ["open", "done"],
      values: { done: { icon: "inner" } },
      nullable: true,
    });
  });

  test("an anyOf that isn't a helper or nullable is advanced", () => {
    expect(
      readTypeChoice({ anyOf: [{ type: "number" }, { type: "string" }] }),
    ).toMatchObject({ kind: "advanced" });
    expect(readTypeChoice({ oneOf: [{ type: "number" }] })).toMatchObject({
      kind: "advanced",
    });
  });
});

describe("applyTypeChoice", () => {
  test("changing the type keeps description, readOnly and unknown keywords", () => {
    expect(
      applyTypeChoice(
        { type: "string", description: "d", readOnly: true, "x-note": 1 },
        { kind: "type", type: "number", nullable: false },
      ),
    ).toEqual({
      type: "number",
      description: "d",
      readOnly: true,
      "x-note": 1,
    });
  });

  test("a type change drops the old type's format, enum, and values", () => {
    expect(
      applyTypeChoice(
        {
          type: "string",
          format: "date",
          enum: ["x"],
          values: { x: { icon: "check" } },
          description: "d",
        },
        { kind: "type", type: "boolean", nullable: false },
      ),
    ).toEqual({ type: "boolean", description: "d" });
  });

  test("enum values keep custom keys on surviving entries and prune removed ones", () => {
    expect(
      applyTypeChoice(
        {
          type: "string",
          enum: ["open", "done", "dropped"],
          values: {
            done: { icon: "circle-check", color: "#16a34a", done: true },
            dropped: { icon: "x" },
          },
        },
        {
          kind: "type",
          type: "string",
          enum: ["open", "done"],
          values: {
            done: { icon: "circle-check", color: "#16a34a", done: true },
            dropped: { icon: "x" },
          },
          nullable: false,
        },
      ),
    ).toEqual({
      type: "string",
      enum: ["open", "done"],
      values: {
        done: { icon: "circle-check", color: "#16a34a", done: true },
      },
    });
    expect(
      applyTypeChoice(
        {
          type: "string",
          enum: ["open", "done"],
          values: { done: { icon: "circle-check" } },
        },
        {
          kind: "type",
          type: "string",
          enum: ["open"],
          values: { done: { icon: "circle-check" } },
          nullable: false,
        },
      ),
    ).toEqual({
      type: "string",
      enum: ["open"],
    });
  });

  test("nullable rich enum writes values inside the inner branch and drops outer values", () => {
    const outer = {
      anyOf: [{ type: "string", enum: ["open", "done"] }, { type: "null" }],
      values: { done: { icon: "circle-check", done: true } },
      description: "Status",
    };
    expect(applyTypeChoice(outer, readTypeChoice(outer))).toEqual({
      anyOf: [
        {
          type: "string",
          enum: ["open", "done"],
          values: { done: { icon: "circle-check", done: true } },
        },
        { type: "null" },
      ],
      description: "Status",
    });
  });

  test("what the editor writes for an enum always reads as schema.enum", () => {
    const schema = {
      type: "string",
      enum: ["open", "done"],
      values: {
        done: { icon: "circle-check" },
        gone: { icon: "x" },
        open: {},
      },
    };
    const choice = readTypeChoice(schema);
    expect(choice).toMatchObject({
      values: { done: { icon: "circle-check" } },
    });
    const written = applyTypeChoice(schema, choice);
    expect(schemaToLua(written)).toMatch(/^schema\.enum \{/);
  });

  test("nullable wraps the type in an anyOf with null, keeping annotations outside", () => {
    expect(
      applyTypeChoice(
        { type: "number", description: "d" },
        { kind: "type", type: "number", nullable: true },
      ),
    ).toEqual({
      anyOf: [{ type: "number" }, { type: "null" }],
      description: "d",
    });
  });

  test("presets produce the helper shapes", () => {
    expect(
      applyTypeChoice(
        { type: "string" },
        { kind: "ref", tag: "person", nullable: false },
      ),
    ).toEqual({ type: "string", format: "ref", tag: "person" });
    expect(
      applyTypeChoice({ type: "string" }, { kind: "tags", nullable: false }),
    ).toEqual(tagsSchema());
    expect(
      applyTypeChoice(
        { type: "string" },
        { kind: "identities", nullable: false },
      ),
    ).toEqual(identitiesSchema);
  });

  test("an advanced choice leaves the schema unchanged", () => {
    const schema = { anyOf: [{ type: "number" }, { type: "string" }] };
    expect(applyTypeChoice(schema, { kind: "advanced", reason: "anyOf" })).toBe(
      schema,
    );
  });

  test("reading then applying the same choice round-trips helper shapes", () => {
    for (const schema of [
      { type: "string", format: "ref", tag: "person" },
      tagsSchema({ description: "Topics" }),
      { anyOf: [{ type: "number" }, { type: "null" }], description: "d" },
      { type: "string", enum: ["a", "b"] },
      {
        type: "string",
        enum: ["open", "done"],
        values: {
          done: { icon: "circle-check", color: "#16a34a", done: true },
        },
      },
      {
        anyOf: [
          {
            type: "string",
            enum: ["open", "done"],
            values: { done: { icon: "circle-check", done: true } },
          },
          { type: "null" },
        ],
        description: "Status",
      },
      { ...identitiesSchema, mention: true },
      { ...identitiesSchema, mention: true, nullable: true },
    ]) {
      expect(applyTypeChoice(schema, readTypeChoice(schema))).toEqual(schema);
    }
  });

  test("identities preserves mention across nullability edits and drops it when switching away", () => {
    const withMention = { ...identitiesSchema, mention: true };
    const choice = readTypeChoice(withMention);
    expect(choice).toEqual({
      kind: "identities",
      nullable: false,
      mention: true,
    });
    expect(choiceFor("identities", true, choice)).toEqual({
      kind: "identities",
      nullable: true,
      mention: true,
    });
    expect(
      applyTypeChoice(withMention, choiceFor("string", false, choice)),
    ).toEqual({ type: "string" });

    const cb = () => true;
    const withCb = { ...identitiesSchema, mention: cb };
    const cbChoice = readTypeChoice(withCb);
    expect(cbChoice).toEqual({
      kind: "identities",
      nullable: false,
      mention: "callback",
    });
    expect(applyTypeChoice(withCb, cbChoice)).toEqual(withCb);
  });
});

describe("typeLabel", () => {
  test("reads like the type editor", () => {
    expect(typeLabel({ type: "string", format: "date" })).toBe("string · date");
    expect(typeLabel({ type: "string", format: "ref", tag: "person" })).toBe(
      "ref → person",
    );
    expect(typeLabel(tagsSchema())).toBe("tags");
    expect(typeLabel({ type: "string", enum: ["a", "b"] })).toBe("enum");
    expect(
      typeLabel({
        anyOf: [
          {
            type: "string",
            enum: ["open", "done"],
            values: { done: { icon: "circle-check" } },
          },
          { type: "null" },
        ],
      }),
    ).toBe("enum?");
    expect(typeLabel({ anyOf: [{ type: "number" }, { type: "null" }] })).toBe(
      "number?",
    );
    expect(typeLabel({ anyOf: [{ type: "number" }, { type: "string" }] })).toBe(
      "anyOf",
    );
  });
});

describe("type menu", () => {
  test("an enum shows as its own entry, a plain type as itself", () => {
    expect(typeKindOf(readTypeChoice({ type: "string", enum: ["a"] }))).toBe(
      "enum",
    );
    expect(typeKindOf(readTypeChoice({ type: "integer" }))).toBe("integer");
    expect(typeKindOf({ kind: "advanced", reason: "anyOf" })).toBeNull();
  });

  test("picking enum on a plain type starts from the values in use", () => {
    const prev = readTypeChoice({ type: "string" });
    expect(choiceFor("enum", false, prev, ["reading", "done"])).toEqual({
      kind: "type",
      type: "string",
      enum: ["reading", "done"],
      nullable: false,
    });
  });

  test("picking enum again keeps the values, other picks keep nullability", () => {
    const prev = readTypeChoice({ type: "string", enum: ["a", "b"] });
    expect(choiceFor("enum", false, prev, ["c"])).toEqual({
      kind: "type",
      type: "string",
      enum: ["a", "b"],
      nullable: false,
    });
    expect(choiceFor("ref", true, prev)).toEqual({
      kind: "ref",
      nullable: true,
    });
  });

  test("staying on enum preserves values metadata; switching away drops it", () => {
    const prev = readTypeChoice({
      type: "string",
      enum: ["open", "done"],
      values: { done: { icon: "circle-check", done: true } },
    });
    expect(choiceFor("enum", true, prev)).toEqual({
      kind: "type",
      type: "string",
      enum: ["open", "done"],
      values: { done: { icon: "circle-check", done: true } },
      nullable: true,
    });
    expect(choiceFor("string", false, prev)).toEqual({
      kind: "type",
      type: "string",
      nullable: false,
    });
    expect(choiceFor("ref", false, prev)).toEqual({
      kind: "ref",
      nullable: false,
    });
  });
});

describe("array item menu", () => {
  test("reads simple item types and refs, nothing richer", () => {
    expect(itemKindOf({ type: "number" })).toBe("number");
    expect(itemKindOf({ type: "string", format: "ref", tag: "person" })).toBe(
      "ref",
    );
    expect(itemKindOf({ type: "string", format: "date" })).toBeNull();
    expect(itemKindOf({ type: "string", enum: ["a"] })).toBeNull();
    expect(itemKindOf({ type: "array", items: { type: "string" } })).toBeNull();
    expect(itemKindOf(undefined)).toBeNull();
  });

  test("an array of refs to a tag round-trips through the rule", () => {
    const items = itemsFor("ref", { type: "string" }, "person");
    expect(items).toEqual({ type: "string", format: "ref", tag: "person" });
    const choice = choiceFor("array", true, readTypeChoice({ type: "string" }));
    if (choice.kind !== "type") throw new Error("expected a type choice");
    const schema = applyTypeChoice(
      { description: "Who" },
      { ...choice, items },
    );
    expect(schema).toEqual({
      anyOf: [
        {
          type: "array",
          items: { type: "string", format: "ref", tag: "person" },
        },
        { type: "null" },
      ],
      description: "Who",
    });
    expect(readTypeChoice(schema)).toMatchObject({ kind: "type", items });
    expect(typeLabel(schema)).toBe("array of ref → person?");
  });

  test("a pick keeps the items' annotations and drops the old tag", () => {
    expect(
      itemsFor("integer", {
        type: "string",
        format: "ref",
        tag: "person",
        description: "x",
      }),
    ).toEqual({ type: "integer", description: "x" });
  });
});

describe("dateTime allowDate support", () => {
  test("reads, labels, applies, and round-trips schema.dateTime { allowDate = true }", () => {
    const raw = {
      anyOf: [
        { type: "string", format: "date-time" },
        { type: "string", format: "date" },
      ],
      title: "Start",
    };
    const choice = readTypeChoice(raw);
    expect(choice).toEqual({
      kind: "type",
      type: "string",
      format: "date-time",
      allowDate: true,
      nullable: false,
    });
    expect(typeLabel(raw)).toBe("string · date-time (or date)");

    const applied = applyTypeChoice(raw, choice);
    expect(applied).toEqual(raw);
    expect(schemaToLua(applied)).toBe(
      'schema.dateTime {\n  allowDate = true,\n  title = "Start",\n}',
    );

    if (choice.kind !== "type") throw new Error("expected type choice");
    const unchecked = applyTypeChoice(applied, { ...choice, allowDate: false });
    expect(unchecked).toEqual({
      type: "string",
      format: "date-time",
      title: "Start",
    });
    expect(schemaToLua(unchecked)).toBe('schema.dateTime {title = "Start"}');
  });

  test("reads nullable allowDate; anyOfs not written by schema.dateTime stay advanced", () => {
    const reversed = {
      anyOf: [
        { type: "string", format: "date" },
        { type: "string", format: "date-time" },
      ],
    };
    expect(readTypeChoice(reversed)).toEqual({
      kind: "advanced",
      reason: "anyOf",
    });

    const nullableSchema = {
      anyOf: [
        {
          anyOf: [
            { type: "string", format: "date-time" },
            { type: "string", format: "date" },
          ],
        },
        { type: "null" },
      ],
      description: "Optional start",
    };
    const nullableChoice = readTypeChoice(nullableSchema);
    expect(nullableChoice).toEqual({
      kind: "type",
      type: "string",
      format: "date-time",
      allowDate: true,
      nullable: true,
    });
    expect(typeLabel(nullableSchema)).toBe("string · date-time (or date)?");
    const appliedNullable = applyTypeChoice(nullableSchema, nullableChoice);
    expect(appliedNullable).toEqual(nullableSchema);
    expect(schemaToLua(appliedNullable)).toBe(
      '{\n  anyOf = {\n    schema.dateTime {allowDate = true},\n    schema.null(),\n  },\n  description = "Optional start",\n}',
    );
    expect(
      schemaToLua(
        applyTypeChoice(
          { anyOf: nullableSchema.anyOf },
          readTypeChoice({ anyOf: nullableSchema.anyOf }),
        ),
      ),
    ).toBe("schema.nullable(schema.dateTime {allowDate = true})");

    expect(
      readTypeChoice({
        anyOf: [
          { type: "string", format: "date-time" },
          { type: "string", format: "date" },
          { type: "null" },
        ],
      }),
    ).toEqual({ kind: "advanced", reason: "anyOf" });
  });
});
