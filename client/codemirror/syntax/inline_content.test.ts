// @vitest-environment happy-dom

import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState, StateEffect } from "@codemirror/state";
import { BasenameIndex } from "@silverbulletmd/silverbullet/lib/resolve_path";
import { expect, test, vi } from "vitest";
import { buildExtendedMarkdownLanguage } from "../../markdown_parser/parser.ts";
import { inlineContentPlugin } from "./inline_content.ts";

// Stand-in that records the options each transclusion widget is built with
vi.mock("../widgets/lua_widget.ts", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../widgets/lua_widget.ts")>();
  const { WidgetType } = await import("@codemirror/view");
  class LuaWidget extends WidgetType {
    constructor(readonly opts: { cacheKey: string; openRef: unknown }) {
      super();
    }
    toDOM() {
      return document.createElement("div");
    }
  }
  return { ...real, LuaWidget };
});

function widgetKeys(files: BasenameIndex): string[] {
  const client = {
    currentPath: () => "b/hello.md",
    currentPageMeta: () => undefined,
    pageListSource: "index",
    systemReady: true,
    clientSystem: { allKnownFiles: files, scriptsLoaded: true },
    ui: { viewState: { uiOptions: { markdownSyntaxRendering: false } } },
  };
  const field = inlineContentPlugin(client as any);
  const base = EditorState.create({
    doc: "Intro\n\n![[hello.png]]\n",
    selection: { anchor: 0 },
    extensions: [buildExtendedMarkdownLanguage()],
  });
  // The initial parse has a time budget; finish it so a busy test run can't
  // hand the plugin a partial tree
  ensureSyntaxTree(base, base.doc.length, 5000);
  const state = base.update({
    effects: StateEffect.appendConfig.of(field),
  }).state;
  const keys: string[] = [];
  state.field(field).between(0, state.doc.length, (_from, _to, deco) => {
    const widget = deco.spec.widget;
    if (widget?.opts?.cacheKey) keys.push(widget.opts.cacheKey);
  });
  return keys;
}

test("a relative image transclusion re-renders once the file list resolves it", () => {
  // Cold load: the page renders before the file list has arrived
  const before = widgetKeys(new BasenameIndex());

  const files = new BasenameIndex();
  files.add("b/hello.md");
  files.add("b/hello.png");
  const after = widgetKeys(files);

  expect(before).toHaveLength(1);
  expect(after).toHaveLength(1);
  // Same key would make CodeMirror keep the widget that points at /hello.png
  expect(after[0]).not.toBe(before[0]);
  expect(after[0]).toContain("b/hello.png");
});
