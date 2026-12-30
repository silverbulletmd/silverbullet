import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { wikiLink } from "./lib/wiki_link.ts";
import { evalStatement } from "./space_lua/compiler/compile.ts";
import { parseBlock } from "./space_lua/parse.ts";
import {
  jsToLuaValue,
  LuaEnv,
  LuaRuntimeError,
  LuaStackFrame,
  luaValueToJS,
} from "./space_lua/runtime.ts";
import { luaBuildStandardEnv } from "./space_lua/stdlib.ts";
import { extractSpaceLuaFromPageText } from "./space_lua_blocks_test_util.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type RelationRecord = {
  page: string;
  to: string;
  kind: string;
  range?: [number, number] | null;
  snippet?: string;
  pageLastModified?: string;
};

function loadSpaceLua(relPath: string): string {
  return extractSpaceLuaFromPageText(
    readFileSync(resolve(REPO_ROOT, relPath), "utf8"),
  );
}

function collectWidgetMarkdown(value: unknown): string {
  if (typeof value === "string") return value;
  const js = luaValueToJS(value, LuaStackFrame.lostFrame);
  if (typeof js === "string") return js;
  if (js && typeof js === "object") {
    const obj = js as { markdown?: unknown; parts?: unknown[] };
    if (Array.isArray(obj.parts)) {
      return obj.parts.map(collectWidgetMarkdown).join("");
    }
    if (typeof obj.markdown === "string") {
      return obj.markdown;
    }
  }
  return "";
}

async function setupLinkedMentionsEnv(relations: RelationRecord[]) {
  const env = new LuaEnv(luaBuildStandardEnv());
  env.set("jsonschema", jsToLuaValue({ validateObject: () => null }));
  env.set("view", jsToLuaValue({ define: () => {} }));
  env.set("editor", jsToLuaValue({ getCurrentPage: () => "Project Alpha" }));
  env.set(
    "markdown",
    jsToLuaValue({
      link: (target: unknown, alias?: string) =>
        wikiLink(luaValueToJS(target, LuaStackFrame.lostFrame), alias),
    }),
  );
  env.set(
    "index",
    jsToLuaValue({
      relations: () => jsToLuaValue(relations),
    }),
  );

  const run = async (lua: string) => {
    const block = parseBlock(lua);
    const frame = LuaStackFrame.createWithGlobalEnv(env, block.ctx);
    try {
      await evalStatement(block, env, frame);
    } catch (e: unknown) {
      if (e instanceof LuaRuntimeError) {
        throw new Error(e.toPrettyString(lua));
      }
      throw e instanceof Error ? new Error(e.message) : new Error(String(e));
    }
    return frame;
  };

  await run(loadSpaceLua("libraries/Library/Std/APIs/Widget.md"));
  await run(loadSpaceLua("libraries/Library/Std/APIs/Template.md"));
  // Override widget.markdownSummary after Widget.md loads widget = widget or {}
  await run(`
    function widget.markdownSummary(text)
      return widget.new {
        markdown = text,
        html = text,
      }
    end
  `);
  await run(loadSpaceLua("libraries/Library/Std/Widgets/Widgets.md"));

  return { env, run };
}

test("linkedMentionsMarkdown and linkedMentions handle range-less relations without @nil", async () => {
  const relations: RelationRecord[] = [
    {
      page: "Notes/Meeting",
      to: "Project Alpha",
      kind: "mention",
      range: [42, 60],
      snippet: "Discussed [[Project Alpha]]",
      pageLastModified: "2026-01-02T00:00:00Z",
    },
    {
      page: "Boards/Architecture.canvas",
      to: "Project Alpha",
      kind: "mention",
      range: null,
      snippet: "Architecture (Group: Core)",
      pageLastModified: "2026-01-01T00:00:00Z",
    },
  ];

  const { env, run } = await setupLinkedMentionsEnv(relations);
  const frame = await run(`
    mdOut = widgets.linkedMentionsMarkdown("Project Alpha")
    widgetOut = widgets.linkedMentions("Project Alpha")
  `);

  const mdOut = luaValueToJS(env.get("mdOut"), frame) as string;
  expect(mdOut).toContain("[[Notes/Meeting@42]]");
  expect(mdOut).toContain("[[Boards/Architecture.canvas]]");
  expect(mdOut).not.toContain("@nil");

  const widgetMd = collectWidgetMarkdown(env.get("widgetOut"));
  expect(widgetMd).toContain("[[Notes/Meeting@42|Meeting]]");
  expect(widgetMd).toContain(
    "[[Boards/Architecture.canvas|Architecture.canvas]]",
  );
  expect(widgetMd).not.toContain("@nil");
});

test("range-less relations sort as range 0 when pageLastModified matches", async () => {
  const relations: RelationRecord[] = [
    {
      page: "Notes/Meeting",
      to: "Project Alpha",
      kind: "mention",
      range: [42, 60],
      snippet: "Discussed [[Project Alpha]]",
      pageLastModified: "2026-01-02T00:00:00Z",
    },
    {
      page: "Boards/Architecture.canvas",
      to: "Project Alpha",
      kind: "mention",
      range: null,
      snippet: "Architecture (Group: Core)",
      pageLastModified: "2026-01-02T00:00:00Z",
    },
  ];

  const { env, run } = await setupLinkedMentionsEnv(relations);
  const frame = await run(`
    mdOut = widgets.linkedMentionsMarkdown("Project Alpha")
  `);

  const mdOut = luaValueToJS(env.get("mdOut"), frame) as string;
  const canvasIdx = mdOut.indexOf("[[Boards/Architecture.canvas]]");
  const meetingIdx = mdOut.indexOf("[[Notes/Meeting@42]]");
  expect(canvasIdx).toBeGreaterThanOrEqual(0);
  expect(meetingIdx).toBeGreaterThan(canvasIdx);
});
