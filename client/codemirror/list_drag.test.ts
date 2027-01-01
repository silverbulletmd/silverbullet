// @vitest-environment happy-dom

import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, test, vi } from "vitest";
import { buildExtendedMarkdownLanguage } from "../markdown_parser/parser.ts";
import {
  dropGapForY,
  lineContentPos,
  listDragTargetAt,
  listDragTargetOnLine,
  reorderListItem,
  startListDrag,
} from "./list_drag.ts";

afterEach(() => {
  document.body.innerHTML = "";
});

const stateOf = (doc: string, cursor?: number) =>
  EditorState.create({
    doc,
    selection: cursor === undefined ? undefined : { anchor: cursor },
    extensions: [buildExtendedMarkdownLanguage()],
  });

describe("list drag helpers", () => {
  test("resolves line content and list targets from lines", () => {
    expect(lineContentPos(10, "- one")).toBe(10);
    expect(lineContentPos(10, "  - child")).toBe(12);
    expect(lineContentPos(10, "> 9. item 9")).toBe(12);
    expect(lineContentPos(10, ">    - child of 9")).toBe(15);
    expect(lineContentPos(10, "> >   - nested")).toBe(16);
    expect(lineContentPos(10, "   ")).toBeUndefined();

    const doc = "- one\n- two\n  continuation\n\nplain\n";
    const state = stateOf(doc);
    expect(listDragTargetOnLine(state, 1)).toMatchObject({
      itemPos: 0,
      target: { index: 0 },
    });
    expect(listDragTargetOnLine(state, 2)?.target.index).toBe(1);
    expect(listDragTargetOnLine(state, 3)?.target.index).toBe(1);
    expect(listDragTargetOnLine(state, 4)).toBeNull();
    expect(listDragTargetOnLine(state, 99)).toBeNull();

    const taskDoc =
      "# Tasks\n\n- [ ] one\n- [ ] two\n  - [ ] child\n- [x] three\n";
    const task = listDragTargetAt(stateOf(taskDoc), taskDoc.indexOf("two") + 1);
    expect(task?.index).toBe(1);
    expect(task?.siblings.map((s) => s.firstLine)).toEqual([3, 4, 6]);
    expect(task?.item.lastLine).toBe(5);

    const quote = "> 1. one\n> 2. two\n";
    expect(listDragTargetOnLine(stateOf(quote), 2)?.target.index).toBe(1);
    const nested = "- parent\n  - child\n";
    expect(
      listDragTargetAt(stateOf(nested), nested.indexOf("child"))?.index,
    ).toBe(0);
  });

  test("chooses nearest gap and rejects positions outside the list", () => {
    const blocks = [
      { top: 100, bottom: 120 },
      { top: 120, bottom: 140 },
      { top: 140, bottom: 160 },
    ];
    expect(
      [95, 125, 145, 155, 80, 180].map((y) => dropGapForY(y, blocks, 10)),
    ).toEqual([0, 1, 2, 3, undefined, undefined]);
  });

  test("builds a reorder transaction and ignores no-ops/read-only", () => {
    const doc = "- [ ] one\n- [ ] two\n";
    const state = stateOf(doc, doc.indexOf("one"));
    const spec = reorderListItem(state, 0, 2);
    const next = spec ? state.update(spec).state : state;
    expect(next.doc.toString()).toBe("- [ ] two\n- [ ] one\n");
    expect(next.selection.main.head).toBe(next.doc.toString().indexOf("one"));
    expect(reorderListItem(state, 0, 0)).toBeUndefined();

    const readOnly = EditorState.create({
      doc,
      extensions: [
        EditorState.readOnly.of(true),
        buildExtendedMarkdownLanguage(),
      ],
    });
    expect(reorderListItem(readOnly, 0, 2)).toBeUndefined();
  });
});

describe("list drag lifecycle", () => {
  const rect = (
    left: number,
    top: number,
    width: number,
    height: number,
  ): DOMRect =>
    ({
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
      x: left,
      y: top,
      toJSON() {},
    }) as DOMRect;

  function dragView(doc: string, cursor = 0, readOnly = false) {
    const scroller = document.createElement("div");
    const content = document.createElement("div");
    scroller.appendChild(content);
    document.body.appendChild(scroller);
    scroller.getBoundingClientRect = () => rect(10, 50, 400, 300);
    content.getBoundingClientRect = () => rect(30, 50, 360, 300);
    const view = {
      state: EditorState.create({
        doc,
        selection: { anchor: cursor },
        extensions: [
          buildExtendedMarkdownLanguage(),
          ...(readOnly ? [EditorState.readOnly.of(true)] : []),
        ],
      }),
      scrollDOM: scroller,
      contentDOM: content,
      documentTop: 50,
      defaultLineHeight: 20,
      lineBlockAt(pos: number) {
        const line = view.state.doc.lineAt(pos).number;
        return { top: (line - 1) * 20, bottom: line * 20 };
      },
      posAtDOM(el: Element) {
        return Number((el as HTMLElement).dataset.from);
      },
      dispatch(spec: TransactionSpec) {
        view.state = view.state.update(spec).state;
      },
    };
    for (let n = 1; n <= view.state.doc.lines; n++) {
      const el = document.createElement("div");
      el.className = "cm-line";
      el.dataset.from = String(view.state.doc.line(n).from);
      content.appendChild(el);
    }
    return { view: view as unknown as EditorView, scroller };
  }

  const pointer = (
    type: string,
    clientX: number,
    clientY: number,
    init: PointerEventInit = {},
  ) =>
    new PointerEvent(type, {
      bubbles: true,
      pointerType: "mouse",
      button: 0,
      clientX,
      clientY,
      ...init,
    });

  const start = (view: EditorView, event: PointerEvent, onStart = vi.fn()) => {
    const onEnd = vi.fn();
    startListDrag({
      view,
      target: listDragTargetAt(view.state, 0)!,
      itemPos: 0,
      event,
      onStart,
      onEnd,
    });
    return { onStart, onEnd };
  };

  test("dims rows, shows the drop gap, and reorders in one transaction", () => {
    const doc = "- one\n- two\n- three\n";
    const { view, scroller } = dragView(doc, doc.indexOf("one") + 1);
    const { onStart, onEnd } = start(view, pointer("pointerdown", 0, 60));
    document.dispatchEvent(pointer("pointermove", 0, 62));
    expect(onStart).not.toHaveBeenCalled();
    expect(scroller.querySelector(".sb-list-drop-line")).toBeNull();
    document.dispatchEvent(pointer("pointermove", 0, 105));
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(scroller.querySelectorAll(".cm-line.sb-list-dragging")).toHaveLength(
      1,
    );
    expect(
      scroller.querySelector<HTMLElement>(".sb-list-drop-line")!.hidden,
    ).toBe(false);
    document.dispatchEvent(pointer("pointerup", 0, 105));
    expect(onEnd).toHaveBeenCalledWith(true);
    expect(view.state.doc.toString()).toBe("- two\n- three\n- one\n");
    expect(view.state.selection.main.head).toBe(
      view.state.doc.toString().indexOf("one") + 1,
    );
    expect(scroller.querySelector(".sb-list-drop-line")).toBeNull();
    expect(scroller.querySelector(".sb-list-dragging")).toBeNull();
  });

  test("below-threshold release and current-gap drop are no-ops", () => {
    const doc = "- one\n- two\n- three\n";
    const below = dragView(doc);
    const belowDrag = start(below.view, pointer("pointerdown", 0, 60));
    document.dispatchEvent(pointer("pointermove", 0, 63));
    document.dispatchEvent(pointer("pointerup", 0, 63));
    expect(belowDrag.onStart).not.toHaveBeenCalled();
    expect(belowDrag.onEnd).toHaveBeenCalledWith(false);
    expect(below.view.state.doc.toString()).toBe(doc);

    const same = dragView(doc);
    const sameDrag = start(same.view, pointer("pointerdown", 0, 60));
    document.dispatchEvent(pointer("pointermove", 0, 70));
    expect(
      same.scroller.querySelector<HTMLElement>(".sb-list-drop-line")!.hidden,
    ).toBe(true);
    document.dispatchEvent(pointer("pointerup", 0, 70));
    expect(sameDrag.onEnd).toHaveBeenCalledWith(true);
    expect(same.view.state.doc.toString()).toBe(doc);
  });

  test("Escape and invalid drops cancel without dispatching", () => {
    const doc = "- one\n- two\n- three\n";
    const { view, scroller } = dragView(doc);
    const { onEnd } = start(view, pointer("pointerdown", 0, 60));
    document.dispatchEvent(pointer("pointermove", 0, 105));
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(onEnd).toHaveBeenCalledWith(true);
    expect(view.state.doc.toString()).toBe(doc);
    expect(scroller.querySelector(".sb-list-drop-line")).toBeNull();
    expect(scroller.querySelector(".sb-list-dragging")).toBeNull();

    const outside = dragView(doc);
    const outsideDrag = start(outside.view, pointer("pointerdown", 0, 60));
    document.dispatchEvent(pointer("pointermove", 0, 200));
    document.dispatchEvent(pointer("pointerup", 0, 200));
    expect(outsideDrag.onEnd).toHaveBeenCalledWith(true);
    expect(outside.view.state.doc.toString()).toBe(doc);
    expect(outside.scroller.querySelector(".sb-list-drop-line")).toBeNull();
  });

  test("read-only views, multi-line items, and blocks are handled correctly", () => {
    const doc = "- one\n- two\n";
    const readOnly = dragView(doc, 0, true);
    const ro = start(readOnly.view, pointer("pointerdown", 0, 60));
    document.dispatchEvent(pointer("pointermove", 0, 105));
    document.dispatchEvent(pointer("pointerup", 0, 105));
    expect(ro.onStart).not.toHaveBeenCalled();
    expect(ro.onEnd).toHaveBeenCalledWith(false);

    const multi = "- first\n  continuation\n- second\n";
    const pos = multi.indexOf("continuation");
    const { view } = dragView(multi, pos);
    const onEnd = vi.fn();
    startListDrag({
      view,
      target: listDragTargetAt(view.state, pos)!,
      itemPos: pos,
      event: pointer("pointerdown", 0, 60),
      onStart: vi.fn(),
      onEnd,
    });
    document.dispatchEvent(pointer("pointermove", 0, 105));
    document.dispatchEvent(pointer("pointerup", 0, 105));
    expect(onEnd).toHaveBeenCalledWith(true);
    expect(view.state.doc.toString()).toBe(
      "- second\n- first\n  continuation\n",
    );
    expect(view.state.selection.main.head).toBe(
      view.state.doc.toString().indexOf("continuation"),
    );
  });

  test("touch drag uses the 8px threshold, tracks one pointer, and ignores concurrent starts", () => {
    const doc = "- one\n- two\n- three\n";
    const { view, scroller } = dragView(doc);
    const first = start(
      view,
      pointer("pointerdown", 0, 60, { pointerType: "touch", pointerId: 11 }),
    );
    document.dispatchEvent(
      pointer("pointermove", 0, 67, { pointerType: "touch", pointerId: 11 }),
    );
    expect(first.onStart).not.toHaveBeenCalled();

    const second = start(
      view,
      pointer("pointerdown", 0, 60, { pointerType: "touch", pointerId: 12 }),
    );
    document.dispatchEvent(
      pointer("pointermove", 0, 105, { pointerType: "touch", pointerId: 12 }),
    );
    expect(second.onStart).not.toHaveBeenCalled();
    expect(second.onEnd).not.toHaveBeenCalled();

    document.dispatchEvent(
      pointer("pointermove", 0, 69, { pointerType: "touch", pointerId: 11 }),
    );
    expect(first.onStart).toHaveBeenCalledTimes(1);
    document.dispatchEvent(
      pointer("pointermove", 0, 105, { pointerType: "touch", pointerId: 11 }),
    );
    expect(scroller.querySelectorAll(".sb-list-drop-line")).toHaveLength(1);
    document.dispatchEvent(
      pointer("pointerup", 0, 105, { pointerType: "touch", pointerId: 11 }),
    );
    expect(first.onEnd).toHaveBeenCalledTimes(1);
    expect(first.onEnd).toHaveBeenCalledWith(true);
    expect(view.state.doc.toString()).toBe("- two\n- three\n- one\n");
  });

  test("touch release below threshold and pointercancel leave the document untouched", () => {
    const doc = "- one\n- two\n";
    const below = dragView(doc);
    const belowDrag = start(
      below.view,
      pointer("pointerdown", 0, 60, { pointerType: "touch", pointerId: 4 }),
    );
    document.dispatchEvent(
      pointer("pointermove", 0, 67, { pointerType: "touch", pointerId: 4 }),
    );
    document.dispatchEvent(
      pointer("pointerup", 0, 67, { pointerType: "touch", pointerId: 4 }),
    );
    expect(belowDrag.onStart).not.toHaveBeenCalled();
    expect(belowDrag.onEnd).toHaveBeenCalledWith(false);
    expect(below.view.state.doc.toString()).toBe(doc);

    const cancel = dragView(doc);
    const cancelDrag = start(
      cancel.view,
      pointer("pointerdown", 0, 60, { pointerType: "touch", pointerId: 3 }),
    );
    document.dispatchEvent(
      pointer("pointermove", 0, 105, { pointerType: "touch", pointerId: 3 }),
    );
    document.dispatchEvent(
      pointer("pointercancel", 0, 105, { pointerType: "touch", pointerId: 3 }),
    );
    expect(cancelDrag.onEnd).toHaveBeenCalledWith(true);
    expect(cancel.view.state.doc.toString()).toBe(doc);
    expect(cancel.scroller.querySelector(".sb-list-drop-line")).toBeNull();
    expect(cancel.scroller.querySelector(".sb-list-dragging")).toBeNull();
  });
});
