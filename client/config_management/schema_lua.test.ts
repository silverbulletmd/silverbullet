import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { loadConfig } from "../boot_config.ts";
import { CONFIG_UNSET } from "../config.ts";
import { parseExpressionString } from "../space_lua/parse.ts";
import { extractSpaceLuaFromPageText } from "../space_lua_blocks_test_util.ts";
import { scanStatements, toLua } from "./managed_lua.ts";
import {
  defineStatement,
  enumValues,
  helperSchema,
  requireStatement,
  SCHEMA_LITERALS,
  schemaFromLua,
  schemaFromLuaText,
  schemaToLua,
  setStatement,
} from "./schema_lua.ts";

const scanSchemaStatements = (text: string) =>
  scanStatements(text, SCHEMA_LITERALS);

const read = (lua: string) => schemaFromLua(parseExpressionString(lua));
const roundTrip = (schema: unknown) => read(schemaToLua(schema as any));

const TAGS = {
  anyOf: [
    { type: "array", items: { type: "string", format: "tag" } },
    { type: "string", format: "tags" },
  ],
};

describe("schemaFromLua", () => {
  test("helper calls read as their JSON Schema", () => {
    expect(read("schema.string()")).toEqual({ type: "string" });
    expect(read("schema.number()")).toEqual({ type: "number" });
    expect(read("schema.boolean()")).toEqual({ type: "boolean" });
    expect(read("schema.null()")).toEqual({ type: "null" });
    expect(read("schema.object()")).toEqual({ type: "object" });
    expect(read("schema.date()")).toEqual({ type: "string", format: "date" });
    expect(read("schema.dateTime()")).toEqual({
      type: "string",
      format: "date-time",
    });
    expect(read("schema.dateTime { allowDate = true }")).toEqual({
      anyOf: [
        { type: "string", format: "date-time" },
        { type: "string", format: "date" },
      ],
    });
    expect(read('schema.dateTime { description = "Meeting start" }')).toEqual({
      type: "string",
      format: "date-time",
      description: "Meeting start",
    });
    expect(
      read('schema.dateTime { allowDate = true, title = "Start" }'),
    ).toEqual({
      anyOf: [
        { type: "string", format: "date-time" },
        { type: "string", format: "date" },
      ],
      title: "Start",
    });
    expect(read("schema.nullable(schema.dateTime())")).toEqual({
      anyOf: [{ type: "string", format: "date-time" }, { type: "null" }],
    });
    expect(read('schema.enum({"a", "b"})')).toEqual({
      type: "string",
      enum: ["a", "b"],
    });
    expect(
      read(
        'schema.enum({"open", { value = "done", icon = "circle-check", color = "#16a34a", done = true }})',
      ),
    ).toEqual({
      type: "string",
      enum: ["open", "done"],
      values: { done: { icon: "circle-check", color: "#16a34a", done: true } },
    });
    expect(read('schema.enum({{ value = "open" }, "done"})')).toEqual({
      type: "string",
      enum: ["open", "done"],
    });
    // One spelling only: a second argument isn't schema.enum's
    expect(read('schema.enum({"open", "done"}, {})')).toBeUndefined();
    expect(
      read(
        'schema.nullable(schema.enum({"open", { value = "done", icon = "circle-check" }}))',
      ),
    ).toEqual({
      anyOf: [
        {
          type: "string",
          enum: ["open", "done"],
          values: { done: { icon: "circle-check" } },
        },
        { type: "null" },
      ],
    });
    expect(read("schema.ref()")).toEqual({ type: "string", format: "ref" });
    expect(read('schema.ref("person")')).toEqual({
      type: "string",
      format: "ref",
      tag: "person",
    });
    expect(read("schema.tags()")).toEqual(TAGS);
    expect(read('schema.tags({description = "d"})')).toEqual({
      ...TAGS,
      description: "d",
    });
    expect(read("schema.identities()")).toEqual({
      anyOf: [
        { type: "array", items: { type: "string", format: "identity" } },
        { type: "string", format: "identities" },
      ],
    });
    expect(read('schema.nullable("number")')).toEqual({
      anyOf: [{ type: "number" }, { type: "null" }],
    });
    expect(read("schema.nullable(schema.date())")).toEqual({
      anyOf: [{ type: "string", format: "date" }, { type: "null" }],
    });
    expect(read('schema.nullableArray("string")')).toEqual({
      anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }],
    });
    expect(read('schema.array("string")')).toEqual({
      type: "array",
      items: { type: "string" },
    });
  });

  test("tables of helpers and literals read recursively", () => {
    expect(
      read(
        '{ type = "object", properties = { owner = schema.ref("person"), ["due-date"] = schema.date() }, required = {"owner"} }',
      ),
    ).toEqual({
      type: "object",
      properties: {
        owner: { type: "string", format: "ref", tag: "person" },
        "due-date": { type: "string", format: "date" },
      },
      required: ["owner"],
    });
  });

  test("anything else is unreadable", () => {
    expect(read("makeSchema()")).toBeUndefined();
    expect(read("schema.enum(values)")).toBeUndefined();
    expect(read("schema.enum()")).toBeUndefined();
    expect(read("schema.enum({1, 2})")).toBeUndefined();
    expect(read('schema.enum({{ icon = "check" }})')).toBeUndefined();
    expect(
      read('schema.enum({{ value = 42, icon = "check" }})'),
    ).toBeUndefined();
    expect(read('schema.enum({{"nested"}})')).toBeUndefined();
    expect(read('schema.enum({"a"}, "bad")')).toBeUndefined();
    expect(read('schema.enum({"a"}, {"bad"})')).toBeUndefined();
    expect(read('schema.enum({"a"}, { a = "bad" })')).toBeUndefined();
    expect(read('schema.enum({"a"}, {}, {})')).toBeUndefined();
    expect(read('schema.dateTime("bad")')).toBeUndefined();
    expect(read('schema.dateTime({ allowDate = "yes" })')).toBeUndefined();
    expect(read("schema.dateTime({}, {})")).toBeUndefined();
    expect(read("{ x = y }")).toBeUndefined();
  });
});

describe("schemaToLua", () => {
  test("writes helpers when the shape matches exactly", () => {
    expect(schemaToLua({ type: "string", format: "ref", tag: "person" })).toBe(
      'schema.ref("person")',
    );
    expect(schemaToLua({ type: "string" })).toBe("schema.string()");
    expect(schemaToLua({ type: "string", format: "date" })).toBe(
      "schema.date()",
    );
    expect(schemaToLua({ type: "string", format: "date-time" })).toBe(
      "schema.dateTime()",
    );
    expect(
      schemaToLua({
        anyOf: [{ type: "string", format: "date-time" }, { type: "null" }],
      }),
    ).toBe("schema.nullable(schema.dateTime())");
    expect(schemaToLua(TAGS)).toBe("schema.tags()");
    expect(schemaToLua({ anyOf: [{ type: "number" }, { type: "null" }] })).toBe(
      'schema.nullable("number")',
    );
    const richEnum = {
      type: "string",
      enum: ["open", "done"],
      values: { done: { icon: "circle-check", color: "#16a34a", done: true } },
    };
    const richEnumLua = schemaToLua(richEnum);
    expect(richEnumLua).toMatch(/^schema\.enum\s*\{/);
    expect(read(richEnumLua)).toEqual(richEnum);
    const nullableRichEnum = { anyOf: [richEnum, { type: "null" }] };
    const nullableRichEnumLua = schemaToLua(nullableRichEnum);
    expect(nullableRichEnumLua).toMatch(/^schema\.nullable\(schema\.enum\s*\{/);
    expect(read(nullableRichEnumLua)).toEqual(nullableRichEnum);
  });

  test("enumValues keeps what schema.enum can write and says when that is all", () => {
    expect(enumValues(["a"], undefined)).toEqual({ canonical: true });
    expect(enumValues(["a", "b"], { a: { icon: "x", done: true } })).toEqual({
      values: { a: { icon: "x", done: true } },
      canonical: true,
    });
    for (const raw of [
      {},
      "a",
      { b: { icon: "x" } },
      { a: {} },
      { a: "x" },
      { a: { value: "other" } },
    ]) {
      expect(enumValues(["a"], raw)).toEqual({ canonical: false });
    }
    expect(enumValues(["a"], { a: { icon: "x" }, b: { icon: "y" } })).toEqual({
      values: { a: { icon: "x" } },
      canonical: false,
    });
  });

  test("non-canonical enum values fall back to a literal table and round-trip", () => {
    for (const schema of [
      { type: "string", enum: ["a"], values: { b: { icon: "x" } } },
      { type: "string", enum: ["a"], values: { a: {} } },
      {
        type: "string",
        enum: ["a"],
        values: { a: { value: "other", icon: "x" } },
      },
      { type: "string", enum: ["a"], values: {} },
    ]) {
      const lua = schemaToLua(schema);
      expect(lua).not.toContain("schema.enum");
      expect(read(lua)).toEqual(schema);
    }
  });

  test("a shape a helper doesn't produce is written as a literal table", () => {
    const lua = schemaToLua({
      type: "string",
      format: "ref",
      tag: "person",
      description: "d",
    });
    expect(lua).not.toContain("schema.ref");
    expect(read(lua)).toEqual({
      type: "string",
      format: "ref",
      tag: "person",
      description: "d",
    });
  });

  test("round trip keeps unknown keywords and nested anyOf", () => {
    for (const schema of [
      { type: "string", "x-note": 1, readOnly: true },
      { anyOf: [{ type: "number" }, { type: "string" }], description: "d" },
      { ...TAGS, description: "Topics", nullable: true },
      {
        type: "object",
        properties: {
          status: { type: "string", enum: ["a", "b"] },
          "due-date": { type: "string", format: "date" },
          Status: { type: "number" },
          日付: { type: "string" },
        },
        required: ["status"],
      },
    ]) {
      expect(roundTrip(schema)).toEqual(schema);
    }
  });
});

describe("statements", () => {
  test("scans define, set and require statements with their ranges", () => {
    const text = [
      "-- managed-by: workbench-schemas",
      'tag.define { name = "meeting", schema = { type = "object", properties = { room = schema.string() } } }',
      'config.set({"tags", "page", "schema", "properties", "category"}, schema.string())',
      'config.set({"tags", "page", "schema", "properties", "old"}, config.unset)',
      'tag.setRequired("page", "category", true)',
    ].join("\n");
    const statements = scanSchemaStatements(text);
    expect(
      statements.map(({ start: _s, end: _e, ...rest }) => {
        const { schemaRange: _r, ...plain } = rest as any;
        return plain;
      }),
    ).toEqual([
      {
        kind: "define",
        tag: "meeting",
        schema: {
          type: "object",
          properties: { room: { type: "string" } },
        },
        other: [],
      },
      {
        kind: "set",
        path: ["tags", "page", "schema", "properties", "category"],
        value: { type: "string" },
      },
      {
        kind: "set",
        path: ["tags", "page", "schema", "properties", "old"],
        value: CONFIG_UNSET,
      },
      { kind: "require", tag: "page", attribute: "category", required: true },
    ]);
    const define = statements[0];
    expect(text.slice(define.start, define.end)).toMatch(/^tag\.define/);
  });

  test("statements it can't read are opaque", () => {
    const kinds = scanSchemaStatements(
      [
        "local function f() end",
        "tag.define { name = someName, schema = {} }",
        "print(1)",
      ].join("\n"),
    ).map((s) => s.kind);
    expect(kinds).toEqual(["opaque", "opaque", "opaque"]);
  });

  test("a define whose schema can't be read has a null schema but its range", () => {
    const [st] = scanSchemaStatements(
      'tag.define { name = "x", schema = build() }',
    );
    expect(st).toMatchObject({ kind: "define", tag: "x", schema: null });
    expect(st).toHaveProperty("schemaRange");
  });

  test("other tag.define fields are listed", () => {
    const [st] = scanSchemaStatements(
      'tag.define { name = "x", tagPage = "X", schema = { type = "object" } }',
    );
    expect(st).toMatchObject({ kind: "define", other: ["tagPage"] });
  });

  test("written statements read back", () => {
    const schema = {
      type: "object",
      properties: { owner: { type: "string", format: "ref", tag: "person" } },
    };
    const path = ["tags", "page", "schema", "properties", "due-date"];
    const text = [
      defineStatement("project", schema),
      setStatement(path, { type: "string", format: "date" }),
      setStatement(
        ["tags", "page", "schema", "properties", "a.b"],
        CONFIG_UNSET,
      ),
      requireStatement("page", "due-date", false),
    ].join("\n");
    expect(
      scanSchemaStatements(text).map(({ start: _s, end: _e, ...rest }) => {
        const { schemaRange: _r, ...plain } = rest as any;
        return plain;
      }),
    ).toEqual([
      { kind: "define", tag: "project", schema, other: [] },
      { kind: "set", path, value: { type: "string", format: "date" } },
      {
        kind: "set",
        path: ["tags", "page", "schema", "properties", "a.b"],
        value: CONFIG_UNSET,
      },
      { kind: "require", tag: "page", attribute: "due-date", required: false },
    ]);
  });

  test("invalid Lua throws", () => {
    expect(() => scanSchemaStatements("tag.define {")).toThrow();
  });
});

describe("schemaFromLuaText", () => {
  test("reads a typed-in schema", () => {
    expect(
      schemaFromLuaText(
        '{ anyOf = { schema.number(), { type = "string", minLength = 2 } } }',
      ),
    ).toEqual({
      schema: {
        anyOf: [{ type: "number" }, { type: "string", minLength: 2 }],
      },
    });
  });

  test("round-trips schema.dateTime variants through schemaFromLuaText and schemaToLua", () => {
    const cases: [string, Record<string, unknown>][] = [
      ["schema.dateTime()", { type: "string", format: "date-time" }],
      [
        "schema.dateTime { allowDate = true }",
        {
          anyOf: [
            { type: "string", format: "date-time" },
            { type: "string", format: "date" },
          ],
        },
      ],
      [
        'schema.dateTime { description = "Meeting start" }',
        {
          type: "string",
          format: "date-time",
          description: "Meeting start",
        },
      ],
      [
        'schema.dateTime { allowDate = true, title = "Start" }',
        {
          anyOf: [
            { type: "string", format: "date-time" },
            { type: "string", format: "date" },
          ],
          title: "Start",
        },
      ],
      [
        "schema.nullable(schema.dateTime())",
        {
          anyOf: [{ type: "string", format: "date-time" }, { type: "null" }],
        },
      ],
    ];
    for (const [lua, schema] of cases) {
      expect(schemaFromLuaText(lua)).toEqual({ schema });
      const written = schemaToLua(schema);
      expect(written).toMatch(/^schema\.(dateTime|nullable\(schema\.dateTime)/);
      expect(schemaFromLuaText(written)).toEqual({ schema });
    }
  });

  test("explains what it can't read", () => {
    expect(schemaFromLuaText("{ type = ")).toMatchObject({
      error: expect.stringMatching(/Lua/),
    });
    expect(schemaFromLuaText("makeSchema()")).toEqual({
      error:
        "Only a table and schema.* helpers can be read here, not other Lua",
    });
  });
});

describe("schema helpers", () => {
  const CALLS: [string, unknown[]][] = [
    ["string", []],
    ["number", []],
    ["boolean", []],
    ["null", []],
    ["object", []],
    ["schema", []],
    ["func", []],
    ["date", []],
    ["dateTime", []],
    ["dateTime", [{ allowDate: true }]],
    ["dateTime", [{ description: "Meeting start" }]],
    ["dateTime", [{ allowDate: true, title: "Start" }]],
    ["ref", []],
    ["ref", ["person"]],
    ["enum", [["a", "b"]]],
    [
      "enum",
      [
        [
          "open",
          {
            value: "done",
            icon: "circle-check",
            color: "#16a34a",
            done: true,
          },
        ],
      ],
    ],
    ["enum", [["open", { value: "done", icon: "circle-check", done: true }]]],
    ["enum", [[{ value: "open" }, "done"]]],
    ["tags", []],
    ["tags", [{ description: "d", nullable: true }]],
    ["identities", []],
    ["identities", [{ description: "d" }]],
    ["array", ["string"]],
    ["array", [{ type: "object", properties: { n: { type: "string" } } }]],
    ["nullable", ["number"]],
    ["nullable", [{ type: "string", format: "date" }]],
    ["nullable", [{ type: "string", format: "date-time" }]],
    [
      "nullable",
      [
        {
          type: "string",
          enum: ["open", "done"],
          values: { done: { icon: "circle-check", color: "#16a34a" } },
        },
      ],
    ],
    ["nullableArray", ["string"]],
    ["nullableArray", [{ type: "number", minimum: 1 }]],
  ];

  test("build what the Lua helpers of Library/Std/APIs/Schema return", async () => {
    const lua = extractSpaceLuaFromPageText(
      readFileSync("libraries/Library/Std/APIs/Schema.md", "utf8"),
    );
    const calls = CALLS.map(
      ([name, args], i) =>
        `config.set({"pin", "c${i}"}, schema.${name}(${args.map((a) => toLua(a)).join(", ")}))`,
    );
    const config = await loadConfig(
      [{ ref: "test", code: `${lua}\n${calls.join("\n")}` }],
      {},
      false,
    );
    CALLS.forEach(([name, args], i) => {
      expect(config.get(["pin", `c${i}`], undefined), calls[i]).toEqual(
        helperSchema(name, ...args),
      );
    });
  });

  test("every helper's schema is written as a helper call and reads back", () => {
    for (const [name, args] of CALLS) {
      if (name === "func") continue;
      const schema = helperSchema(name, ...args);
      expect(schemaToLua(schema)).toMatch(/^schema\./);
      expect(read(schemaToLua(schema))).toEqual(schema);
    }
  });

  test("null fields are dropped and non-finite numbers written as nil", () => {
    const lua = schemaToLua({
      type: "number",
      default: null,
      maximum: Number.NaN,
    });
    expect(lua).not.toContain("default");
    expect(lua).not.toContain("NaN");
    expect(lua).toContain("maximum = nil");
  });
});
