// @vitest-environment happy-dom
import { markdown } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { EditorState, type Range, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { EventInterest } from "../../event_interest.ts";
import { EventHook } from "../../plugos/hooks/event.ts";
import { WidgetCache } from "../../widget_cache.ts";

// Results render to a span carrying the height the "layout" gives it
vi.mock("../../markdown_renderer/compose.ts", () => ({
  createRenderContext: () => ({}),
  disposeRendered: () => {},
  renderValue: async (value: { markdown: string }) => {
    const node = document.createElement("span");
    node.dataset.h = value.markdown;
    return {
      kind: "markdown",
      node,
      block: false,
      copyMarkdown: "",
      bakeable: true,
      copyable: true,
      interactive: false,
      empty: false,
      chrome: {},
      fromWidget: true,
    };
  },
}));
vi.mock("../../markdown_renderer/compose_client.ts", () => ({
  liveContextForClient: () => ({ host: {}, hostPage: { name: "P" } }),
}));

// A page slot shows one view, named for its height, that settles a little
// later ("slow" never does)
let slotViews: string[] = [];
const unmountPageSlot = vi.fn();
const renderPageSlot = vi.fn();
vi.mock("../../navigator/page_slots.ts", () => ({
  pageSlotViews: async () => slotViews.map((name) => ({ name })),
}));
vi.mock("../../navigator/ui/components/page_widget.tsx", () => ({
  renderPageSlot: (
    div: HTMLElement,
    views: { name: string }[],
    _slot: string,
    _client: unknown,
    onAllSettled: () => void,
  ) => {
    renderPageSlot(div);
    for (const { name } of views) {
      const el = document.createElement("div");
      el.dataset.h = name;
      div.append(el);
    }
    if (!views.some(({ name }) => name === "slow")) {
      setTimeout(onAllSettled, 10);
    }
  },
  unmountPageSlot: (div: HTMLElement) => {
    unmountPageSlot(div);
    div.replaceChildren();
  },
}));

const { LuaWidget } = await import("./lua_widget.ts");
const { NavPageSlotWidget, discardParkedSlot } = await import(
  "./top_bottom_panels.ts"
);
const { settleWidgetHeights } = await import("./height_probe.ts");

const WIDTH = 600;
// Where each measured element sat when it was measured
let measuredIn: Map<string, string>;

beforeEach(() => {
  measuredIn = new Map();
  // happy-dom does no layout: an element has its result's height only while
  // it is in the editor's DOM, as it would be laid out
  for (const prop of ["offsetHeight", "clientHeight"]) {
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true,
      get(this: HTMLElement) {
        const h = this.querySelector<HTMLElement>("[data-h]")?.dataset.h;
        if (!h || !this.closest(".cm-scroller")) return 0;
        measuredIn.set(h, this.closest(".cm-line")?.outerHTML ?? "");
        return Number(h);
      },
    });
  }
  slotViews = [];
  discardParkedSlot();
  unmountPageSlot.mockClear();
  renderPageSlot.mockClear();
});

afterEach(() => {
  delete (HTMLElement.prototype as any).offsetHeight;
  delete (HTMLElement.prototype as any).clientHeight;
});

function setup(width = WIDTH) {
  const interest = new EventInterest(new EventHook());
  const widgetCache = new WidgetCache({ set: async () => {} } as any, interest);
  widgetCache.setWidth(WIDTH);
  const scroller = document.createElement("div");
  scroller.className = "cm-scroller";
  const content = document.createElement("div");
  content.className = "cm-content";
  Object.defineProperty(content, "clientWidth", { value: width });
  scroller.append(content);
  document.body.append(scroller);
  const editorView = {
    hasFocus: false,
    contentDOM: content,
    scrollDOM: scroller,
    focus: vi.fn(),
    // What loadPage shows
    state: EditorState.create(),
    dispatch: vi.fn(),
    composing: false,
  };
  const client = {
    widgetCache,
    editorView,
    eventInterest: interest,
    currentName: () => "P",
  } as any;
  return { client, widgetCache, editorView };
}

/**
 * A markdown page whose paragraphs each get a `${…}` widget showing
 * `heights(text)` (or never, for "slow"), and whose lines starting with "#"
 * get a heading line decoration, as the editor's own builders work.
 */
function pageState(client: any, doc: string): EditorState {
  const build = (state: EditorState): DecorationSet => {
    const decos: Range<Decoration>[] = [];
    syntaxTree(state).iterate({
      enter: (node) => {
        const text = state.sliceDoc(node.from, node.to);
        if (node.name === "ATXHeading1") {
          decos.push(
            Decoration.line({
              class: "sb-line-h1",
              attributes: { style: "--indent: 2px" },
            }).range(node.from),
          );
        }
        if (node.name !== "Paragraph" && node.name !== "ATXHeading1") return;
        const height = text.replace(/\D/g, "");
        decos.push(
          Decoration.widget({
            side: 1,
            widget: new LuaWidget({
              client,
              cacheKey: `w:${height}`,
              expressionText: text,
              callback: () =>
                text.includes("slow")
                  ? new Promise(() => {})
                  : Promise.resolve({ _isWidget: true, markdown: height }),
              host: { kind: "directive", wrappers: [] },
            }),
          }).range(node.to),
        );
      },
    });
    return Decoration.set(decos, true);
  };
  const field = StateField.define<DecorationSet>({
    create: build,
    update: (_value, tr) => build(tr.state),
    provide: (f) => EditorView.decorations.from(f),
  });
  return EditorState.create({ doc, extensions: [markdown(), field] });
}

test("measures every widget on the page, past what a new state has parsed", async () => {
  const { client, widgetCache } = setup();
  const paragraphs = Array.from(
    { length: 400 },
    (_, i) => `Paragraph number ${i + 1}, long enough to fill the page.`,
  );
  const state = await settleWidgetHeights(
    client,
    pageState(client, paragraphs.join("\n\n")),
  );
  // A new state parses its first few thousand characters only
  expect(state.doc.length).toBeGreaterThan(20_000);
  expect(widgetCache.getCachedWidgetHeight("w:1")).toBe(1);
  expect(widgetCache.getCachedWidgetHeight("w:400")).toBe(400);
});

test("measures an inline widget inside its line, with the line's decorations", async () => {
  const { client, widgetCache } = setup();
  await settleWidgetHeights(
    client,
    pageState(client, "# Heading 42\n\nText 7"),
  );
  expect(widgetCache.getCachedWidgetMeta("w:42")).toEqual({
    height: 42,
    block: false,
  });
  expect(measuredIn.get("42")).toMatch(
    /^<div class="cm-line sb-line-h1" style="--indent: 2px">/,
  );
  expect(measuredIn.get("7")).toMatch(/^<div class="cm-line">/);
  // The probe is gone again
  expect(client.editorView.scrollDOM.children).toHaveLength(1);
});

test("leaves results that miss the budget, and heights already known, alone", async () => {
  const { client, widgetCache } = setup();
  widgetCache.setCachedWidgetMeta("w:5", { height: 99, block: false });
  const started = Date.now();
  await settleWidgetHeights(
    client,
    pageState(client, "Text 5\n\nslow 6\n\nText 7"),
    50,
  );
  expect(Date.now() - started).toBeLessThan(1000);
  expect(widgetCache.getCachedWidgetHeight("w:5")).toBe(99);
  expect(widgetCache.getCachedWidgetHeight("w:6")).toBe(-1);
  expect(widgetCache.getCachedWidgetHeight("w:7")).toBe(7);
});

test("keeps the editor locked until the last overlapping load is done", async () => {
  const { client, editorView } = setup();
  editorView.hasFocus = true;
  const first = settleWidgetHeights(client, pageState(client, "slow 1"), 50);
  const second = settleWidgetHeights(client, pageState(client, "slow 2"), 150);
  expect(editorView.contentDOM.inert).toBe(true);
  await first;
  expect(editorView.contentDOM.inert).toBe(true);
  expect(editorView.focus).not.toHaveBeenCalled();
  await second;
  expect(editorView.contentDOM.inert).toBe(false);
  expect(editorView.focus).toHaveBeenCalledOnce();
});

test("doesn't measure in a hidden editor", async () => {
  const { client, widgetCache } = setup(0);
  await settleWidgetHeights(client, pageState(client, "Text 3"));
  expect(widgetCache.getCachedWidgetHeight("w:3")).toBe(-1);
});

/** A page with only a bottom page slot, as the editor decorates one. */
function slotState(client: any): EditorState {
  const slot = Decoration.widget({
    widget: new NavPageSlotWidget(
      client,
      "page-bottom",
      "pageslot:bottom:P.md",
      true,
    ),
    side: 2,
    block: true,
  });
  return EditorState.create({
    doc: "Text",
    extensions: [EditorView.decorations.of(Decoration.set([slot.range(4)]))],
  });
}

test("shows the page without waiting for the bottom slot, then measures it", async () => {
  const { client, widgetCache, editorView } = setup();
  slotViews = ["120"];
  const state = await settleWidgetHeights(client, slotState(client));
  expect(widgetCache.getCachedWidgetHeight("pageslot:bottom:P.md")).toBe(-1);
  // loadPage shows it
  editorView.state = state;
  await vi.waitFor(() =>
    expect(widgetCache.getCachedWidgetMeta("pageslot:bottom:P.md")).toEqual({
      height: 120,
      block: true,
    }),
  );
  // So CodeMirror reads the new height
  expect(editorView.dispatch).toHaveBeenCalledOnce();
  expect(editorView.scrollDOM.children).toHaveLength(1);
  // Kept mounted for the editor to adopt
  expect(unmountPageSlot).not.toHaveBeenCalled();
});

test("the editor adopts the measured slot instead of rendering it again", async () => {
  const { client, editorView } = setup();
  slotViews = ["120"];
  editorView.state = await settleWidgetHeights(client, slotState(client));
  await vi.waitFor(() => expect(editorView.dispatch).toHaveBeenCalled());
  const drawn = new NavPageSlotWidget(
    client,
    "page-bottom",
    "pageslot:bottom:P.md",
    true,
  ).toDOM();
  expect(drawn.querySelector("[data-h]")?.getAttribute("data-h")).toBe("120");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(renderPageSlot).toHaveBeenCalledOnce();
  expect(unmountPageSlot).not.toHaveBeenCalled();
});

test("the next page unmounts a measured slot that was never drawn", async () => {
  const { client, editorView } = setup();
  slotViews = ["120"];
  editorView.state = await settleWidgetHeights(client, slotState(client));
  await vi.waitFor(() => expect(editorView.dispatch).toHaveBeenCalled());
  await settleWidgetHeights(client, EditorState.create({ doc: "Other" }));
  expect(unmountPageSlot).toHaveBeenCalledOnce();
});

test("leaves a drawn bottom slot to measure itself", async () => {
  const { client, widgetCache, editorView } = setup();
  slotViews = ["120"];
  const drawn = document.createElement("div");
  drawn.className = "sb-page-slot sb-page-slot-page-bottom";
  editorView.contentDOM.append(drawn);
  editorView.state = await settleWidgetHeights(client, slotState(client));
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(widgetCache.getCachedWidgetHeight("pageslot:bottom:P.md")).toBe(-1);
  expect(unmountPageSlot).not.toHaveBeenCalled();
});
