// @vitest-environment happy-dom

import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, test, vi } from "vitest";
import { buildExtendedMarkdownLanguage } from "../markdown_parser/parser.ts";
import { lineHandlePlugin } from "./line_handle.ts";

const { openPopupMenu } = vi.hoisted(() => ({ openPopupMenu: vi.fn() }));

vi.mock("../components/popup_menu.ts", () => ({
  openPopupMenu,
}));

vi.mock("./line_geometry.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./line_geometry.ts")>();
  return {
    ...actual,
    handlePlacement: () => ({ left: 10, top: 20, height: 20 }),
    cardPlacement: () => ({ left: 10, top: 20, height: 20 }),
    lineElement: () => document.createElement("div"),
    lineIsReplaced: () => false,
  };
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

let views: EditorView[] = [];
afterEach(() => {
  for (const view of views) view.destroy();
  views = [];
  document.body.innerHTML = "";
  openPopupMenu.mockReset();
});

function makeClient(
  options: {
    isMobile?: boolean;
    readOnlyMode?: boolean;
    lineHandle?: boolean;
    markupBar?: boolean;
  } = {},
) {
  const values: Record<string, unknown> = {
    "markupBar.lineHandle": options.lineHandle ?? true,
  };
  return {
    config: {
      get: (path: string | string[], fallback: unknown) =>
        values[[path].flat().join(".")] ?? fallback,
    },
    isReadOnlyMode: () => options.readOnlyMode ?? false,
    ui: {
      viewState: {
        isMobile: options.isMobile ?? true,
        uiOptions: { markupBar: options.markupBar ?? true },
      },
    },
  } as never;
}

function makeView(
  doc: string,
  cursor: number,
  options: {
    client?: ReturnType<typeof makeClient>;
    readOnly?: boolean;
  } = {},
) {
  const editable = new Compartment();
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      selection: { anchor: cursor },
      extensions: [
        buildExtendedMarkdownLanguage(),
        EditorState.readOnly.of(options.readOnly ?? false),
        editable.of(EditorView.editable.of(true)),
        lineHandlePlugin(options.client ?? makeClient()),
      ],
    }),
  });
  views.push(view);
  return {
    view,
    editable,
    handle: view.dom.querySelector<HTMLElement>(".sb-line-handle")!,
  };
}

describe("touch line handle", () => {
  test("shows a drag-only grip on the active list line and hides it off lists or in browse mode", async () => {
    const doc = "- one\n  continuation\n\nplain\n";
    const { view, editable, handle } = makeView(
      doc,
      doc.indexOf("continuation"),
    );
    await settle();
    expect(handle.hidden).toBe(false);
    expect(handle.classList.contains("sb-line-handle-shown")).toBe(true);
    expect(handle.title).toBe("Drag to reorder");
    expect(handle.getAttribute("aria-label")).toBe("Drag to reorder");
    expect(handle.hasAttribute("aria-haspopup")).toBe(false);
    expect(handle.tabIndex).toBe(-1);

    view.dispatch({ selection: { anchor: doc.indexOf("plain") } });
    await settle();
    expect(handle.classList.contains("sb-line-handle-shown")).toBe(false);
    expect(handle.hidden).toBe(true);

    view.dispatch({ selection: { anchor: doc.indexOf("one") } });
    await settle();
    expect(handle.classList.contains("sb-line-handle-shown")).toBe(true);

    view.dispatch({
      effects: editable.reconfigure(EditorView.editable.of(false)),
    });
    await settle();
    expect(handle.classList.contains("sb-line-handle-shown")).toBe(false);
    expect(handle.hidden).toBe(true);
  });

  test("shows the touch grip for a list item inside a blockquote", async () => {
    const doc = "> 1. one\n> 2. two\n";
    const { handle } = makeView(doc, doc.indexOf("two"));
    await settle();
    expect(handle.classList.contains("sb-line-handle-shown")).toBe(true);
  });

  test("does not open the line menu when a touch grips and taps the handle", async () => {
    const doc = "- one\n- two\n";
    const { handle } = makeView(doc, doc.indexOf("one"));
    await settle();
    expect(handle.classList.contains("sb-line-handle-shown")).toBe(true);

    const pointer = (type: string) =>
      new PointerEvent(type, {
        bubbles: true,
        pointerType: "touch",
        pointerId: 5,
        button: 0,
        clientX: 0,
        clientY: 0,
      });
    handle.dispatchEvent(pointer("pointerdown"));
    handle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(openPopupMenu).not.toHaveBeenCalled();
  });

  test("stays hidden in read-only and disabled-handle views", async () => {
    const doc = "- one\n";
    const readOnly = makeView(doc, 0, { readOnly: true });
    await settle();
    expect(readOnly.handle.hidden).toBe(true);

    const disabled = makeView(doc, 0, {
      client: makeClient({ lineHandle: false }),
    });
    await settle();
    expect(disabled.handle.hidden).toBe(true);

    const readOnlyMode = makeView(doc, 0, {
      client: makeClient({ readOnlyMode: true }),
    });
    await settle();
    expect(readOnlyMode.handle.hidden).toBe(true);
  });

  test("does not show the touch grip on desktop without hovering", async () => {
    const doc = "- one\n- two\n";
    const { handle } = makeView(doc, doc.indexOf("one"), {
      client: makeClient({ isMobile: false }),
    });
    await settle();
    expect(handle.hidden).toBe(true);
    expect(handle.classList.contains("sb-line-handle-shown")).toBe(false);
  });
});
