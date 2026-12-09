import { ensureSyntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Client } from "../../client.ts";
import {
  createRenderContext,
  disposeRendered,
  type RenderContext,
} from "../../markdown_renderer/compose.ts";
import { liveContextForClient } from "../../markdown_renderer/compose_client.ts";
import { LuaWidget } from "./lua_widget.ts";
import { beforeDeadline } from "./render_settle.ts";
import { NavPageSlotWidget } from "./top_bottom_panels.ts";

/** How long opening a page may wait for its widgets' results. */
export const SETTLE_BUDGET_MS = 400;
// Of that, how long it may spend parsing the page
const PARSE_BUDGET_MS = 100;

// Loads waiting at once: a later navigation can start while one waits, and
// the editor stays locked until the last of them is done
let locks = 0;
// Whether the editor had focus when the first of them locked it
let refocus = false;

type FoundWidget = { widget: LuaWidget; pos: number; block: boolean };

type LineDeco = { classes: string[]; attributes: Record<string, string> };

/**
 * Readies a new page's `state` for showing: parses it through, so every widget
 * on it exists, waits (up to `budgetMs`) for the results those widgets started
 * computing when they were created, then measures every widget without a
 * cached height for this width off-screen, and the page's top and bottom slots
 * (Linked Mentions and other page-docked views) with them. CodeMirror reads `estimatedHeight`
 * when it builds its height map on setState and not again for content out of
 * view, so a height known only after setState still makes the scrollbar jump
 * once the widget is scrolled to. Returns the state to show.
 *
 * The page shown meanwhile can't be edited: the new page is already current,
 * so a change to the old text would save under the new name.
 */
export async function settleWidgetHeights(
  client: Client,
  initial: EditorState,
  budgetMs = SETTLE_BUDGET_MS,
): Promise<EditorState> {
  const deadline = Date.now() + budgetMs;
  const state = parsedThrough(initial, Math.min(budgetMs, PARSE_BUDGET_MS));
  const { widgets, slots, lines } = findWidgets(state);
  const unmeasuredSlots = slots.filter(
    (slot) => !client.widgetCache.getCachedWidgetMeta(slot.cacheKey),
  );
  if (widgets.length === 0 && unmeasuredSlots.length === 0) return state;
  const view = client.editorView;
  if (locks++ === 0) refocus = view.hasFocus;
  view.contentDOM.inert = true;
  // A hidden editor (a document editor showing) has no width to measure at
  const probe = view.contentDOM.clientWidth > 0 ? createProbe(view) : undefined;
  try {
    // Slots render their views, which load on their own, while results come in
    const slotsMeasured = probe
      ? Promise.all(
          unmeasuredSlots.map((slot) =>
            slot.measureDetached(probe, deadline).catch(console.error),
          ),
        )
      : undefined;
    const ready = new Set<LuaWidget>();
    await beforeDeadline(
      Promise.allSettled(
        widgets.map(({ widget }) =>
          widget.prewarm().then(() => ready.add(widget)),
        ),
      ),
      deadline,
    );
    const unmeasured = widgets.filter(
      ({ widget }) =>
        ready.has(widget) &&
        !client.widgetCache.getCachedWidgetMeta(widget.cacheKey),
    );
    if (probe && unmeasured.length > 0) {
      await measureWidgets(client, probe, state, unmeasured, lines, deadline);
    }
    await slotsMeasured;
  } finally {
    probe?.remove();
    if (--locks === 0) {
      view.contentDOM.inert = false;
      if (refocus) view.focus();
    }
  }
  return state;
}

/**
 * `state` with its syntax tree parsed as far as `timeoutMs` allows. A new
 * state parses only its first few thousand characters, and decorations, so
 * widgets, exist only where it has.
 */
function parsedThrough(state: EditorState, timeoutMs: number): EditorState {
  const length = state.doc.length;
  if (syntaxTreeAvailable(state, length)) return state;
  // Parses into the state's parse context; a transaction makes the tree, and
  // the decorations built from it, the state's own
  ensureSyntaxTree(state, length, timeoutMs);
  return state.update({}).state;
}

/**
 * The result-caching widgets `state` decorates its document with, its page
 * slots, and the line decorations of the lines widgets sit on: list, quote
 * and heading lines indent and size what they hold.
 */
function findWidgets(state: EditorState): {
  widgets: FoundWidget[];
  slots: NavPageSlotWidget[];
  lines: Map<number, LineDeco>;
} {
  const widgets: FoundWidget[] = [];
  const slots: NavPageSlotWidget[] = [];
  const lines = new Map<number, LineDeco>();
  for (const source of state.facet(EditorView.decorations)) {
    // Decorations from view plugins need a view, and those built on the
    // editor's state are where widgets live
    if (typeof source === "function") continue;
    source.between(0, state.doc.length, (from, to, deco) => {
      const spec = deco.spec;
      if (spec.widget instanceof LuaWidget) {
        if (spec.widget.cachesResult) {
          widgets.push({ widget: spec.widget, pos: from, block: !!spec.block });
        }
        return;
      }
      if (spec.widget instanceof NavPageSlotWidget) {
        slots.push(spec.widget);
        return;
      }
      if (
        from !== to ||
        spec.widget ||
        !(spec.class || spec.attributes) ||
        state.doc.lineAt(from).from !== from
      ) {
        return;
      }
      const line = lines.get(from) ?? { classes: [], attributes: {} };
      const { class: attrClass, ...attributes } = spec.attributes ?? {};
      for (const cls of [spec.class, attrClass]) {
        if (cls) line.classes.push(...String(cls).split(/\s+/).filter(Boolean));
      }
      Object.assign(line.attributes, attributes);
      lines.set(from, line);
    });
  }
  return { widgets, slots, lines };
}

/**
 * A hidden copy of the editor's content element inside its scroller, so the
 * editor's, theme's and user's styles apply to what is measured in it as they
 * do once it is mounted, at the column's width.
 */
function createProbe(view: EditorView): HTMLElement {
  const content = view.contentDOM;
  const probe = document.createElement("div");
  probe.className = `${content.className} sb-height-probe`;
  probe.setAttribute("aria-hidden", "true");
  probe.inert = true;
  const computed = getComputedStyle(content);
  Object.assign(probe.style, {
    position: "absolute",
    top: "0",
    left: `${content.offsetLeft}px`,
    width: computed.width,
    boxSizing: computed.boxSizing,
    // Clipped, so it never adds to the scrollable area
    height: "0",
    minHeight: "0",
    overflow: "hidden",
    visibility: "hidden",
    pointerEvents: "none",
    contain: "layout paint",
  });
  view.scrollDOM.append(probe);
  return probe;
}

async function measureWidgets(
  client: Client,
  probe: HTMLElement,
  // The state about to be shown, not the editor's
  state: EditorState,
  found: FoundWidget[],
  lines: Map<number, LineDeco>,
  deadline: number,
): Promise<void> {
  let abandoned = false;
  const renders = found.map(async (f) => {
    const rendered = await f.widget
      .renderDetached(detachedContext(client))
      .catch(() => undefined);
    // Too late to measure: let go of what it set up
    if (rendered && abandoned) disposeRendered(rendered.wrapper);
    return rendered && { ...f, ...rendered };
  });
  const results = await beforeDeadline(
    Promise.all(renders),
    // Rendering a result that is in is quick; it may finish a little late
    Math.max(deadline, Date.now() + 100),
  );
  if (!results) {
    abandoned = true;
    return;
  }
  const items = results.filter((r) => r !== undefined);
  const placed: HTMLElement[] = [];
  for (const item of items) {
    if (item.block) {
      placed.push(item.wrapper);
      continue;
    }
    // Inline widgets sit in their line, and take its indent and font
    const lineEl = document.createElement("div");
    const lineDeco = lines.get(state.doc.lineAt(item.pos).from);
    lineEl.className = ["cm-line", ...(lineDeco?.classes ?? [])].join(" ");
    for (const [name, value] of Object.entries(lineDeco?.attributes ?? {})) {
      lineEl.setAttribute(name, value);
    }
    lineEl.append(item.wrapper);
    placed.push(lineEl);
  }
  probe.append(...placed);
  try {
    // All reads after all writes: one layout pass
    for (const item of items) {
      client.widgetCache.setCachedWidgetMeta(item.widget.cacheKey, {
        height: item.content.offsetHeight,
        block: item.block,
      });
    }
  } finally {
    for (const item of items) disposeRendered(item.wrapper);
    for (const el of placed) el.remove();
  }
}

/**
 * A render context that never mounts: sandboxes and views only get marked
 * (renderDetached skips them), and element results are cloned so measuring
 * can't take them from the widget that shows them later.
 */
function detachedContext(client: Client): RenderContext {
  const live = liveContextForClient(client);
  return createRenderContext(
    {
      ...live.host,
      createSandbox: () => {
        const el = document.createElement("div");
        el.dataset.sandboxContent = "detached";
        return el;
      },
      mountView: () => () => {},
    },
    {
      hostPage: live.hostPage,
      sourcePage: live.sourcePage,
      cloneElements: true,
    },
  );
}
