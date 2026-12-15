import { describe, expect, test } from "vitest";
import { isQueryExpression } from "../../codemirror/widgets/directive_at.ts";
import { type AttributeInfo, inferAttributes } from "./query_attributes.ts";
import { addGroupKey } from "./query_edits.ts";
import { sourceFor } from "./query_from.ts";
import {
  emptyModel,
  LuaSource,
  type QueryModel,
  type WidgetSelect,
} from "./query_model.ts";
import type { AttributeFilter } from "./query_ops.ts";
import { type ParsedQuery, parseQuery, querySource } from "./query_parse.ts";
import { generateQuery } from "./query_text.ts";
import { widgetDefs } from "./query_widgets.ts";

// Made-up objects, enough to type each attribute
const taskAttributes = inferAttributes(
  [
    {
      name: "Send report",
      done: false,
      due: "2026-10-21",
      page: "[[Work/Reports]]",
      tags: ["work"],
      priority: 2,
      lastModified: "2026-10-15T10:00:00",
      "due date": "2026-10-21",
    },
    {
      name: "Renew passport",
      done: true,
      due: "2026-11-14",
      page: "[[Home/Admin]]",
      tags: ["home"],
      priority: 1,
      lastModified: "2026-10-16T10:00:00",
      "due date": "2026-10-22",
    },
  ],
  null,
  false,
);
const bookAttributes = inferAttributes(
  [
    { title: "Piranesi", status: "finished", rating: 4 },
    { title: "Klara and the Sun", status: "finished", rating: 3 },
    { title: "The Overstory", status: "reading" },
    { title: "The Dispossessed", status: "reading" },
  ],
  null,
  false,
);

const ff = (
  attribute: string,
  op: string,
  values: string[] = [],
): AttributeFilter => ({
  kind: "attribute",
  attribute,
  op,
  values,
});

function task(patch: Partial<QueryModel> = {}): QueryModel {
  return { ...emptyModel(sourceFor("task"), taskAttributes), ...patch };
}

function grouped(): QueryModel {
  let m = addGroupKey(
    emptyModel(sourceFor("book"), bookAttributes),
    "status",
    bookAttributes,
  );
  m = {
    ...m,
    groupColumns: [
      ...m.groupColumns,
      {
        id: "n",
        header: "Books",
        kind: "agg",
        agg: "count",
        attribute: "title",
        sorted: false,
      },
      {
        id: "r",
        header: "Rated",
        kind: "agg",
        agg: "count",
        attribute: "title",
        sorted: false,
        where: "b.rating ~= nil",
      },
      {
        id: "t",
        header: "Titles",
        kind: "agg",
        agg: "array_agg",
        attribute: "title",
        sorted: true,
      },
    ],
    sorts: [{ by: { kind: "column", id: "n" }, desc: true }],
    limit: 2,
  };
  return m;
}

/** Parses `m`'s text and generates it again: a faithful parse gives the same text */
function roundTrip(m: QueryModel, attributes = taskAttributes) {
  const text = generateQuery(m, attributes, { wrap: false });
  const parsed = parseQuery(text, attributes);
  if (!parsed.ok) throw new Error(parsed.reason);
  expect(generateQuery(parsed.model, attributes, { wrap: false })).toBe(text);
  return parsed;
}

describe("round trip of generated queries", () => {
  test("the default table", () => {
    roundTrip(task());
  });

  test("every operator of every type", () => {
    const filters = [
      ff("done", "true"),
      ff("done", "false"),
      ff("name", "is", ["Send report"]),
      ff("name", "isnot", ["x"]),
      ff("name", "contains", ["rep"]),
      ff("name", "starts", ["Se"]),
      ff("name", "oneof", ["a", "b"]),
      ff("name", "empty"),
      ff("priority", "eq", ["2"]),
      ff("priority", "ge", ["1"]),
      ff("priority", "between", ["1", "3"]),
      ff("due", "before", ["2026-11-01"]),
      ff("due", "on", ["2026-10-21"]),
      ff("due", "between", ["2026-10-01", "2026-11-01"]),
      ff("due", "beforetoday"),
      ff("lastModified", "on", ["2026-10-15"]),
      ff("tags", "contains", ["work"]),
      ff("tags", "any", ["work", "home"]),
      ff("tags", "empty"),
      ff("page", "is", ["Work/Reports"]),
      ff("due", "exists"),
      ff("due", "missing"),
    ];
    for (const f of filters) {
      const parsed = roundTrip(task({ filters: [ff("done", "false"), f] }));
      expect(parsed.model.filters[1], f.op).toEqual(f);
    }
  });

  test("nested attributes", () => {
    const attributes = inferAttributes(
      [{ name: "a" }, { name: "b", meta: { prefix: "x" } }],
      null,
      false,
    );
    const m: QueryModel = {
      ...emptyModel(sourceFor("note"), attributes),
      filters: [ff("meta.prefix", "is", ["x"])],
      sorts: [
        { by: { kind: "attribute", attribute: "meta.prefix" }, desc: false },
      ],
    };
    const parsed = roundTrip(
      addGroupKey(m, "meta.prefix", attributes),
      attributes,
    );
    expect(parsed.model.group).toEqual(["meta.prefix"]);
    expect(parsed.model.filters).toEqual([ff("meta.prefix", "is", ["x"])]);
    // Written the plain way by hand, it's still the attribute
    const plain = parseQuery(
      'query[[from n = index.tag "note" order by n.meta.prefix]]',
      attributes,
    );
    expect(plain.ok && plain.model.sorts[0].by).toEqual({
      kind: "attribute",
      attribute: "meta.prefix",
    });
  });

  test("expression filters, with and without or", () => {
    const parsed = roundTrip(
      task({
        filters: [
          { kind: "expr", expr: 't.name:startsWith("Work/")' },
          { kind: "expr", expr: "t.done or t.due == nil" },
        ],
      }),
    );
    expect(parsed.model.filters[1]).toEqual({
      kind: "expr",
      expr: "t.done or t.due == nil",
    });
  });

  test("sorts, columns, links and the limit", () => {
    const parsed = roundTrip(
      task({
        sorts: [
          {
            by: { kind: "attribute", attribute: "due" },
            desc: false,
            nulls: "last",
          },
          { by: { kind: "expr", lua: "#t.tags" }, desc: true },
        ],
        select: {
          mode: "table",
          columns: [
            { id: "1", header: "Task", kind: "attribute", value: "name" },
            {
              id: "2",
              header: "Due date",
              kind: "attribute",
              value: "due date",
            },
            { id: "3", header: "Page", kind: "link", value: "page" },
            { id: "4", header: "Tags", kind: "expr", value: "#t.tags" },
          ],
        },
        limit: 5,
      }),
    );
    expect(
      parsed.model.select.mode === "table" &&
        parsed.model.select.columns.map((c) => [c.kind, c.value]),
    ).toEqual([
      ["attribute", "name"],
      ["attribute", "due date"],
      ["link", "page"],
      ["expr", "#t.tags"],
    ]);
  });

  test("list templates, built-in and custom", () => {
    roundTrip(
      task({
        select: { mode: "list", list: { template: "templates.taskItem" } },
      }),
    );
    const parsed = roundTrip(
      task({
        select: { mode: "list", list: { custom: "* [[${name}]] due ${due}" } },
      }),
    );
    expect(parsed.model.select).toEqual({
      mode: "list",
      list: { custom: "* [[${name}]] due ${due}" },
    });
  });

  test("grouped: keys, aggregates, only where, sorted, ordered by a column", () => {
    const parsed = roundTrip(grouped(), bookAttributes);
    expect(parsed.model.group).toEqual(["status"]);
    expect(parsed.model.groupColumns.map((c) => c.kind)).toEqual([
      "key",
      "agg",
      "agg",
      "agg",
    ]);
  });

  test("grouped by two keys, ordered by the second", () => {
    let m = addGroupKey(grouped(), "rating", bookAttributes);
    m = {
      ...m,
      sorts: [{ by: { kind: "groupKey", attribute: "rating" }, desc: true }],
    };
    roundTrip(m, bookAttributes);
  });
});

describe("hand-written queries", () => {
  test("a link column reads back from markdown.link and from the older concatenation", () => {
    for (const link of ["markdown.link(t.page)", '"[[" .. t.page .. "]]"']) {
      const parsed = parseQuery(
        `query[[from t = index.tasks() select { Page = ${link} }]]`,
        taskAttributes,
      );
      if (!parsed.ok) throw new Error(parsed.reason);
      expect(
        parsed.model.select.mode === "table" && parsed.model.select.columns[0],
      ).toMatchObject({ header: "Page", kind: "link", value: "page" });
    }
  });

  test("another variable name is kept", () => {
    const parsed = parseQuery(
      'query[[from x = index.tag "task" where not x.done order by x.due select { Task = x.name }]]',
      taskAttributes,
    );
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(parsed.model.binding).toBe("x");
    expect(parsed.model.filters).toEqual([ff("done", "false")]);
    expect(parsed.model.sorts).toEqual([
      { by: { kind: "attribute", attribute: "due" }, desc: false },
    ]);
    // The older index.tag form comes back as the root tag's helper
    expect(generateQuery(parsed.model, taskAttributes)).toContain(
      "from x = index.tasks()",
    );
  });

  test("a query without a variable keeps that form", () => {
    const text =
      'query[[from index.tag "task" where done select { n = name }]]';
    const parsed = parseQuery(text, taskAttributes);
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(parsed.model.binding).toBe(null);
    // Bare names can't be told from globals, so they stay expressions
    expect(parsed.model.filters).toEqual([{ kind: "expr", expr: "done" }]);
    expect(generateQuery(parsed.model, taskAttributes, { wrap: false })).toBe(
      [
        "query[[",
        "  from index.tasks()",
        "  where done",
        "  select {",
        "    n = name",
        "  }",
        "]]",
      ].join("\n"),
    );
  });

  test("any templates.x the space defines is a list template", () => {
    const parsed = parseQuery(
      'query[[from t = index.tag "task" select templates.myOwnLine(t)]]',
      taskAttributes,
    );
    expect(parsed.ok && parsed.model.select).toEqual({
      mode: "list",
      list: { template: "templates.myOwnLine" },
    });
  });

  test("the ${} around a directive is allowed", () => {
    const parsed = parseQuery(
      '${query[[from t = index.tag "task"]]}',
      taskAttributes,
    );
    expect(parsed.ok).toBe(true);
  });

  test("a query without select gets every attribute as a column, and says so", () => {
    const parsed = parseQuery(
      'query[[from t = index.tag "task"]]',
      taskAttributes,
    );
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(parsed.model.select.mode).toBe("table");
    expect(parsed.notes).toEqual([
      "The query had no select, so every attribute is a column",
    ]);
  });

  test("a guard written in another order is an expression, not lost", () => {
    const parsed = parseQuery(
      'query[[from t = index.tag "task" where t.due < "2026-11-01" and type(t.due) == "string"]]',
      taskAttributes,
    );
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(
      generateQuery(parsed.model, taskAttributes, { wrap: false }),
    ).toContain('where t.due < "2026-11-01"\n    and type(t.due) == "string"');
  });

  test("what the builder can't show is refused with a reason", () => {
    const cases: [string, RegExp][] = [
      ["1 + 1", /isn't a query/],
      ["query[[from t = index.tag 'task' where]]", /doesn't parse/],
      ["query[[from t = myObjects where t.x]]", /index\.\*/],
      ['query[[from t = index.tag "task" limit 5 offset 10]]', /offset/],
      ['query[[from t = index.tag "task" group by t.name:sub(1, 1)]]', /group/],
      ['query[[from t = index.tag "task" select t.name]]', /select/],
      [
        'query[[from t = index.tag "task" group by t.done having count(t.name) > 1]]',
        /having/,
      ],
    ];
    for (const [text, reason] of cases) {
      const parsed = parseQuery(text, taskAttributes);
      expect(parsed.ok, text).toBe(false);
      if (!parsed.ok) expect(parsed.reason, text).toMatch(reason);
    }
  });
});

describe("querySource", () => {
  test("the source a query reads, or null", () => {
    expect(querySource("query[[from p = index.pages()]]")).toEqual(
      sourceFor("page"),
    );
    expect(querySource('query[[from t = index.tasks("work")]]')).toEqual({
      root: "task",
      tag: "work",
      by: "root",
    });
    expect(querySource('query[[from index.data("contact")]]')).toEqual({
      root: "data",
      tag: "contact",
      by: "root",
    });
    expect(querySource('query[[from r = index.relations("spouse")]]')).toEqual({
      root: "relation",
      tag: "spouse",
      by: "root",
    });
    expect(querySource("query[[from d = index.documents()]]")).toEqual(
      sourceFor("document"),
    );
    expect(querySource('query[[from o = index.objects("book")]]')).toEqual(
      sourceFor("book"),
    );
    expect(querySource("1 + 1")).toBe(null);
    expect(querySource('query[[from d = index.documents("x")]]')).toBe(null);
    expect(querySource('query[[from p = index.contentPages("adr")]]')).toEqual({
      root: "page",
      tag: "adr",
      by: "root",
      scope: "content",
    });
    for (const helper of ["libraryPages", "metaPages"]) {
      expect(querySource(`query[[from p = index.${helper}()]]`)).toEqual({
        root: "page",
        tag: null,
        by: "root",
        scope: "library",
      });
    }
  });

  test("the older index.tag form still opens", () => {
    expect(querySource('query[[from b = index.tag "book" limit 1]]')).toEqual(
      sourceFor("book"),
    );
    expect(querySource('${query[[from index.tag "page"]]}')).toEqual(
      sourceFor("page"),
    );
  });
});

describe("widget calls", () => {
  const attrs: AttributeInfo[] = [];
  const attribute = (types: string[], wrap = false) => ({
    type: "string",
    format: "sb-attribute",
    types,
    ...(wrap ? { wrap: "attribute" } : {}),
  });
  const defs = widgetDefs({
    board: {
      name: "board",
      label: "Board",
      call: "widgets.board",
      options: [
        { key: "groupBy", schema: attribute(["enum", "text"]) },
        {
          key: "columns",
          schema: {
            type: "array",
            format: "sb-attribute-values",
            of: "groupBy",
            items: {
              type: "object",
              properties: {
                label: { type: "string" },
                collapsed: { type: "boolean" },
              },
            },
          },
        },
        {
          key: "fields",
          schema: {
            type: "array",
            format: "sb-fields",
            items: {
              type: "object",
              properties: {
                label: { type: "string" },
                editable: { type: "boolean" },
              },
            },
          },
        },
        { key: "editable", schema: { type: "boolean" } },
        { key: "reorder", schema: attribute(["number"], true) },
        { key: "laneLimit", schema: { type: "number" }, off: "Show all" },
        { key: "stateKey", schema: { type: "string" } },
      ],
    },
    calendar: {
      name: "calendar",
      label: "Calendar",
      call: "widgets.calendar",
      options: [
        {
          key: "endDate",
          schema: attribute(["date", "datetime"]),
          off: "Off",
        },
        {
          key: "views",
          schema: {
            type: "array",
            items: { type: "string", enum: ["month", "week", "day"] },
          },
        },
        { key: "view", schema: { type: "string", enum: ["month", "week"] } },
        {
          key: "weekStart",
          schema: { type: "number", enum: [1, 0], labels: ["Mon", "Sun"] },
        },
        { key: "hours", schema: { type: "array", format: "sb-hour-range" } },
        { key: "initialDate", schema: { type: "string", format: "date" } },
      ],
    },
  });
  const issues = 'query[[from i = index.pages("issue")]]';
  const pagesSource = { root: "page", tag: "issue", by: "root" };
  const widget = (p: ParsedQuery) =>
    p.ok ? (p.model.select as WidgetSelect) : expect.fail(p.reason);
  /** The options kept as Lua, as key and source */
  const inLua = (sel: WidgetSelect) =>
    Object.entries(sel.options).flatMap(([k, v]) =>
      v instanceof LuaSource ? [[k, v.source]] : [],
    );

  test("a registered call opens in widget mode", () => {
    const p = parseQuery(
      `\${widgets.board(${issues}, { groupBy = "status", laneLimit = 20 })}`,
      attrs,
      defs,
    );
    expect(p.ok && p.model.select).toEqual({
      mode: "widget",
      widget: "board",
      call: "widgets.board",
      options: { groupBy: "status", laneLimit: 20 },
    });
    expect(p.ok && p.model.source).toEqual(pagesSource);
    expect(p.ok && p.notes).toEqual([]);
  });

  test("a call without options opens too", () => {
    expect(widget(parseQuery(`widgets.board(${issues})`, attrs, defs))).toEqual(
      {
        mode: "widget",
        widget: "board",
        call: "widgets.board",
        options: {},
      },
    );
  });

  test("functions and wrong shapes are kept as opaque source", () => {
    const p = parseQuery(
      `widgets.board(${issues}, { subtitle = function(i) return i.key end, laneLimit = "20" })`,
      attrs,
      defs,
    );
    expect(inLua(widget(p))).toEqual([
      ["subtitle", "function(i) return i.key end"],
      ["laneLimit", '"20"'],
    ]);
  });

  test("off and wrap read back", () => {
    const cal = widget(
      parseQuery(
        `widgets.calendar(${issues}, { endDate = false })`,
        attrs,
        defs,
      ),
    );
    expect(cal.options.endDate).toBe(false);
    const board = widget(
      parseQuery(
        `widgets.board(${issues}, { reorder = { attribute = "rank" } })`,
        attrs,
        defs,
      ),
    );
    expect(board.options.reorder).toEqual({ attribute: "rank" });
    // `true` is the widget's own default, not a form value: kept as written
    const bare = widget(
      parseQuery(`widgets.board(${issues}, { reorder = true })`, attrs, defs),
    );
    expect(inLua(bare)).toEqual([["reorder", "true"]]);
    // false only means "off" for an option that has that choice
    expect(
      inLua(
        widget(
          parseQuery(
            `widgets.board(${issues}, { groupBy = false })`,
            attrs,
            defs,
          ),
        ),
      ),
    ).toEqual([["groupBy", "false"]]);
  });

  test("each control reads its literal shape", () => {
    const board = widget(
      parseQuery(
        `widgets.board(${issues}, {
          columns = { "todo", { value = "done", collapsed = true } },
          fields = { { attribute = "due", label = "Due", editable = false } },
          editable = true,
          ["stateKey"] = "k",
        })`,
        attrs,
        defs,
      ),
    );
    expect(board.options).toEqual({
      columns: ["todo", { value: "done", collapsed: true }],
      fields: [{ attribute: "due", label: "Due", editable: false }],
      editable: true,
      stateKey: "k",
    });
    const cal = widget(
      parseQuery(
        `widgets.calendar(${issues}, { views = { "month", "day" }, view = "week", weekStart = 0, hours = { 8, 18 }, initialDate = "2026-01-01" })`,
        attrs,
        defs,
      ),
    );
    expect(cal.options).toEqual({
      views: ["month", "day"],
      view: "week",
      weekStart: 0,
      hours: [8, 18],
      initialDate: "2026-01-01",
    });
    expect(inLua(cal)).toEqual([]);
  });

  test("values outside a control's choices are opaque", () => {
    const cal = widget(
      parseQuery(
        `widgets.calendar(${issues}, { views = { "year" }, view = "day", weekStart = 3, hours = { 8 } })`,
        attrs,
        defs,
      ),
    );
    expect(inLua(cal).map(([k]) => k)).toEqual([
      "views",
      "view",
      "weekStart",
      "hours",
    ]);
    const board = widget(
      parseQuery(
        `widgets.board(${issues}, { fields = { { attribute = "due", color = "red" } }, columns = { { label = "x" } } })`,
        attrs,
        defs,
      ),
    );
    expect(inLua(board).map(([k]) => k)).toEqual(["fields", "columns"]);
  });

  test("comments in the options are refused", () => {
    expect(
      parseQuery(
        `widgets.board(${issues}, {\n  -- lanes\n  groupBy = "status" })`,
        attrs,
        defs,
      ),
    ).toEqual({ ok: false, reason: "its options have comments" });
  });

  test("comments anywhere around the query are refused", () => {
    for (const text of [
      `widgets.board(${issues}, -- c\n{ groupBy = "status" })`,
      `widgets.board(${issues}, { groupBy = "status" } -- c\n)`,
      `widgets.board(${issues} --[[c]])`,
      `widgets.board( -- c\n${issues})`,
    ]) {
      expect(parseQuery(text, attrs, defs)).toEqual({
        ok: false,
        reason: "its options have comments",
      });
    }
  });

  test("escaped strings and unusual numbers stay as written", () => {
    const board = widget(
      parseQuery(
        `widgets.board(${issues}, { groupBy = "\\65", laneLimit = 0x14 })`,
        attrs,
        defs,
      ),
    );
    expect(inLua(board)).toEqual([
      ["groupBy", '"\\65"'],
      ["laneLimit", "0x14"],
    ]);
  });

  test("a repeated option is refused", () => {
    expect(
      parseQuery(
        `widgets.board(${issues}, { laneLimit = 1, laneLimit = 2 })`,
        attrs,
        defs,
      ),
    ).toEqual({ ok: false, reason: "its options repeat laneLimit" });
  });

  test("dashes inside strings aren't comments", () => {
    const p = parseQuery(
      `widgets.board(${issues}, { stateKey = "a--b", subtitle = [==[x--]]y]==], groupBy = 'c--' })`,
      attrs,
      defs,
    );
    expect(widget(p).options).toMatchObject({
      stateKey: "a--b",
      groupBy: "c--",
    });
    expect(inLua(widget(p))).toEqual([["subtitle", "[==[x--]]y]==]"]]);
  });

  test("a select inside a widget is refused", () => {
    const p = parseQuery(
      'widgets.board(query[[from i = index.pages("issue") select i.name]])',
      attrs,
      defs,
    );
    expect(p).toEqual({
      ok: false,
      reason: "A Board needs the whole objects; remove the select",
    });
  });

  test("an unregistered call is refused, naming it", () => {
    const p = parseQuery(`my.thing(${issues})`, attrs, defs);
    expect(!p.ok && p.reason).toContain("my.thing");
    expect(parseQuery(`widgets.board(${issues})`, attrs).ok).toBe(false);
  });

  test("other call shapes are refused", () => {
    for (const text of [
      `widgets.board(${issues}, {}, {})`,
      `widgets.board(${issues}, opts)`,
      `widgets.board(${issues}, { "status" })`,
      `widgets.board("x", {})`,
    ]) {
      expect(parseQuery(text, attrs, defs).ok).toBe(false);
    }
  });

  test("a number written with a fraction or exponent stays opaque", () => {
    for (const n of ["50.0", "5e1", "0x32"]) {
      const p = widget(
        parseQuery(
          `widgets.board(${issues}, { laneLimit = ${n} })`,
          attrs,
          defs,
        ),
      );
      expect(inLua(p)).toEqual([["laneLimit", n]]);
    }
    const plain = widget(
      parseQuery(`widgets.board(${issues}, { laneLimit = 50 })`, attrs, defs),
    );
    expect(plain.options.laneLimit).toBe(50);
  });

  test("round trip keeps order and opaque source", () => {
    const text =
      '${widgets.board(query[[\n  from i = index.pages("issue")\n]], {\n  groupBy = "status",\n  subtitle = function(i) return i.key end,\n  laneLimit = 20,\n})}';
    const p = parseQuery(text, attrs, defs);
    expect(p.ok && generateQuery(p.model, attrs)).toBe(text);
  });

  test("querySource sees through the call", () => {
    expect(querySource(`\${my.thing(${issues}, { a = 1 })}`)).toEqual(
      pagesSource,
    );
  });

  test("isQueryExpression recognizes widget calls", () => {
    const q = "query[[from p = index.pages()]]";
    expect(isQueryExpression(`widgets.board(${q})`, ["widgets.board"])).toBe(
      true,
    );
    expect(isQueryExpression(`widgets.board(${q})`)).toBe(false);
    expect(isQueryExpression(`template.each(${q}, t)`, ["widgets.board"])).toBe(
      false,
    );
    expect(isQueryExpression(q)).toBe(true);
    expect(isQueryExpression("widgets.board(1)", ["widgets.board"])).toBe(
      false,
    );
  });
});
