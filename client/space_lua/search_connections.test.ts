import { expect, test } from "vitest";
import type {
  QueryOptions,
  SearchResult,
} from "../../plug-api/types/search.ts";
import { parseMarkdown } from "../markdown_parser/parser.ts";
import { pageSpaceLua } from "../space_lua_blocks_test_util.ts";
import { evalStatement } from "./compiler/compile.ts";
import { parseBlock } from "./parse.ts";
import {
  jsToLuaValue,
  LuaEnv,
  LuaStackFrame,
  luaValueToJS,
} from "./runtime.ts";
import { luaBuildStandardEnv } from "./stdlib.ts";

type Find = (text: string, options: QueryOptions) => SearchResult;

async function runSearch(
  expression: string,
  find?: Find,
  extra: string[] = [],
  setup = "",
) {
  const env = new LuaEnv(luaBuildStandardEnv());
  const relations = [
    {
      page: "Diary",
      from: "Diary@4",
      to: "Pond",
      kind: "mention",
      range: [4, 12],
      snippet: "See [[Pond]]",
    },
    {
      page: "Diary",
      from: "Diary",
      to: "Pond",
      kind: "mention",
      range: [32, 40],
    },
    {
      page: "Diary",
      from: "Diary",
      to: "Orchard",
      kind: "project",
      range: [60, 71],
    },
    {
      page: "Minutes",
      from: "Pond",
      to: "Pump",
      kind: "co-mention",
      via: "Minutes@0",
      range: [0, 8],
      snippet: "[[Pond]] and [[Pump]]",
    },
    {
      page: "Minutes",
      from: "Pump",
      to: "Pond",
      kind: "co-mention",
      via: "Minutes@0",
      range: [13, 21],
    },
    { page: "Pond", from: "Pond@1", to: "Water", kind: "supply" },
    {
      page: "Pond",
      from: "Pond",
      to: "https://example.org",
      toTag: "url",
      kind: "mention",
    },
    { page: "Pond", from: "Pond", to: "Pond", kind: "mention" },
  ];
  if (find) {
    for (const page of ["Library/Tools", "Hidden", "Missing", ...extra]) {
      relations.push({ page: "Pond", from: "Pond", to: page, kind: "mention" });
    }
  }
  const pages = [
    "Pond",
    "Water",
    "Diary",
    "Minutes",
    "Orchard",
    "Pump",
    "Library/Tools",
    "Hidden",
    ...extra,
  ].map((name) => ({ name, pageDecoration: { hide: name === "Hidden" } }));
  env.set(
    "index",
    jsToLuaValue({
      pages: () => jsToLuaValue(pages),
      contentPages: () =>
        jsToLuaValue(pages.filter((p) => !p.name.startsWith("Library/"))),
      libraryPages: () =>
        jsToLuaValue(pages.filter((p) => p.name.startsWith("Library/"))),
      relations: (kind?: string) =>
        jsToLuaValue(relations.filter((r) => !kind || r.kind === kind)),
    }),
  );
  env.set(
    "search",
    jsToLuaValue(
      find
        ? {
            find: (text: string, options: QueryOptions) =>
              jsToLuaValue(find(text, options)),
          }
        : {},
    ),
  );
  env.set("config", jsToLuaValue({ define: () => {} }));
  env.set("parseMarkdown", (text: string) => jsToLuaValue(parseMarkdown(text)));
  const views = `
    local related
    command = {define = function() end}
    view = {define = function(spec)
      if spec.name == "std.relatedPages" then related = spec end
    end}
  `;
  const lua = pageSpaceLua("libraries/Library/Std/APIs/Search.md");
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  try {
    await evalStatement(
      parseBlock(views + setup + lua + "\nout = " + expression),
      env,
      sf,
    );
  } catch (e) {
    throw new Error(String(e));
  }
  return luaValueToJS(env.get("out"), sf);
}

const relatedSetup = `
  editor = { getCurrentPage = function() return "Pond" end }
  config.get = function() return {limit = 5} end
  widget = {
    markdown = function(s) return s end,
    markdownSummary = function(s) return s end,
    new = function(spec) return spec.markdown end
  }
  markdown = {
    parseMarkdown = parseMarkdown,
    renderParseTree = function(node) return node.children[1].text end,
    link = function(ref) return "[[" .. ref .. "]]" end
  }
  space = { readPage = function(name) return "# Title\\nOpening of " .. name end }
  local edges = index.relations()
  index.relations = function() return edges end
  table.insert(edges, {page="Orchard", from="Orchard", to="Water", kind="project", range={8,15}})
  table.insert(edges, {page="Orchard", from="Orchard", to="Water", kind="mention", range={53,60}})
  for _, name in ipairs({"Hidden","Library/Tools","Missing"}) do
    table.insert(edges, {page=name, from=name, to="Water", kind="mention"})
    table.insert(edges, {page=name, from="Pond", to="Diary", kind="co-mention"})
    table.insert(edges, {page="Diary", from="Pond", to=name, kind="co-mention"})
  end
`;

function relatedView(setup = "", dock = "page-bottom") {
  return runSearch(
    `related.content({dock="${dock}"})`,
    undefined,
    [],
    relatedSetup + setup + "\n",
  );
}

test("Related Pages uses co-mentions and shared targets without a search backend", async () => {
  const md = await relatedView();
  expect(md).toContain("[[Pump@8]]");
  expect(md).toContain("Mentioned together in [[Minutes@0]]");
  expect(md).toContain("Opening of Pump");
  expect(md).toContain("Also links to [[Water]]");
  expect(md.match(/\[\[Orchard@8\]\]/g)).toHaveLength(1);
  expect(md).not.toMatch(/Hidden|Library|Missing|Diary|\[\[Pond/);
});

test("Related Pages merges duplicate signals and keeps the semantic passage and graph evidence", async () => {
  const md = await relatedView(`
    config.get = function() return {limit=2} end
    search.status = function() return {backend="semantic", capabilities={related=true}} end
    search.related = function(page, opts)
      assert(page == "Pond" and opts.scope == "pages")
      return {items={
        {page="Diary", pos=42, excerpt="Watering notes"},
        {page="Pump", pos=19, excerpt="Pump pressure"}
      }}
    end`);
  expect(md).toContain("[[Pump@19]]");
  expect(md).toContain("Pump pressure");
  expect(md).toContain("Mentioned together in [[Minutes@0]]");
  expect(md).toContain("[[Diary@42]]");
  expect(md).toContain("Similar topic");
  expect(md).not.toMatch(/Orchard|Opening of/);
});

test("Related Pages survives unavailable semantic results and unreadable excerpts", async () => {
  const md = await relatedView(`
    search.status = function() return {backend="semantic", capabilities={related=true}} end
    search.related = function() error("not indexed yet") end
    space.readPage = function() error("offline") end`);
  expect(md).toContain("[[Pump]]");
  expect(md).toContain("[[Minutes@0]]");
});

test("full-text navigation needs no search request and only reads the displayed suggestion", async () => {
  const result = await runSearch(
    `(function()
      requests = 0
      related.content({dock="page-bottom"})
      return {requests=requests, reads=reads}
    end)()`,
    undefined,
    [],
    relatedSetup +
      `
      config.get = function() return {limit=1} end
      local reads, requests = {}, 0
      search.status = function()
        requests = requests + 1
        return {backend="fulltext", capabilities={related=false}}
      end
      space.readPage = function(page) table.insert(reads, page) return "A note" end
    `,
  );
  expect(result).toEqual({ requests: 0, reads: ["Pump"] });
});

test("an empty Related Pages widget is quiet on the page and explains itself elsewhere", async () => {
  const setup = 'editor.getCurrentPage = function() return "Water" end';
  expect(await relatedView(setup)).toBe("");
  expect(await relatedView(setup, "rhs")).toContain("No related pages");
});
test("shared neighbors outrank repeated mentions and retain the evidence for both seeds", async () => {
  expect(
    await runSearch('search.connections({"Pond","Orchard"},{limit=1})'),
  ).toMatchObject({
    total: 3,
    truncated: true,
    items: [
      {
        ref: "Diary",
        seeds: 2,
        evidence: [
          {
            page: "Diary",
            kind: "mention",
            from: "Diary@4",
            to: "Pond",
            pos: 4,
            sourceRef: "Diary@4",
            snippet: "See [[Pond]]",
          },
          { page: "Diary", kind: "project", to: "Orchard" },
        ],
      },
    ],
  });
});
test("exact sources include repeated mentions beyond the evidence sample", async () => {
  const result = await runSearch(
    'search.connections({"Pond","Orchard"},{sourceRefs=true,limit=1})',
  );
  expect(result.items[0].sources).toBe(1);
  expect(result.items[0].sourceRefs).toEqual([
    "Diary@4",
    "Diary@32",
    "Diary@60",
  ]);
  expect(result.items[0].evidence).toHaveLength(2);
  expect(
    (await runSearch('search.connections("Pond")')).items[0],
  ).not.toHaveProperty("sourceRefs");
});
test("co-mentions lead back to their shared scope, typed edges include nested items", async () => {
  expect(
    await runSearch('search.connections("Pond",{kind="co-mention"})'),
  ).toMatchObject({
    total: 1,
    items: [
      {
        ref: "Pump",
        evidence: [
          { via: "Minutes@0", page: "Minutes", pos: 0, sourceRef: "Minutes@0" },
        ],
      },
    ],
  });
  expect(
    await runSearch('search.connections("Pond",{kind="supply"})'),
  ).toMatchObject({
    total: 1,
    items: [
      {
        ref: "Water",
        evidence: [{ from: "Pond@1", kind: "supply", sourceRef: "Pond" }],
      },
    ],
  });
});

function hits(...pages: string[]): SearchResult {
  return {
    items: pages.map((page, i) => ({
      page,
      pos: i * 10,
      line: i + 1,
      excerpt: "valve",
      highlights: [],
    })),
    total: new Set(pages).size,
    partial: false,
    notice: null,
  };
}

test("explore ranks connected passages, keeps the match and its link separate and searches once per set", async () => {
  const calls: QueryOptions[] = [];
  const result = await runSearch(
    'search.explore("valve", {near={"Orchard"}, depth=2, mode="phrase", limit=2})',
    (text, options) => {
      expect(text).toBe("valve");
      calls.push(options);
      return options.include
        ? hits("Pond", "Diary")
        : hits("Meadow", "Pond", "Pond", "Diary");
    },
  );
  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatchObject({ mode: "phrase", scope: "pages" });
  expect(calls[1]).toMatchObject({ mode: "phrase", scope: "pages" });
  expect(calls[1].include?.sort()).toEqual(["Diary", "Orchard", "Pond"]);
  expect(result.items.map((m: { page: string }) => m.page)).toEqual([
    "Diary",
    "Pond",
  ]);
  expect(result.items[1]).toMatchObject({
    sourceRef: "Pond@10",
    distance: 2,
    path: [
      {
        seed: "Orchard",
        from: "Diary",
        to: "Orchard",
        kind: "project",
        sourceRef: "Diary@60",
      },
      { kind: "mention", sourceRef: "Diary@4" },
    ],
  });
  expect(result.truncated).toBe(true);
});

test("automatic seeds are distinct, graph-only leads stay separate, filters and warnings survive", async () => {
  const result = await runSearch('search.explore("valve")', (_text, opts) => {
    if (!opts.include) return { ...hits("Pond", "Pond"), notice: "Building" };
    expect(opts.include.sort()).toEqual(["Diary", "Pump", "Water"]);
    return { ...hits("Pump"), partial: true, notice: "Behind" };
  });
  expect(result.seeds).toEqual(["Pond"]);
  expect(result.items).toHaveLength(2);
  expect(result.items[1]).toMatchObject({
    page: "Pump",
    sourceRef: "Pump@0",
    path: [{ kind: "co-mention", sourceRef: "Minutes@0" }],
  });
  expect(result.leads.map((m: { page: string }) => m.page).sort()).toEqual([
    "Diary",
    "Water",
  ]);
  expect(result.partial).toBe(true);
  expect(result.notice).toContain("Behind");
  expect(result.notice).toContain("Building");
});

test("without seeds explore does no speculative search, and rejects invalid limits", async () => {
  let calls = 0;
  const find = () => {
    calls++;
    return hits();
  };
  const result = await runSearch('search.explore("missing")', find);
  expect(Object.keys(result.items)).toHaveLength(0);
  expect(calls).toBe(1);
  for (const args of [
    '" "',
    '"a",{depth=3}',
    '"a",{limit=0}',
    '"a",{near={}}',
  ]) {
    await expect(
      runSearch("search.explore(" + args + ")", find),
    ).rejects.toThrow();
  }
  expect(calls).toBe(1);
});

test("an unrelated price remains identifiable even when it is the only text match", async () => {
  const result = await runSearch(
    'search.explore("price",{near="Orchard"})',
    (_text, opts) => (opts.include ? hits() : hits("Meadow")),
  );
  expect(result.items[0]).toMatchObject({ page: "Meadow", outside: true });
  expect(result.notice).toMatch(/no matching passage/i);
  expect(result.leads[0]).toMatchObject({ page: "Diary", distance: 1 });
});
test("shared support raises a result and repeated seeds count once", async () => {
  const result = await runSearch(
    'search.explore("valve",{near={"Pond","Orchard","Pond"}})',
    () => hits("Water", "Diary"),
  );
  expect(result.seeds).toEqual(["Pond", "Orchard"]);
  expect(result.items[0]).toMatchObject({
    page: "Diary",
    parents: 2,
    sources: 1,
    sourceRef: "Diary@10",
  });
});
test("a missing starting page gives an explicit warning and no second search", async () => {
  const result = await runSearch(
    'search.explore("valve",{near="Missing"})',
    (_text, opts) => {
      expect(opts.include).toBeUndefined();
      return hits("Diary");
    },
  );
  expect(result.notice).toContain("starting page");
  expect(result.partial).toBe(true);
});

test("an unknown seed does not silently disappear from a partially valid list", async () => {
  const result = await runSearch(
    'search.explore("valve",{near={"Pond","Missing"}})',
    () => hits("Pond"),
  );
  expect(result.partial).toBe(true);
  expect(result.seeds).toEqual(["Pond"]);
  expect(result.notice).toContain("starting page");
});
test("all scope reaches Library pages while still excluding hidden and missing pages", async () => {
  const result = await runSearch(
    'search.explore("valve",{scope="all",near="Pond"})',
    (_text, opts) => {
      if (opts.include)
        expect(opts.include.sort()).toEqual([
          "Diary",
          "Library/Tools",
          "Pond",
          "Pump",
          "Water",
        ]);
      return opts.include ? hits("Library/Tools") : hits();
    },
  );
  expect(result.items[0]).toMatchObject({
    page: "Library/Tools",
    nearRank: 1,
    distance: 1,
  });
});

test("a hub keeps actual matches and typed links in the bounded expansion", async () => {
  const result = await runSearch(
    'search.explore("valve",{near="Pond"})',
    (_text, opts) => {
      if (opts.include) {
        expect(opts.include).toHaveLength(26);
        expect(opts.include).toContain("Water");
        expect(opts.include).toContain("Pump");
      }
      return hits("Pump");
    },
    Array.from({ length: 40 }, (_, i) => "Branch " + i),
  );
  expect(result.truncated).toBe(true);
  expect(result.items[0].distance).toBe(1);
  expect(result.leads[0].page).toBe("Water");
});
