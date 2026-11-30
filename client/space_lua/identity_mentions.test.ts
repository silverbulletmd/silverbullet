import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { evalStatement } from "./eval.ts";
import { parseBlock } from "./parse.ts";
import {
  jsToLuaValue,
  LuaEnv,
  LuaRuntimeError,
  LuaStackFrame,
  luaValueToJS,
} from "./runtime.ts";
import { declaredIdentityNames } from "../../plugs/index/identity.ts";
import { luaBuildStandardEnv } from "./stdlib.ts";

async function run(
  recipient: string | null = "@HELPER",
  limit: number | null = 10,
  own: string | null = "self",
  offset = 0,
  inbox = false,
) {
  const env = new LuaEnv(luaBuildStandardEnv());
  const relations = [
    {
      to: "@helper",
      page: "Review",
      from: "Review@4",
      range: [4, 11],
      by: ["@mira"],
      snippet: "Question",
      fromTag: "paragraph",
      inComment: false,
    },
    {
      to: "@helper",
      page: "Tasks",
      from: "Tasks@8",
      range: [8, 15],
      fromTag: "task",
      inComment: false,
      by: [],
      snippet: "Already done",
    },
    {
      to: "@helper",
      page: "Notes",
      from: "Notes@19",
      range: [19, 26],
      inComment: true,
      fromTag: "paragraph",
      by: [],
      snippet: "Unsigned",
    },
    {
      to: "@garden's-helper",
      page: "Other",
      range: [0, 8],
    },
  ];
  env.set(
    "index",
    jsToLuaValue({
      relations: (type: string) =>
        jsToLuaValue(
          type === "at-mention"
            ? relations
            : [
                {
                  to: "@helper",
                  toTag: "identity",
                  page: "Assigned",
                  snippet: "Whole page",
                },
                { to: "@helper", toTag: "page", page: "Not an identity" },
              ],
        ),
      getObjectByRef: () => jsToLuaValue({ done: true }),
    }),
  );
  env.set(
    "system",
    jsToLuaValue({
      listAccounts: () =>
        jsToLuaValue(own ? [{ me: true, username: own }] : []),
      invokeFunction: () =>
        jsToLuaValue([
          { id: "@mira", name: "Mira" },
          ...(own ? [{ id: `@${own}`, name: own }] : []),
        ]),
    }),
  );
  env.set("config", jsToLuaValue({ get: (_path: unknown, d: unknown) => d }));
  env.set("recipient", jsToLuaValue(recipient));
  env.set("options", jsToLuaValue({ limit, offset }));
  const markdown = readFileSync(
    new URL("../../libraries/Library/Std/APIs/Identity.md", import.meta.url),
    "utf8",
  );
  let code =
    [...markdown.matchAll(/```space-lua\n([\s\S]*?)```/g)]
      .map((match) => match[1])
      .join("\n") + "\nreturn identity.mentions(recipient, options)";
  if (inbox) {
    const inboxMarkdown = readFileSync(
      new URL(
        "../../libraries/Library/Std/Editor/Mention Inbox.md",
        import.meta.url,
      ),
      "utf8",
    );
    code =
      code.replace("return identity.mentions(recipient, options)", "") +
      "\nlocal definition\nview = {define = function(spec) definition = spec end}\n" +
      [...inboxMarkdown.matchAll(/```space-lua\n([\s\S]*?)```/g)]
        .map((match) => match[1])
        .join("\n") +
      "\nreturn definition.source()";
  }
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  try {
    const result = await evalStatement(parseBlock(code), env, sf, true);
    if (result?.ctrl !== "return") throw new Error("Expected a return value");
    return luaValueToJS(result.values[0], sf);
  } catch (error) {
    throw new Error(
      error instanceof LuaRuntimeError
        ? error.toPrettyString(code)
        : String(error),
    );
  }
}

test("mentions retain authors, UTF-16 refs, comments and page recipients, excluding completed tasks", async () => {
  const result = await run();
  expect(result.total).toBe(3);
  expect(result.truncated).toBe(false);
  expect(result.mentions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        page: "Review",
        pos: 4,
        ref: "Review@4",
        by: ["Mira"],
        replyTo: "Mira",
      }),
      expect.objectContaining({
        page: "Notes",
        inComment: true,
        replyTo: "self",
      }),
      expect.objectContaining({
        page: "Assigned",
        kind: "page",
        replyTo: "self",
      }),
    ]),
  );
});

test("limits report truncation and unknown identity never invents a recipient", async () => {
  const result = await run("helper", 1, null);
  expect(result.total).toBe(3);
  expect(result.mentions).toHaveLength(1);
  expect(result.truncated).toBe(true);
  const anonymous = await run("helper", 10, null);
  expect(
    anonymous.mentions.find((item: { page: string }) => item.page === "Notes")
      .replyTo,
  ).toBeUndefined();
});

test("invalid input fails before looking up mentions", async () => {
  await expect(run("bad name")).rejects.toThrow("invalid recipient");
  await expect(run("@")).rejects.toThrow("invalid recipient");
  await expect(run("helper", 0)).rejects.toThrow();
});

test("apostrophes in indexed identities are supported", async () => {
  const result = await run("garden's-helper");
  expect(result.total).toBe(1);
  expect(result.mentions[0].page).toBe("Other");
});

test("pagination preserves order and reports remaining matches", async () => {
  const result = await run("helper", 1, "self", 1);
  expect(result.mentions[0].page).toBe("Notes");
  expect(result.total).toBe(3);
  expect(result.truncated).toBe(true);
  expect((await run("helper", 1, "self", 2)).truncated).toBe(false);
  expect(
    Object.keys((await run("helper", 1, "self", 9)).mentions),
  ).toHaveLength(0);
  await expect(run("helper", 1, "self", -1)).rejects.toThrow();
});

test("omitted recipient and limit include all recipients for the inbox", async () => {
  const result = await run(null, null);
  expect(result.total).toBe(4);
  expect(result.mentions).toHaveLength(4);
  expect(result.truncated).toBe(false);
  expect(
    result.mentions.find((m: { page: string }) => m.page === "Review"),
  ).toMatchObject({ target: "@helper", range: [4, 11] });
  expect((await run("nobody")).total).toBe(0);
});

test("Mention Inbox consumes the shared API and preserves navigation and authors", async () => {
  const rows = await run(null, null, "self", 0, true);
  expect(rows).toHaveLength(4);
  expect(rows.find((m: { page: string }) => m.page === "Other")).toMatchObject({
    snippet: "@garden's-helper",
  });
  expect(rows.find((m: { page: string }) => m.page === "Review")).toMatchObject(
    {
      ref: "Review@4",
      range: [4, 11],
      by: "@Mira",
      target: "@helper",
      declared: false,
    },
  );
  expect(
    rows.find((m: { page: string }) => m.page === "Assigned"),
  ).toMatchObject({ ref: "Assigned", declared: true, recipient: "@helper" });
});

// One parsing rule for identity values: the indexer's `recipients:` parse and
// Lua's `identity.list` must agree on every case.
const identityValueCases: [unknown, string[]][] = [
  ["@sam, alex  @@pat", ["sam", "alex", "@pat"]],
  ["ada,sales", ["ada", "sales"]],
  [
    ["sam", "@alex", " Pete Smith "],
    ["sam", "alex", "PeteSmith"],
  ],
  ["[[Team/Ops Squad]] ada", ["ada"]],
  [["[[Team]]", "ada"], ["ada"]],
  ["@ , @@", ["@"]],
  [null, []],
];

test("identity.list follows the indexer's recipients rule, and identity.includes matches by it", async () => {
  const env = new LuaEnv(luaBuildStandardEnv());
  const markdown = readFileSync(
    new URL("../../libraries/Library/Std/APIs/Identity.md", import.meta.url),
    "utf8",
  );
  env.set(
    "cases",
    jsToLuaValue(identityValueCases.map(([value]) => ({ value }))),
  );
  const code =
    [...markdown.matchAll(/```space-lua\n([\s\S]*?)```/g)]
      .map((match) => match[1])
      .join("\n") +
    `
local lists = {}
for i, c in ipairs(cases) do lists[i] = identity.list(c.value) end
return {
  lists = lists,
  incStr = identity.includes("sam, @alex", "@SAM"),
  incList = identity.includes({ "@sam", "alex" }, "alex"),
  incMiss = identity.includes("@sam", "al"),
  incNil = identity.includes(nil, "sam"),
}`;
  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const result = await evalStatement(parseBlock(code), env, sf, true);
  if (result?.ctrl !== "return") throw new Error("Expected a return value");
  const out = luaValueToJS(result.values[0], sf);
  identityValueCases.forEach(([value, expected], i) => {
    expect(declaredIdentityNames(value)).toEqual(expected);
    // An empty Lua table converts to `{}`, not `[]`.
    const listed = out.lists[i];
    expect(Array.isArray(listed) ? listed : []).toEqual(
      expected.map((name) => `@${name}`),
    );
  });
  expect(out).toMatchObject({
    incStr: true,
    incList: true,
    incMiss: false,
    incNil: false,
  });
});

test("schema.identities mention opt-in supports true, callback predicate, and Mention Inbox rendering", async () => {
  const env = new LuaEnv(luaBuildStandardEnv());
  const schemaMd = readFileSync(
    new URL("../../libraries/Library/Std/APIs/Schema.md", import.meta.url),
    "utf8",
  );
  const identityMd = readFileSync(
    new URL("../../libraries/Library/Std/APIs/Identity.md", import.meta.url),
    "utf8",
  );
  const inboxMd = readFileSync(
    new URL(
      "../../libraries/Library/Std/Editor/Mention Inbox.md",
      import.meta.url,
    ),
    "utf8",
  );
  const extract = (md: string) =>
    [...md.matchAll(/```space-lua\n([\s\S]*?)```/g)]
      .map((m) => m[1])
      .join("\n");

  const objectsByTag: Record<string, any[]> = {
    issue: [
      {
        tag: "page",
        name: "Issues/ISS-00001",
        ref: "Issues/ISS-00001",
        displayName: "Fix sync retry",
        status: "open",
        done: false,
        assignee: ["@sam"],
        watchers: ["@sam"],
      },
      {
        tag: "page",
        name: "Issues/ISS-00002",
        ref: "Issues/ISS-00002",
        displayName: "Already shipped",
        status: "done",
        done: true,
        assignee: ["@sam"],
      },
      {
        tag: "data",
        page: "Sprint",
        ref: "Sprint@42",
        pos: 42,
        displayName: "Review PR",
        status: "in-review",
        done: false,
        reviewer: "@alex",
      },
    ],
    proposal: [
      {
        tag: "page",
        name: "Proposals/RFC-1",
        ref: "Proposals/RFC-1",
        owner: "@sam",
        stage: "draft",
      },
      {
        tag: "page",
        name: "Proposals/RFC-2",
        ref: "Proposals/RFC-2",
        owner: "@sam",
        stage: "archived",
      },
    ],
    broken: [
      {
        tag: "page",
        name: "Broken/1",
        ref: "Broken/1",
        assignee: "@sam",
      },
    ],
  };

  env.set(
    "index",
    jsToLuaValue({
      relations: () => jsToLuaValue([]),
      objects: (tag: string) => jsToLuaValue(objectsByTag[tag] ?? []),
    }),
  );
  env.set(
    "system",
    jsToLuaValue({
      listAccounts: () => jsToLuaValue([{ me: true, username: "sam" }]),
      invokeFunction: () => jsToLuaValue([{ id: "@sam", name: "sam" }]),
    }),
  );

  const code = [
    extract(schemaMd),
    `
    local tagConfigs = {
      issue = {
        icon = "circle-dot",
        schema = {
          type = "object",
          properties = {
            assignee = schema.identities {
              mention = function(o) return not o.done end,
            },
            reviewer = schema.identities { mention = true },
            watchers = schema.identities(),
          },
        },
      },
      proposal = {
        schema = {
          type = "object",
          properties = {
            owner = schema.identities {
              mention = function(o) return o.stage ~= "archived" end,
            },
          },
        },
      },
      broken = {
        schema = {
          type = "object",
          properties = {
            assignee = schema.identities { mention = "not _.done" },
          },
        },
      },
    }
    config = {
      get = function(path, default)
        if type(path) == "string" then
          return path == "tags" and tagConfigs or default
        end
        local cur = { tags = tagConfigs }
        for _, k in ipairs(path) do
          if type(cur) ~= "table" then return default end
          cur = cur[k]
        end
        return cur == nil and default or cur
      end,
    }
    `,
    extract(identityMd),
    `
    local viewDef
    view = { define = function(spec) viewDef = spec end }
    `,
    extract(inboxMd),
    `
    local rows = viewDef.source()
    local issueRow
    for _, r in ipairs(rows) do
      if r.page == "Issues/ISS-00001" then issueRow = r end
    end
    return {
      sam = identity.mentions("sam"),
      all = identity.mentions(),
      rows = rows,
      issueIcon = viewDef.presentation.row.icon(issueRow),
      issueDeco = viewDef.presentation.row.decorations(issueRow),
      dropdown = viewDef.dropdown.options(rows),
    }
    `,
  ].join("\n");

  const sf = LuaStackFrame.createWithGlobalEnv(env);
  const result = await evalStatement(parseBlock(code), env, sf, true);
  if (result?.ctrl !== "return") throw new Error("Expected a return value");
  const out = luaValueToJS(result.values[0], sf);

  // sam sees the open issue and the draft proposal (callbacks), not the done
  // issue, the archived proposal, watchers (no opt-in) or a string rule
  expect(out.sam.total).toBe(2);
  expect(out.sam.mentions).toEqual([
    expect.objectContaining({
      kind: "attribute",
      fromTag: "issue",
      attribute: "assignee",
      page: "Issues/ISS-00001",
      ref: "Issues/ISS-00001",
      target: "@sam",
      snippet: "Fix sync retry",
    }),
    expect.objectContaining({
      kind: "attribute",
      fromTag: "proposal",
      attribute: "owner",
      page: "Proposals/RFC-1",
      ref: "Proposals/RFC-1",
      target: "@sam",
    }),
  ]);

  // all includes Sprint data-block reviewer (@alex) with pos=42
  expect(out.all.total).toBe(3);
  expect(
    out.all.mentions.find((m: { page: string }) => m.page === "Sprint"),
  ).toMatchObject({
    kind: "attribute",
    fromTag: "issue",
    attribute: "reviewer",
    ref: "Sprint@42",
    pos: 42,
    target: "@alex",
    snippet: "Review PR",
  });

  // Without a displayName there is no snippet; the Inbox names the attribute
  expect(out.sam.mentions[1].snippet).toBeUndefined();
  expect(
    out.rows.find((r: { page: string }) => r.page === "Proposals/RFC-1"),
  ).toMatchObject({ snippet: "owner: @sam" });

  // Mention Inbox uses tag icon, attribute decoration, declared=true, and unions @alex into dropdown
  expect(out.issueIcon).toBe("circle-dot");
  expect(out.issueDeco).toEqual([{ text: "assignee", position: "right" }]);
  expect(out.dropdown).toEqual([
    { label: "alex", value: "@alex" },
    { label: "sam", value: "@sam" },
  ]);
});
