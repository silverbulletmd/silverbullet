// @vitest-environment happy-dom
import { beforeAll, beforeEach, expect, test } from "vitest";
import { setupTableEnv, type TableEnv } from "./table_lua_test_util.ts";

let env: TableEnv;

beforeAll(async () => {
  env = await setupTableEnv();
  // Sorting and filter matching are the row model's (tableKit.data.rows):
  // these go through it, sorting by one column and filtering one row
  await env.lua(`
    function sortRows(items, column, direction)
      local rows = tableKit.data.rows({ items = items, columns = { column },
        view = { filters = {}, edited = {} } })
      rows.cycle(column)
      if direction == "desc" then rows.cycle(column) end
      return rows.ordered()
    end
    function matches(item, columns, filters)
      local view = { filters = {}, edited = {} }
      for key, filter in pairs(filters) do view.filters[key] = filter end
      local shown = tableKit.data.rows({ items = { item }, columns = columns, view = view }).shows(item)
      return shown
    end
  `);
});

beforeEach(() => {
  env.reset();
});

const issueSchema = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["open", "done"], title: "State" },
    assignee: {
      type: "array",
      items: { type: "string" },
      format: "identities",
    },
    due: { type: "string", format: "date" },
  },
};

test("resolveTag prefers the custom tag all rows share", async () => {
  env.setSchema("page", {
    type: "object",
    properties: { name: { type: "string" } },
  });
  env.setSchema("issue", issueSchema);
  expect(
    await env.lua(`out = dataKit.model.resolveTag({
    { tag = "page", tags = { "issue" } }, { tag = "page", tags = { "issue", "x" } } })`),
  ).toBe("issue");
});

test("resolveTag falls back to page for mixed results", async () => {
  env.setSchema("page", {
    type: "object",
    properties: { name: { type: "string" } },
  });
  env.setSchema("issue", issueSchema);
  expect(
    await env.lua(`out = dataKit.model.resolveTag({
    { tag = "page", tags = { "issue" } }, { tag = "page", tags = {} } })`),
  ).toBe("page");
});

test("resolveTag is nil when no shared tag has a schema", async () => {
  env.setSchema("page", null);
  expect(
    await env.lua(
      `out = dataKit.model.resolveTag({ { tag = "page", tags = { "nope" } } }) == nil`,
    ),
  ).toBe(true);
});

test("resolveTag returns a given tag only when it has a schema", async () => {
  env.setSchema("issue", issueSchema);
  expect(await env.lua(`out = dataKit.model.resolveTag({}, "issue")`)).toBe(
    "issue",
  );
  expect(
    await env.lua(`out = dataKit.model.resolveTag({}, "nope") == nil`),
  ).toBe(true);
});

test("default columns: name first for pages, then present schema properties in order", async () => {
  env.setSchema("issue", issueSchema);
  const cols = await env.lua(`
    local cols = dataKit.model.fields("widgets.table", "issue", {
      { tag = "page", name = "a", status = "open", due = "2026-01-01" } })
    local attrs, kinds = {}, {}
    for i, c in ipairs(cols) do attrs[i] = c.attribute; kinds[i] = c.kind end
    out = { attrs = attrs, kinds = kinds }
  `);
  expect(cols.attrs).toEqual(["name", "status", "due"]);
  expect(cols.kinds).toEqual(["string", "enum", "date"]);
});

test("a column schema overrides the property schema and allows extra attributes", async () => {
  env.setSchema("issue", issueSchema);
  const res = await env.lua(`
    local cols, err = dataKit.model.fields("widgets.table", "issue", {},
      { { attribute = "estimate", schema = { type = "number" } } })
    out = { kind = cols[1].kind, err = err == nil }
  `);
  expect(res).toEqual({ kind: "number", err: true });
});

test("an attribute no row has and the schema lacks is an error naming it", async () => {
  env.setSchema("issue", issueSchema);
  expect(
    await env.lua(
      `local c, err = dataKit.model.fields("widgets.table", "issue", {}, { { attribute = "bogus" } }); out = err`,
    ),
  ).toBe("widgets.table: the issue schema has no property bogus");
});

test("an attribute the schema lacks but a row has is an inferred column", async () => {
  env.setSchema("issue", issueSchema);
  const res = await env.lua(`
    local cols, err = dataKit.model.fields("widgets.table", "issue", { { bogus = 4 } }, { { attribute = "bogus" } })
    out = { err = err == nil, kind = cols[1].kind, inferred = cols[1].inferred }
  `);
  expect(res).toEqual({ err: true, kind: "number", inferred: true });
});

test("declared and column-schema properties are not inferred", async () => {
  env.setSchema("issue", issueSchema);
  const res = await env.lua(`
    local cols = dataKit.model.fields("widgets.table", "issue", { { x = 1 } },
      { { attribute = "status" }, { attribute = "x", schema = { type = "number" } } })
    out = { cols[1].inferred == true, cols[2].inferred == true }
  `);
  expect(res).toEqual([false, false]);
});

test("without a tag the columns are the rows' keys in first-seen order, minus internal ones", async () => {
  const res = await env.lua(`
    local rows = {
      { ref = "r", tag = "task", page = "p", pos = 1, range = { 1, 2 }, itags = { "task" },
        ["$x"] = 1, text = "t", done = false, tags = { "a" } },
      { ref = "s", tag = "task", late = 5, text = "u" },
    }
    local cols = dataKit.model.fields("widgets.table", nil, rows)
    local attrs, kinds = {}, {}
    for i, c in ipairs(cols) do attrs[i] = c.attribute; kinds[i] = c.kind end
    out = { attrs = attrs, kinds = kinds }
  `);
  expect(res.attrs).toEqual(["text", "done", "late"]);
  expect(res.kinds).toEqual(["string", "boolean", "number"]);
});

test("without a tag, pages put name first as a link column", async () => {
  const res = await env.lua(`
    local cols = dataKit.model.fields("widgets.table", nil, { { tag = "page", ref = "a", name = "a", author = "x" } })
    out = { cols[1].attribute, cols[1].inferred == true, cols[2].attribute, cols[2].inferred == true }
  `);
  expect(res).toEqual(["name", false, "author", true]);
});

test("book pages with no book schema show name and their own attributes only", async () => {
  env.setSchema("page", {
    type: "object",
    properties: {
      name: { type: "string" },
      tags: { type: "array", items: { type: "string" }, format: "tags" },
      lastModified: { type: "string" },
    },
  });
  const res = await env.lua(`
    local rows = {
      { tag = "page", tags = { "book" }, ref = "a", name = "a", author = "x", pages = 3, read = true,
        created = "c", lastModified = "m", size = 1, perm = "rw", contentType = "text/markdown",
        itags = { "page", "book" }, range = { 1, 2 } },
      { tag = "page", tags = { "book" }, ref = "b", name = "b", author = "y", pages = 5,
        created = "c", lastModified = "m", size = 1, perm = "rw", contentType = "text/markdown" },
    }
    local cols = dataKit.model.fields("widgets.table", "page", rows)
    local attrs = {}
    for i, c in ipairs(cols) do attrs[i] = c.attribute end
    local explicit = dataKit.model.fields("widgets.table", "page", rows,
      { { attribute = "lastModified" }, { attribute = "perm" } })
    out = { attrs = attrs, explicit = { explicit[1].attribute, explicit[2].attribute },
      declared = explicit[1].inferred == true, inferred = explicit[2].inferred == true }
  `);
  expect(res.attrs).toEqual(["name", "author", "pages", "read"]);
  expect(res.explicit).toEqual(["lastModified", "perm"]);
  expect(res.declared).toBe(false);
  expect(res.inferred).toBe(true);
});

test("a custom schema lists its properties, then the rows' other user attributes", async () => {
  env.setSchema("page", {
    type: "object",
    properties: { name: { type: "string" }, tags: { type: "array" } },
  });
  env.setSchema("issue", issueSchema);
  const res = await env.lua(`
    local rows = { { tag = "page", tags = { "issue" }, ref = "a", name = "a", extra = 1,
      due = "2026-01-01", status = "open", size = 3, itags = { "issue" } } }
    local cols = dataKit.model.fields("widgets.table", "issue", rows)
    local attrs, inferred = {}, {}
    for i, c in ipairs(cols) do attrs[i] = c.attribute; inferred[i] = c.inferred == true end
    out = { attrs = attrs, inferred = inferred }
  `);
  expect(res.attrs.slice().sort()).toEqual(
    ["due", "extra", "name", "status"].sort(),
  );
  expect(res.attrs[0]).toBe("name");
  expect(res.attrs[res.attrs.length - 1]).toBe("extra");
  expect(res.inferred).toEqual(res.attrs.map((a: string) => a === "extra"));
});

test("columns of objects or lists of non-strings sort and filter without throwing", async () => {
  const res = await env.lua(`
    local rows = { { id = "a", o = { k = 1 }, l = { 1, 2 } }, { id = "b", o = { k = 2 }, l = { 3 } } }
    local cols = dataKit.model.fields("widgets.table", nil, rows, { { attribute = "o" }, { attribute = "l" } })
    local sorted = sortRows(rows, cols[2], "asc")
    local sortedO = sortRows(rows, cols[1], "desc")
    local hits = 0
    for _, r in ipairs(rows) do
      if matches(r, cols, { l = { text = "1" } }) then hits = hits + 1 end
    end
    out = { kinds = { cols[1].kind, cols[2].kind }, n = #sorted + #sortedO, hits = hits }
  `);
  expect(res.n).toBe(4);
  expect(typeof res.hits).toBe("number");
});

test("inference: agreeing values give one kind, disagreeing ones text, empties are ignored", async () => {
  const res = await env.lua(`
    local rows = {
      { n = 1, d = "2026-01-01", mix = 1, flag = true, links = { "[[a]]" }, l = { "x", "y" }, e = "" },
      { n = 2, d = "2026-05-05", mix = "x", flag = false, links = { "[[b]]" }, l = { "z" } },
      { d = "", n = "" },
    }
    local specs = {}
    for _, a in ipairs({ "n", "d", "mix", "flag", "links", "l", "e" }) do
      specs[#specs + 1] = { attribute = a }
    end
    local cols = dataKit.model.fields("widgets.table", nil, rows, specs)
    local kinds = {}
    for _, c in ipairs(cols) do kinds[c.attribute] = c.kind end
    out = kinds
  `);
  expect(res).toEqual({
    n: "number",
    d: "date",
    mix: "string",
    flag: "boolean",
    links: "refs",
    l: "strings",
    e: "string",
  });
});

test("an inferred number column sorts numerically and a date column filters by range", async () => {
  const res = await env.lua(`
    local rows = { { id = "a", n = 10, d = "2026-01-01" }, { id = "b", n = 9, d = "2026-03-01" },
      { id = "c", n = 100, d = "2026-02-01" } }
    local cols = dataKit.model.fields("widgets.table", nil, rows, { { attribute = "n" }, { attribute = "d" } })
    local ids = {}
    for i, r in ipairs(sortRows(rows, cols[1], "asc")) do ids[i] = r.id end
    local hits = {}
    for _, r in ipairs(rows) do
      if matches(r, cols, { d = { from = "2026-01-15", to = "2026-02-15" } }) then
        hits[#hits + 1] = r.id
      end
    end
    out = { ids = ids, hits = hits, kind = cols[2].kind }
  `);
  // A date column's filter is a range ("filter controls by kind" below)
  expect(res).toEqual({ ids: ["b", "a", "c"], hits: ["c"], kind: "date" });
});

test("a render-only column has kind render and no schema", async () => {
  env.setSchema("issue", issueSchema);
  const res = await env.lua(`
    local cols = dataKit.model.fields("widgets.table", "issue", {},
      { { label = "Key", render = function(obj) return obj.name end } })
    out = { kind = cols[1].kind, noSchema = cols[1].schema == nil, label = cols[1].label,
      width = cols[1].width }
  `);
  expect(res).toEqual({
    kind: "render",
    noSchema: true,
    label: "Key",
    width: "minmax(8rem, 1fr)",
  });
});

test("labels default to the property title, then the attribute; widths follow the kind", async () => {
  env.setSchema("issue", {
    ...issueSchema,
    properties: {
      ...issueSchema.properties,
      scheduledAt: { type: "string", format: "date-time" },
      when: {
        anyOf: [
          { type: "string", format: "date" },
          { type: "string", format: "date-time" },
        ],
      },
    },
  });
  const res = await env.lua(`
    local cols = dataKit.model.fields("widgets.table", "issue", {},
      { { attribute = "status" }, { attribute = "due" },
        { attribute = "assignee", width = "10em" },
        { attribute = "scheduledAt" }, { attribute = "when" } })
    out = { labels = { cols[1].label, cols[2].label },
      widths = { cols[1].width, cols[2].width, cols[3].width, cols[4].width, cols[5].width } }
  `);
  expect(res.labels).toEqual(["State", "due"]);
  expect(res.widths).toEqual([
    "minmax(max-content, auto)",
    "minmax(7rem, auto)",
    "10em",
    "minmax(10rem, auto)",
    "minmax(10rem, auto)",
  ]);
});

// Sorting, filtering and editability

const sortSchema = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["open", "doing", "done"] },
    n: { type: "number" },
    done: { type: "boolean" },
    title: { type: "string" },
    labels: { type: "array", items: { type: "string" }, format: "tags" },
  },
};

/** Sorts `rows` (a Lua table literal) by `attr` and returns the sequence of `seq` values */
async function sortedSeq(
  rows: string,
  attr: string,
  direction: string,
  seq = "id",
) {
  env.setSchema("t", sortSchema);
  return await env.lua(`
    local cols = dataKit.model.fields("widgets.table", "t", {}, { { attribute = "${attr}" } })
    local sorted = sortRows(${rows}, cols[1], "${direction}")
    local ids = {}
    for i, r in ipairs(sorted) do ids[i] = r.${seq} end
    out = ids
  `);
}

test("numbers sort numerically, not as text", async () => {
  const rows = `{ { id = "a", n = 10 }, { id = "b", n = 9 }, { id = "c", n = 100 } }`;
  expect(await sortedSeq(rows, "n", "asc")).toEqual(["b", "a", "c"]);
  expect(await sortedSeq(rows, "n", "desc")).toEqual(["c", "a", "b"]);
});

test("a non-numeric value in a number column sorts after the numbers, before missing ones", async () => {
  const rows = `{ { id = "x", n = "abc" }, { id = "none" }, { id = "a", n = 5 },
    { id = "z", n = 0 }, { id = "neg", n = -3 } }`;
  expect(await sortedSeq(rows, "n", "asc")).toEqual([
    "neg",
    "z",
    "a",
    "x",
    "none",
  ]);
  expect(await sortedSeq(rows, "n", "desc")).toEqual([
    "x",
    "a",
    "z",
    "neg",
    "none",
  ]);
});

test("booleans sort false before true", async () => {
  const rows = `{ { id = "a", done = true }, { id = "b", done = false } }`;
  expect(await sortedSeq(rows, "done", "asc")).toEqual(["b", "a"]);
  expect(await sortedSeq(rows, "done", "desc")).toEqual(["a", "b"]);
});

test("enum sorts by schema order with unknown values after known and missing last", async () => {
  const rows = `{ { id = "done", status = "done" }, { id = "none" },
    { id = "weird", status = "weird" }, { id = "open", status = "open" },
    { id = "doing", status = "doing" } }`;
  expect(await sortedSeq(rows, "status", "asc")).toEqual([
    "open",
    "doing",
    "done",
    "weird",
    "none",
  ]);
  expect(await sortedSeq(rows, "status", "desc")).toEqual([
    "weird",
    "done",
    "doing",
    "open",
    "none",
  ]);
});

test("lists sort by their first item and empty lists go last", async () => {
  const rows = `{ { id = "b", labels = { "beta", "alpha" } }, { id = "e", labels = {} },
    { id = "a", labels = { "Alpha" } } }`;
  expect(await sortedSeq(rows, "labels", "asc")).toEqual(["a", "b", "e"]);
  expect(await sortedSeq(rows, "labels", "desc")).toEqual(["b", "a", "e"]);
});

test("strings sort case-insensitively with missing and empty values last", async () => {
  const rows = `{ { id = "b", title = "banana" }, { id = "x", title = "" },
    { id = "a", title = "Apple" }, { id = "n" } }`;
  expect(await sortedSeq(rows, "title", "asc")).toEqual(["a", "b", "x", "n"]);
  expect(await sortedSeq(rows, "title", "desc")).toEqual(["b", "a", "x", "n"]);
});

test("ties keep their incoming order", async () => {
  const rows = `{ { id = "1", n = 5 }, { id = "2", n = 5 }, { id = "3", n = 1 } }`;
  expect(await sortedSeq(rows, "n", "asc")).toEqual(["3", "1", "2"]);
  expect(await sortedSeq(rows, "n", "desc")).toEqual(["1", "2", "3"]);
});

test("sortRows does not mutate its input", async () => {
  env.setSchema("t", sortSchema);
  const res = await env.lua(`
    local rows = { { id = "a", n = 2 }, { id = "b", n = 1 } }
    local cols = dataKit.model.fields("widgets.table", "t", rows, { { attribute = "n" } })
    local sorted = sortRows(rows, cols[1], "asc")
    out = { first = sorted[1].id, input = rows[1].id }
  `);
  expect(res).toEqual({ first: "b", input: "a" });
});

test("a value column sorts, matches and infers its type from the computed values", async () => {
  const res = await env.lua(`
    local rows = { { id = "a", a = 3, b = 7 }, { id = "b", a = 10, b = 1 }, { id = "c", a = 2, b = 2 } }
    local cols = dataKit.model.fields("widgets.table", nil, rows, {
      { label = "Sum", value = function(obj) return obj.a + obj.b end } })
    local ids = {}
    for i, r in ipairs(sortRows(rows, cols[1], "asc")) do ids[i] = r.id end
    local hits = {}
    local filters = { [dataKit.model.stateKey(cols[1])] = { from = 10, to = 11 } }
    for _, r in ipairs(rows) do
      if matches(r, cols, filters) then hits[#hits + 1] = r.id end
    end
    out = { ids = ids, hits = hits, kind = cols[1].kind, inferred = cols[1].inferred,
      attribute = cols[1].attribute, label = cols[1].label,
      editable = dataKit.model.isEditable(cols[1], rows[1], { editable = true }) }
  `);
  expect(res).toEqual({
    ids: ["c", "a", "b"],
    hits: ["a", "b"],
    kind: "number",
    inferred: true,
    label: "Sum",
    editable: false,
  });
});

test("a value column's type comes from schema or type when given, and valueOf reads attribute or value", async () => {
  const res = await env.lua(`
    local rows = { { n = 1 } }
    local cols = dataKit.model.fields("widgets.table", nil, rows, {
      { label = "A", value = function(obj) return tostring(obj.n) end, type = "number" },
      { label = "B", value = function(obj) return obj.n end, schema = { type = "string" }, type = "number" },
      { attribute = "n" } })
    out = { a = cols[1].kind, aInferred = cols[1].inferred == nil, b = cols[2].kind,
      v = { dataKit.model.valueOf(cols[1], rows[1]), dataKit.model.valueOf(cols[3], rows[1]) } }
  `);
  expect(res).toEqual({
    a: "number",
    aInferred: true,
    b: "string",
    v: ["1", 1],
  });
});

test("sortable and filter take booleans only, and need an attribute or value", async () => {
  const res = await env.lua(`
    local rows = { { n = 1 } }
    local function err(spec)
      local cols, e = dataKit.model.fields("widgets.table", nil, rows, { spec })
      return cols == nil and e or "ok"
    end
    out = {
      ok = dataKit.model.fields("widgets.table", nil, rows, {
        { attribute = "n", sortable = true }, { attribute = "n", sortable = false },
        { label = "V", value = function() return 1 end, sortable = true, filter = true } })[3].sortable,
      str = err({ attribute = "n", sortable = "alt" }),
      fn = err({ attribute = "n", sortable = function() return 1 end }),
      filter = err({ attribute = "n", filter = 1 }),
      render = err({ label = "R", render = function() return "x" end, sortable = true }),
      renderFilter = err({ render = function() return "x" end, filter = true }),
    }
  `);
  const sortable =
    "widgets.table: sortable takes true or false; use value(obj) for computed sorting";
  expect(res).toEqual({
    ok: true,
    str: sortable,
    fn: sortable,
    filter: "widgets.table: filter takes true or false",
    render:
      "widgets.table: column R needs attribute or value to sort or filter",
    renderFilter:
      "widgets.table: column 1 needs attribute or value to sort or filter",
  });
});

test("type shorthand maps to schemas, and an unknown type is an error", async () => {
  const res = await env.lua(`
    local rows = { { a = "x", b = "x", c = "x", d = "x", e = "x", f = "x", g = "x", h = "x" } }
    local cols = dataKit.model.fields("widgets.table", nil, rows, {
      { attribute = "a", type = "number" }, { attribute = "b", type = "boolean" },
      { attribute = "c", type = "ref" }, { attribute = "d", type = "text" },
      { attribute = "e", type = "markdown" }, { attribute = "f", type = "url" },
      { attribute = "g", type = "date" }, { attribute = "h", type = "datetime" } })
    local kinds, declared = {}, true
    for i, c in ipairs(cols) do
      kinds[i] = c.kind
      if c.inferred then declared = false end
    end
    local bad, err = dataKit.model.fields("widgets.table", nil, rows, { { attribute = "a", type = "nope" } })
    out = { kinds = kinds, declared = declared, urlFormat = cols[6].schema.format,
      dateFormat = cols[7].schema.format, dateTimeFormat = cols[8].schema.format,
      bad = bad == nil, err = err }
  `);
  expect(res).toEqual({
    kinds: [
      "number",
      "boolean",
      "ref",
      "string",
      "string",
      "string",
      "date",
      "datetime",
    ],
    declared: true,
    urlFormat: "uri",
    dateFormat: "date",
    dateTimeFormat: "date-time",
    bad: true,
    err: "widgets.table: unknown column type nope",
  });
});

/** The filter control a column of `kind` gets: what its open popover holds */
async function filterKindOf(kind: string) {
  const root = (await env.luaRaw(`
    out = tableKit.cells.filterControl({ kind = "${kind}", attribute = "a", label = "A",
      schema = { type = "string", enum = { "v" } } }, {}, nil, function() end)
  `)) as HTMLElement;
  (root.querySelector("button.sb-table-filter") as HTMLElement).click();
  await env.flush();
  const popover = root.querySelector(".sb-table-filter-popover")!;
  if (popover.querySelector(".sb-table-filter-choice")) return "boolean";
  if (popover.querySelector(".sb-table-filter-field")) return "range";
  if (popover.querySelector("input.sb-table-filter-text")) return "contains";
  // The enum offers its one value; there are no people in no rows
  return popover.querySelectorAll("input[type=checkbox]").length > 0
    ? "values"
    : "people";
}

test("filter controls by kind", async () => {
  const kinds = [
    "enum",
    "identities",
    "boolean",
    "number",
    "date",
    "datetime",
    "string",
    "tags",
  ];
  const res: string[] = [];
  for (const kind of kinds) res.push(await filterKindOf(kind));
  expect(res).toEqual([
    "values",
    "people",
    "boolean",
    "range",
    "range",
    "range",
    "contains",
    "contains",
  ]);
});

test("matches combines filters with AND", async () => {
  env.setSchema("t", sortSchema);
  const res = await env.lua(`
    local cols = dataKit.model.fields("widgets.table", "t", {},
      { { attribute = "status" }, { attribute = "title" } })
    local filters = { status = { values = { "open" } }, title = { text = "fix" } }
    local m = matches
    out = {
      m({ status = "open", title = "Fix bug" }, cols, filters),
      m({ status = "open", title = "Other" }, cols, filters),
      m({ status = "done", title = "Fix bug" }, cols, filters),
    }
  `);
  expect(res).toEqual([true, false, false]);
});

test("an active range rejects rows without a value and is inclusive", async () => {
  env.setSchema("t", {
    type: "object",
    properties: { due: { type: "string", format: "date" } },
  });
  const res = await env.lua(`
    local cols = dataKit.model.fields("widgets.table", "t", {}, { { attribute = "due" } })
    local f = { due = { from = "2026-01-01", to = "2026-01-31" } }
    local m = matches
    out = {
      m({ name = "x" }, cols, f),
      m({ due = "2026-01-01" }, cols, f),
      m({ due = "2026-01-31" }, cols, f),
      m({ due = "2025-12-31" }, cols, f),
      m({ due = "2026-02-01" }, cols, f),
    }
  `);
  expect(res).toEqual([false, true, true, false, false]);
});

test("a range filter doesn't match values of another type than its bounds", async () => {
  env.setSchema("t", {
    type: "object",
    properties: {
      due: { type: "string", format: "date" },
      n: { type: "number" },
    },
  });
  const res = await env.lua(`
    local cols = dataKit.model.fields("widgets.table", "t", {}, { { attribute = "due" }, { attribute = "n" } })
    local m = matches
    local dates = { due = { from = "2026-01-01", to = "2026-01-31" } }
    local numbers = { n = { from = 1, to = 10 } }
    out = {
      m({ due = 20260115 }, cols, dates),
      m({ due = { "2026-01-15" } }, cols, dates),
      m({ due = true }, cols, dates),
      m({ due = "2026-01-15" }, cols, dates),
      m({ n = "abc" }, cols, numbers),
      m({ n = { 5 } }, cols, numbers),
      m({ n = "5" }, cols, numbers),
    }
  `);
  expect(res).toEqual([false, false, false, true, false, false, true]);
});

test("datetime columns, with or without allowDate, sort by epoch and filter by local YYYY-MM-DD range", async () => {
  env.setSchema("t", {
    type: "object",
    properties: {
      at: { type: "string", format: "date-time" },
      when: {
        anyOf: [
          { type: "string", format: "date" },
          { type: "string", format: "date-time" },
        ],
      },
    },
  });
  const res = await env.lua(`
    local cols = dataKit.model.fields("widgets.table", "t", {}, {
      { attribute = "at" },
      { attribute = "when" },
    })
    local mixed = {
      { id = "mid", when = date.fromParts { year = 2026, month = 12, day = 2, hour = 12, min = 0, sec = 0 } },
      { id = "day", when = "2026-12-02" },
      { id = "bad", when = "not-a-date" },
      { id = "none" },
      { id = "next", when = "2026-12-03" },
    }
    local sortedIds = {}
    for i, r in ipairs(sortRows(mixed, cols[2], "asc")) do sortedIds[i] = r.id end

    local utcLate = "2026-12-02T23:30:00Z"
    local localDay = date.parse(utcLate).date
    local m = matches
    out = {
      sortedIds = sortedIds,
      matchesLocal = m({ at = utcLate }, cols, { at = { from = localDay, to = localDay } }),
      rejectsOther = m({ at = utcLate }, cols, { at = { from = "2026-12-01", to = "2026-12-01" } }),
      rejectsBad = m({ at = "nope" }, cols, { at = { from = "2026-12-01", to = "2026-12-31" } }),
      matchesDateOnly = m({ when = "2026-12-02" }, cols, { when = { from = "2026-12-02", to = "2026-12-02" } }),
    }
  `);
  expect(res).toEqual({
    sortedIds: ["day", "mid", "next", "bad", "none"],
    matchesLocal: true,
    rejectsOther: false,
    rejectsBad: false,
    matchesDateOnly: true,
  });
});

test("people filter matches any listed identity case-insensitively", async () => {
  env.setSchema("t", {
    type: "object",
    properties: {
      assignee: { type: "string", format: "identities" },
    },
  });
  const res = await env.lua(`
    local cols = dataKit.model.fields("widgets.table", "t", {}, { { attribute = "assignee" } })
    local m = matches
    local row = { assignee = "@Sam @lee" }
    out = {
      m(row, cols, { assignee = { people = { "sam" } } }),
      m(row, cols, { assignee = { people = { "@LEE" } } }),
      m(row, cols, { assignee = { people = { "kim" } } }),
    }
  `);
  expect(res).toEqual([true, true, false]);
});

test("boolean and list-contains filters", async () => {
  env.setSchema("t", sortSchema);
  const res = await env.lua(`
    local cols = dataKit.model.fields("widgets.table", "t", {},
      { { attribute = "done" }, { attribute = "labels" } })
    local m = matches
    out = {
      m({ done = true }, cols, { done = { value = true } }),
      m({ done = false }, cols, { done = { value = true } }),
      m({ done = false }, cols, { done = { value = false } }),
      m({ labels = { "Urgent", "x" } }, cols, { labels = { text = "urg" } }),
      m({ labels = { "x" } }, cols, { labels = { text = "urg" } }),
    }
  `);
  expect(res).toEqual([true, false, true, true, false]);
});

test("isEditable: readOnly schema, unknown kind, render column, page name, opts.readOnly and per-row functions", async () => {
  const res = await env.lua(`
    local e = dataKit.model.isEditable
    local col = { attribute = "title", kind = "string", schema = { type = "string" } }
    local function with(extra)
      local c = {}
      for k, v in pairs(col) do c[k] = v end
      for k, v in pairs(extra) do c[k] = v end
      return c
    end
    local item = { tag = "issue" }
    out = {
      readOnlyOpt = e(col, item, { readOnly = true, editable = true }),
      noAttribute = e(with({ attribute = false }), item, { editable = true }),
      schemaReadOnly = e(with({ schema = { type = "string", readOnly = true } }), item, { editable = true }),
      unknownKind = e(with({ kind = "unknown" }), item, { editable = true }),
      pageName = e(with({ attribute = "name" }), { tag = "page" }, { editable = true }),
      pageNameColumn = e(with({ attribute = "name", editable = true }), { tag = "page" }, {}),
      pageNameRowFn = e(with({ attribute = "name", editable = function() return true end }), { tag = "page" }, {}),
      pageNameReadOnly = e(with({ attribute = "name", editable = true }), { tag = "page" }, { readOnly = true }),
      nonPageName = e(with({ attribute = "name" }), item, { editable = true }),
      inferred = e(with({ inferred = true, editable = true }), item, { editable = true }),
      optsEditable = e(col, item, { editable = true }),
      notEditableByDefault = e(col, item, {}),
      columnTrue = e(with({ editable = true }), item, {}),
      columnFalseBeatsOpts = e(with({ editable = false }), item, { editable = true }),
      perRowTrue = e(with({ editable = function(obj) return obj.tag == "issue" end }), item, {}),
      perRowFalse = e(with({ editable = function(obj) return obj.tag == "issue" end }), { tag = "x" }, {}),
    }
  `);
  expect(res).toEqual({
    readOnlyOpt: false,
    noAttribute: false,
    schemaReadOnly: false,
    unknownKind: false,
    pageName: false,
    pageNameColumn: true,
    pageNameRowFn: true,
    pageNameReadOnly: false,
    nonPageName: true,
    inferred: false,
    optsEditable: true,
    notEditableByDefault: false,
    columnTrue: true,
    columnFalseBeatsOpts: false,
    perRowTrue: true,
    perRowFalse: false,
  });
});

test("isEditable gives the hint for an inferred column asked to edit, and only then", async () => {
  const res = await env.lua(`
    local col = { attribute = "x", kind = "string", schema = { type = "string" }, inferred = true }
    local function hint(c, opts)
      local ok, h = dataKit.model.isEditable(c, { x = 1 }, opts)
      return { ok = ok, hint = h or false }
    end
    local asked = {}
    for k, v in pairs(col) do asked[k] = v end
    asked.editable = true
    out = {
      columnAsks = hint(asked, {}),
      tableAsks = hint(col, { editable = true }),
      notAsked = hint(col, {}),
      readOnly = hint(asked, { readOnly = true }),
      declared = hint({ attribute = "x", kind = "string", schema = { type = "string" }, editable = true }, {}),
    }
  `);
  const h = { ok: false, hint: "Define a schema for x to edit it" };
  expect(res).toEqual({
    columnAsks: h,
    tableAsks: h,
    notAsked: { ok: false, hint: false },
    readOnly: { ok: false, hint: false },
    declared: { ok: true, hint: false },
  });
});
