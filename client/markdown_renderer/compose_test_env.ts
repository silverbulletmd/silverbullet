import { readFileSync } from "node:fs";
import path from "node:path";
import { wikiLink } from "../lib/wiki_link.ts";
import { viewRowsMarkdown } from "../navigator/rows_markdown.ts";
import type { Space } from "../space.ts";
import { evalStatement } from "../space_lua/compiler/compile.ts";
import { PageScopes } from "../space_lua/page_scope.ts";
import { parseBlock } from "../space_lua/parse.ts";
import {
  jsToLuaValue,
  LuaEnv,
  LuaStackFrame,
  luaValueToJS,
} from "../space_lua/runtime.ts";
import { luaBuildStandardEnv } from "../space_lua/stdlib.ts";
import type { SpaceLuaEnvironment } from "../space_lua.ts";
import {
  memoizeParseBlock,
  pageSpaceLua,
} from "../space_lua_blocks_test_util.ts";
import {
  createRenderContext,
  type RenderHost,
  renderMarkdown,
  renderMarkdownStatic,
} from "./compose.ts";

export type TestEnv = {
  env: LuaEnv;
  run(lua: string): Promise<void>;
  space: Space;
  sle: SpaceLuaEnvironment;
  pages: Record<string, string>;
};

const parseOnce = memoizeParseBlock(parseBlock);

const stdLua = (page: string) => pageSpaceLua(`libraries/Library/Std/${page}`);

// Buttons only: the rest of Widgets.md needs a full client.
let buttonBlock: string | undefined;
function widgetsButtonLua(): string {
  buttonBlock ??= [
    ...readFileSync(
      path.resolve("libraries/Library/Std/Widgets/Widgets.md"),
      "utf8",
    ).matchAll(/```space-lua\n([\s\S]*?)```/g),
  ]
    .map((m) => m[1])
    .find((b) => b.includes("function widgets.button"))!;
  return buttonBlock;
}

// Helpers used by the corpus and the matrix; names mirror the investigation pages.
const HELPERS = `
T = {}
T.pages = { {name = "Alpha"}, {name = "Beta/Gamma"} }
T.tasks = { {name = "Write", state = " ", ref = "Alpha@10"}, {name = "Ship", state = "x", ref = "anchorone"} }
T.tags = { {name = "work"} }
T.records = { {name = "a", n = 1}, {name = "b", n = 2} }
function T.btn(label) return widgets.button(label, function() T.clicked = label end) end
function T.md(s) return widget.markdown(s) end
T.mention = template.new[==[**[[\${_.page}@\${_.start}]]**:
\${_.snippet}

]==]
T.docsSection = template.new[==[## [[\${name}]]
\${description}
]==]
`;

export async function buildTestEnv(
  pages: Record<string, string> = {},
): Promise<TestEnv> {
  const env = new LuaEnv(luaBuildStandardEnv());
  env.set("jsonschema", jsToLuaValue({ validateObject: () => null }));
  // markdown.link, which the Std item templates use
  env.set(
    "markdown",
    jsToLuaValue({
      link: (target: unknown, alias?: string) =>
        wikiLink(luaValueToJS(target, LuaStackFrame.lostFrame), alias),
    }),
  );
  const run = async (lua: string) => {
    const block = parseOnce(lua);
    try {
      await evalStatement(
        block,
        env,
        LuaStackFrame.createWithGlobalEnv(env, block.ctx),
      );
    } catch (e: any) {
      throw new Error(String(e?.message ?? e));
    }
  };
  await run(stdLua("APIs/DOM.md"));
  await run(stdLua("APIs/Widget.md"));
  await run(stdLua("APIs/Template.md"));
  await run(stdLua("Infrastructure/Query Templates.md"));
  await run(widgetsButtonLua());
  await run(HELPERS);
  const space = {
    readRef: async (ref: { path: string }) => {
      const name = ref.path.replace(/\.md$/, "");
      if (!(name in pages)) throw new Error(`Not found: ${name}`);
      return { text: pages[name], offset: 0 };
    },
  } as unknown as Space;
  const sle = { env } as unknown as SpaceLuaEnvironment;
  return { env, run, space, sle, pages };
}

export function testHost(
  t: TestEnv,
  overrides: Partial<RenderHost> = {},
): RenderHost {
  return {
    space: t.space,
    sle: t.sle,
    pageScopes: new PageScopes({
      readPageText: async (name) => t.pages[name] ?? null,
      spaceEnv: () => t.env,
    }),
    syntaxExtensions: {},
    allPages: [],
    renderOptions: { shortWikiLinks: true },
    createSandbox: () => {
      const el = document.createElement("div");
      el.className = "sandbox-stub";
      return el;
    },
    viewMarkdown: (view) => viewRowsMarkdown(view, t.env),
    ...overrides,
  };
}

// Unwrap slot wrappers so live output compares with the static snapshot.
export function normalizeLive(node: HTMLElement): string {
  for (const w of Array.from(node.querySelectorAll(".sb-slot"))) {
    w.replaceWith(...Array.from(w.childNodes));
  }
  return node.innerHTML;
}

export async function renderCorpusHtml(
  t: TestEnv,
  markdown: string,
  pageName = "Host",
): Promise<string> {
  const ctx = createRenderContext(testHost(t), {
    hostPage: { name: pageName },
  });
  return renderMarkdownStatic(markdown, ctx);
}

export async function renderCorpusLive(
  t: TestEnv,
  markdown: string,
  pageName = "Host",
): Promise<string> {
  const ctx = createRenderContext(testHost(t), {
    hostPage: { name: pageName },
  });
  return normalizeLive((await renderMarkdown(markdown, ctx)).node);
}
