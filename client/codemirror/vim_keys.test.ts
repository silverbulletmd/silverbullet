// @vitest-environment happy-dom
import { EditorState } from "@codemirror/state";
import { drawSelection, EditorView } from "@codemirror/view";
import { getCM, Vim, vim } from "@replit/codemirror-vim";
import { afterEach, describe, expect, test } from "vitest";
import { createRegularKeyBindings } from "./editor_state.ts";

const client = {
  ui: { viewState: { uiOptions: { vimMode: true } } },
  config: { get: (_key: string, defaultValue: unknown) => defaultValue },
} as any;

const doc = "abcdef\nabcdef";

let view: EditorView;

function createView() {
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      selection: { anchor: 3 },
      extensions: [
        vim(),
        EditorState.allowMultipleSelections.of(true),
        drawSelection(),
        createRegularKeyBindings(client, { kind: "page" } as any),
      ],
    }),
  });
}

function enterBlockInsert() {
  const cm = getCM(view)!;
  for (const key of ["<C-v>", "j", "I"]) {
    Vim.multiSelectHandleKey(cm as any, key, "user");
  }
}

function press(key: "Backspace" | "Delete") {
  view.contentDOM.dispatchEvent(
    new KeyboardEvent("keydown", {
      key,
      code: key,
      keyCode: key === "Backspace" ? 8 : 46,
      bubbles: true,
      cancelable: true,
    }),
  );
}

function cursors() {
  return view.state.selection.ranges.map((range) => range.head);
}

describe("Backspace and Delete in Vim mode", () => {
  afterEach(() => {
    view.destroy();
  });

  test("Backspace deletes backward at every cursor in insert mode", () => {
    createView();
    enterBlockInsert();
    expect(cursors()).toEqual([3, 10]);

    press("Backspace");

    expect(view.state.doc.toString()).toBe("abdef\nabdef");
    expect(cursors()).toEqual([2, 8]);
  });

  test("Delete deletes forward at every cursor in insert mode", () => {
    createView();
    enterBlockInsert();

    press("Delete");

    expect(view.state.doc.toString()).toBe("abcef\nabcef");
    expect(cursors()).toEqual([3, 9]);
  });

  test("Backspace only moves the cursor in normal mode", () => {
    createView();

    press("Backspace");

    expect(view.state.doc.toString()).toBe(doc);
    expect(cursors()).toEqual([2]);
  });
});
