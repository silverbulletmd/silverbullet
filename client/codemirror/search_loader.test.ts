// @vitest-environment happy-dom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, test } from "vitest";
import { closeSearchPanelLazy, openSearchPanelLazy } from "./search_loader.ts";

describe("search_loader", () => {
  test("lazily opens and closes the CodeMirror search panel", async () => {
    const parent = document.createElement("div");
    document.body.append(parent);
    const view = new EditorView({
      state: EditorState.create({ doc: "alpha beta" }),
      parent,
    });

    try {
      expect(view.dom.querySelector(".cm-panel.cm-search")).toBeNull();
      const opened = await openSearchPanelLazy(view);
      expect(opened).toBe(true);
      expect(view.dom.querySelector(".cm-panel.cm-search")).not.toBeNull();

      const closed = closeSearchPanelLazy(view);
      expect(closed).toBe(true);
      expect(view.dom.querySelector(".cm-panel.cm-search")).toBeNull();
    } finally {
      view.destroy();
      parent.remove();
    }
  });
});
