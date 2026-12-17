import { completionStatus } from "@codemirror/autocomplete";
import { WidgetType } from "@codemirror/view";
import { bindWidgetEvents, type WidgetObject } from "./widget_body.ts";

export type { EventPayLoad } from "./widget_body.ts";

import { encodeRef, type Ref } from "@silverbulletmd/silverbullet/lib/ref";
import type { Client } from "../../client.ts";
import type { WidgetMeta } from "../../widget_cache.ts";
import {
  type PopupEntry,
  togglePopupMenu,
} from "../../components/popup_menu.ts";
import { recordMeasure } from "../../lib/perf.ts";
import { Disposers } from "../../lib/util.ts";
import {
  disposeRendered,
  type RenderContext,
  type RenderedValue,
  renderValue,
} from "../../markdown_renderer/compose.ts";
import { liveContextForClient } from "../../markdown_renderer/compose_client.ts";
import type { ViewValue } from "../../navigator/view_value.ts";
import type { Tracker } from "../../space_lua/dependencies.ts";
import { isLuaWidgetError } from "../../space_lua/render_lua_markdown.ts";
import { queryWidgetCalls } from "../../workbench/query/query_widgets.ts";
import { blockDirectiveAt } from "./block_directive.ts";
import {
  bindMenu,
  blockActionEntries,
  joinGroups,
  registerWidgetMenu,
  unregisterWidgetMenu,
  widgetMenusInMargin,
} from "./block_menu.ts";
import { type BlockSpan, blockSpanAt } from "./block_span.ts";
import { activeWidgets } from "./code_widget.ts";
import {
  copyValue,
  type DirectiveTarget,
  directiveAtWidget,
} from "./directive_actions.ts";
import { isQueryExpression } from "./directive_at.ts";
import { directiveMenu, directiveMenuCaps } from "./directive_menu.ts";
import { LiveBinding } from "./live_binding.ts";
import { trackRender } from "./render_settle.ts";
import {
  moreIcon,
  type WidgetActionId,
  type WidgetCaps,
  widgetMenuEntries,
} from "./widget_menu.ts";
import {
  attachWidgetEventHandlers,
  moveCursorToWidgetStart,
} from "./widget_util.ts";

export type LuaWidgetCallback = (
  bodyText: string,
  pageName: string,
  // Told what the evaluation read, so the widget refreshes when it changes
  track?: Tracker,
) => Promise<LuaWidgetContent | null>;

export { OccurrenceKeys } from "../decoration_regions.ts";

/**
 * Keep a widget at least `height` tall, as measured by offsetHeight. That
 * includes the frame's border, so it is held as a border-box size: a
 * content-box min-height would add the border again and grow the widget.
 */
export function holdHeight(div: HTMLElement, height: number): void {
  div.style.boxSizing = "border-box";
  div.style.minHeight = `${height}px`;
}

/**
 * Give a widget that hasn't rendered yet the size it had last time: its
 * height, and for a block its width too, centred like a table breaking out
 * of the text column, so the frame doesn't widen when the content arrives.
 * The wrapper must already hold `div`.
 */
export function holdSize(div: HTMLElement, meta: WidgetMeta): void {
  if (meta.height > 0) holdHeight(div, meta.height);
  if (meta.block && meta.width) {
    div.style.width = `${meta.width}px`;
    div.parentElement?.classList.add(heldWidthClass);
  }
}

const heldWidthClass = "sb-lua-held-width";

function releaseHeight(div: HTMLElement): void {
  div.style.minHeight = "";
  div.style.boxSizing = "";
  div.style.width = "";
  div.parentElement?.classList.remove(heldWidthClass);
}

export type LuaWidgetContent = ViewValue | WidgetObject | string;

export type InlineWrapper = { tag: string; attrs?: Record<string, string> };

export function wrapInline(
  html: HTMLElement,
  wrappers: InlineWrapper[],
): HTMLElement {
  return wrappers.reduceRight((inner, w) => {
    const el = document.createElement(w.tag);
    for (const [k, v] of Object.entries(w.attrs ?? {})) el.setAttribute(k, v);
    el.append(inner);
    return el;
  }, html);
}

/** Puts an assignment's name tag in front of its value, outside the value's own element. */
export function labelPageVar(
  node: HTMLElement,
  label: string,
  block: boolean,
): HTMLElement {
  const el = document.createElement(block ? "div" : "span");
  el.className = block ? "sb-page-var sb-page-var-block" : "sb-page-var";
  const tag = document.createElement("span");
  tag.className = "sb-page-var-tag";
  tag.textContent = label;
  el.append(tag, node);
  return el;
}

/** A `${local …}`: its name tag and the formula behind it, not its value. */
export function hiddenPageVar(label: string, formula: string): HTMLElement {
  const el = document.createElement("span");
  el.className = "sb-page-var sb-page-var-hidden";
  const tag = document.createElement("span");
  tag.className = "sb-page-var-tag";
  tag.textContent = label;
  const shown = formula.replace(/\s+/g, " ").trim();
  const f = document.createElement("span");
  f.className = "sb-page-var-formula";
  f.textContent = `= ${shown}`;
  f.title = shown;
  el.append(tag, f);
  return el;
}

/** Where a widget sits decides what its ⋯ menu can do. */
export type WidgetHost =
  // `label`: an assignment directive's name, shown as a tag before the value;
  // `formula`: a `${local …}`'s expression, shown instead of its value unless
  // it fails
  | {
      kind: "directive";
      wrappers: InlineWrapper[];
      label?: string;
      formula?: string;
    }
  | { kind: "code"; codeText: string }
  | { kind: "transclusion"; codeText: string; openRef: Ref | null }
  // A tag-rendered object (frontmatter, data block): Edit source goes to its
  // YAML, wherever that is by then
  | {
      kind: "object";
      editPos: () => number | undefined;
      definitionRef: Ref | null;
      /** Deletes the object from the page (frontmatter, a data item) */
      remove?: () => Promise<void>;
      /**
       * Deletes the page the object is the frontmatter of, after confirming
       */
      deletePage?: () => Promise<void>;
      /**
       * Its menu goes in its card's margin ⋮ on desktop (a data block item);
       * else it keeps its corner ⋯ (the frontmatter form)
       */
      inMargin?: boolean;
    }
  // Legacy hooks:renderTopWidgets/BottomWidgets: a captured result
  | { kind: "panel"; definitionRef: Ref | null };

export type LuaWidgetOptions = {
  client: Client;
  /** Key to use for caching */
  cacheKey: string;
  /** Body text to send to widget renderer */
  expressionText: string;
  callback: LuaWidgetCallback;
  host: WidgetHost;
};

/** What the last render showed, as far as the ⋯ menu cares. */
export type ShownValue = {
  kind: RenderedValue["kind"];
  bakeable: boolean;
  copyable: boolean;
  luaError: boolean;
};

/** What a `${…}`'s menu can do with the value it shows */
export function shownCaps(shown: ShownValue): { copy: boolean; bake: boolean } {
  return { copy: shown.copyable, bake: shown.bakeable && !shown.luaError };
}

/** The menu of a widget other than a `${…}` (see `directiveMenuCaps`) */
export function widgetCaps(
  host: WidgetHost,
  shown: ShownValue,
  env: { readOnly: boolean },
): WidgetCaps {
  return {
    definition:
      (host.kind === "object" || host.kind === "panel") && !!host.definitionRef,
    open: host.kind === "transclusion" && !!host.openRef,
    edit: host.kind !== "panel" && !env.readOnly,
    copy: host.kind !== "object" && shown.copyable,
    remove: host.kind === "object" && !!host.remove && !env.readOnly,
    deletePage: host.kind === "object" && !!host.deletePage && !env.readOnly,
  };
}

// CodeMirror reuses an `eq` widget's DOM but destroys through its newest
// instance, which never mounted: teardown has to find the one that did.
const owners = new WeakMap<HTMLElement, LuaWidget>();

/**
 * What an unchanged re-run must reproduce to keep the shown DOM; undefined
 * when equality can't be judged from markup (views mount after the commit).
 * Sandbox hosts compare by their content key: their size and iframe are
 * filled in after rendering.
 */
function renderSignature(
  rendered: RenderedValue,
  luaError: boolean,
): string | undefined {
  const node = rendered.node;
  if (rendered.kind === "view" || node.querySelector(".sb-inline-view")) {
    return undefined;
  }
  const sandbox = "[data-sandbox-content]";
  let markup = node.outerHTML;
  if (node.matches(sandbox) || node.querySelector(sandbox)) {
    const copy = node.cloneNode(true) as HTMLElement;
    for (const host of [copy, ...copy.querySelectorAll<HTMLElement>(sandbox)]) {
      if (!host.matches(sandbox)) continue;
      host.removeAttribute("style");
      host.replaceChildren();
    }
    markup = copy.outerHTML;
  }
  return `${luaError}\n${rendered.chrome.cssClasses?.join(" ") ?? ""}\n${markup}`;
}

// A widget is in use while one of its menus is open (the class an open
// dropdown or menu carries, Library/Std/Widgets/Inputs) or one of its fields
// has focus: a text field, a checkbox, a table or card cell. A button isn't a
// field: after a click on one (a board's +), the update it causes shows.
const OPEN_MENU = ".sb-in-menu-open";
const FIELD = "input, textarea, select, .sb-data-cell";

function inUse(div: HTMLElement): boolean {
  if (div.querySelector(OPEN_MENU)) return true;
  const field = document.activeElement?.closest(FIELD);
  return !!field && div.contains(field);
}

export class LuaWidget extends WidgetType {
  public dom?: HTMLElement;
  public contentDiv?: HTMLElement;
  private renderVersion = 0;
  private scope = new Disposers();
  private readonly live: LiveBinding;
  // Copy and Bake compute their text from it only when picked
  private shownValue: unknown = null;
  // What commit mounted, which may be a cached result's own element
  private shownNode?: HTMLElement;
  // What the shown DOM was rendered from (see renderSignature)
  private shownSignature?: string;
  // Compared on every decoration rebuild; serialized once
  private readonly wrapperKey: string;
  // Stops watching for the widget to be out of use (see liveReload)
  private stopWaiting?: () => void;

  constructor(readonly opts: LuaWidgetOptions) {
    super();
    const host = opts.host;
    this.wrapperKey = JSON.stringify(
      host.kind === "directive" ? host.wrappers : [],
    );
    this.live = new LiveBinding(opts.client.eventInterest, () =>
      this.liveReload(),
    );
    if (this.cachesResult) {
      this.prewarm().catch(() => {
        // Ignore: rendering re-awaits the same promise and handles errors
      });
    }
  }

  get cacheKey(): string {
    return this.opts.cacheKey;
  }

  get cachesResult(): boolean {
    const kind = this.opts.host.kind;
    // Editable DOM and its callbacks belong to a mount, never a source cache.
    return kind !== "panel" && kind !== "object";
  }

  private get renderEmpty(): boolean {
    const kind = this.opts.host.kind;
    return kind === "directive" || kind === "transclusion" || kind === "object";
  }

  /** The widget's source in the page, for Alt-click and Edit source. */
  private get sourceText(): string | undefined {
    const host = this.opts.host;
    if (host.kind === "directive") return `\${${this.opts.expressionText}}`;
    return host.kind === "code" || host.kind === "transclusion"
      ? host.codeText
      : undefined;
  }

  override get estimatedHeight(): number {
    return this.opts.client.widgetCache.getCachedWidgetHeight(
      this.opts.cacheKey,
    );
  }

  invalidatePrewarm() {
    if (this.cachesResult) {
      this.opts.client.widgetCache.invalidatePrewarm(this.opts.cacheKey);
    }
  }

  /** The widget's result, computed once per cache key (see WidgetCache). */
  prewarm(): Promise<LuaWidgetContent | null> {
    const { client, cacheKey, expressionText, callback } = this.opts;
    const page = client.currentName();
    return client.widgetCache.prewarmResult(cacheKey, (track) =>
      callback(expressionText, page, track),
    );
  }

  override destroy(dom?: HTMLElement): void {
    const owner = (dom && owners.get(dom)) || this;
    owner.teardown();
    if (owner !== this) this.teardown();
  }

  private teardown(): void {
    this.renderVersion++;
    this.stopWaiting?.();
    this.scope.dispose();
    this.live.dispose();
    if (this.dom) disposeRendered(this.dom);
    // The widget cache keeps results (and `dom.*` elements) for reuse: detach
    // ours so a cached element can't hold this widget's DOM, its CodeMirror
    // tiles and every widget in them alive. Only while it's ours: another copy
    // of the same directive may have mounted that element since
    if (this.shownNode && this.dom?.contains(this.shownNode)) {
      this.shownNode.remove();
    }
    this.shownNode = undefined;
    this.shownSignature = undefined;
    activeWidgets.delete(this);
  }

  toDOM(): HTMLElement {
    const wrapperSpan = document.createElement("span");
    wrapperSpan.className = "sb-lua-wrapper";
    const innerDiv = document.createElement("div");
    this.contentDiv = innerDiv;
    owners.set(wrapperSpan, this);
    wrapperSpan.appendChild(innerDiv);
    // Reserve cached height without restoring HTML: reparsing it changes the
    // measured height and briefly shifts the border on first paint.
    const cachedMeta = this.opts.client.widgetCache.getCachedWidgetMeta(
      this.opts.cacheKey,
    );
    if (cachedMeta) {
      innerDiv.className += cachedMeta.block
        ? " sb-lua-directive-block"
        : " sb-lua-directive-inline";
      holdSize(innerDiv, cachedMeta);
    }

    const renderStart = performance.now();
    trackRender(this.render(innerDiv).done)
      .then(() => {
        recordMeasure(
          `sb:widget:${this.opts.cacheKey.slice(0, 80)}`,
          renderStart,
          performance.now(),
        );
      })
      .catch(console.error);
    this.dom = wrapperSpan;
    return wrapperSpan;
  }

  async renderContent(div: HTMLElement): Promise<void> {
    await this.render(div).done;
  }

  /**
   * A live update (what the widget read changed). It waits while the widget
   * is in use (see inUse): new DOM would close the menu just opened or drop
   * the focus, say on the field Tab moved to after an edit. It runs once
   * the menu closes or focus leaves.
   */
  private liveReload(): void {
    const div = this.contentDiv;
    if (!div?.isConnected || !inUse(div)) {
      this.reload({ keepIfUnchanged: true }).catch((e) =>
        console.error("Live widget reload failed", e),
      );
      return;
    }
    if (this.stopWaiting) return;
    const check = () => {
      if (div.isConnected && inUse(div)) return;
      this.stopWaiting?.();
      this.liveReload();
    };
    // Focus has moved on only after focusout
    const onFocusOut = () => setTimeout(check, 0);
    // A menu closing, or the focused field taken out of the DOM
    const observer = new MutationObserver(check);
    observer.observe(div, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["class"],
    });
    div.addEventListener("focusout", onFocusOut);
    this.stopWaiting = () => {
      observer.disconnect();
      div.removeEventListener("focusout", onFocusOut);
      this.stopWaiting = undefined;
    };
  }

  /**
   * Re-runs only this widget; safe at any time (no-op when disconnected).
   * `keepIfUnchanged` keeps the shown DOM when the result renders the same.
   */
  async reload(opts: { keepIfUnchanged?: boolean } = {}): Promise<void> {
    const div = this.contentDiv;
    if (!div?.isConnected) return;
    // Hold the current height so a re-render doesn't collapse and re-grow the page
    holdHeight(div, div.offsetHeight);
    this.invalidatePrewarm();
    const { version, done } = this.render(div, opts.keepIfUnchanged);
    try {
      await done;
    } finally {
      // A newer render owns the height once it supersedes this one
      if (this.renderVersion === version) releaseHeight(div);
    }
  }

  private render(
    div: HTMLElement,
    keepIfUnchanged = false,
  ): { version: number; done: Promise<void> } {
    const version = ++this.renderVersion;
    // Whoever renders (toDOM, refresh-all) sets the div later reloads use
    this.contentDiv = div;
    return {
      version,
      done: this.renderInto(div, version, keepIfUnchanged),
    };
  }

  private async renderInto(
    div: HTMLElement,
    version: number,
    keepIfUnchanged: boolean,
  ): Promise<void> {
    const { client, cacheKey } = this.opts;
    // Events after this point aren't reflected in what this render reads
    const startedAt = client.eventInterest.seq();
    // What this render reads: a change to any of it refreshes it
    const triggers = new Set<string>();
    const track = (event: string) => triggers.add(event);
    let value = this.cachesResult
      ? await this.prewarm()
      : await this.opts.callback(
          this.opts.expressionText,
          client.currentName(),
          track,
        );
    if (this.cachesResult) {
      for (const t of client.widgetCache.triggers(cacheKey)) triggers.add(t);
    }
    if (version !== this.renderVersion) return;
    // A cached result was computed when its entry was created, maybe earlier
    const computedAt = this.cachesResult
      ? (client.widgetCache.computedAt(cacheKey) ?? startedAt)
      : startedAt;
    activeWidgets.add(this);
    const luaError = isLuaWidgetError(value);
    const hideValue = this.hidesValue(luaError);
    // Stable marker for failed renders (the visible text stays as is).
    div.classList.toggle("sb-lua-error", luaError);
    if (value === null || value === undefined) {
      if (!this.renderEmpty && !hideValue) {
        // A page it read may still define the value it's missing
        const missed = this.live.bind([...triggers], computedAt);
        this.clear(div);
        if (missed) this.live.trigger();
        return;
      }
      value = { markdown: "nil", _isWidget: true };
    }
    const rendered = await renderValue(
      value,
      liveContextForClient(client, {
        sandboxKey: cacheKey,
        track,
        onSandboxMessage: (message, iframe) => {
          if (message.type !== "blur") return;
          const pos = client.editorView.posAtDOM(iframe, 0);
          client.editorView.dispatch({ selection: { anchor: pos } });
          client.focus();
        },
      }),
    );
    if (version !== this.renderVersion) {
      disposeRendered(rendered.node);
      return;
    }
    // Stale-while-revalidate: shows the result, then re-runs once if what it
    // read changed since it was computed (while unmounted, for a cached
    // result, or while this render evaluated: binding drops a pending run)
    const revalidate = this.live.bind([...triggers], computedAt);
    const signature = renderSignature(rendered, luaError);
    if (
      keepIfUnchanged &&
      signature !== undefined &&
      signature === this.shownSignature
    ) {
      // Same output: keep the shown DOM, its handlers and state
      disposeRendered(rendered.node);
    } else {
      if (rendered.chrome.cssClasses) {
        div.className = rendered.chrome.cssClasses.join(" ");
      }
      if (rendered.empty && rendered.fromWidget && !hideValue) {
        this.clear(div);
      } else {
        this.commit(div, version, value, luaError, rendered);
        this.shownSignature = signature;
      }
    }
    if (revalidate) this.live.trigger();
  }

  private hidesValue(luaError: boolean): boolean {
    const host = this.opts.host;
    return host.kind === "directive" && host.formula !== undefined && !luaError;
  }

  /** What commit shows for `rendered`, and whether it shows as a block. */
  private presentValue(
    rendered: RenderedValue,
    luaError: boolean,
  ): { block: boolean; valueNode: HTMLElement } {
    const host = this.opts.host;
    const hideValue = this.hidesValue(luaError);
    const block = rendered.block && !hideValue;
    if (hideValue) disposeRendered(rendered.node);
    const valueNode =
      host.kind !== "directive" || !host.label
        ? rendered.node
        : hideValue
          ? hiddenPageVar(host.label, host.formula!)
          : labelPageVar(rendered.node, host.label, block);
    return { block, valueNode };
  }

  /**
   * The widget's result as toDOM would show it, rendered in `ctx` without
   * mounting it, for measuring its height before it scrolls into view (see
   * height_probe.ts). Undefined when there is nothing to measure: no result,
   * or a view or sandbox, which only know their size once mounted.
   */
  async renderDetached(
    ctx: RenderContext,
  ): Promise<
    { wrapper: HTMLElement; content: HTMLElement; block: boolean } | undefined
  > {
    if (!this.cachesResult) return;
    let value = await this.prewarm();
    const luaError = isLuaWidgetError(value);
    const hideValue = this.hidesValue(luaError);
    if (value === null || value === undefined) {
      if (!this.renderEmpty && !hideValue) return;
      value = { markdown: "nil", _isWidget: true };
    }
    const rendered = await renderValue(value, ctx);
    if (
      rendered.kind === "view" ||
      rendered.kind === "sandbox" ||
      rendered.node.querySelector("[data-sandbox-content], .sb-inline-view") ||
      (rendered.empty && rendered.fromWidget && !hideValue)
    ) {
      disposeRendered(rendered.node);
      return;
    }
    // Same classes, in the same order, as renderInto and commit set
    const content = document.createElement("div");
    content.classList.toggle("sb-lua-error", luaError);
    if (rendered.chrome.cssClasses) {
      content.className = rendered.chrome.cssClasses.join(" ");
    }
    const { block, valueNode } = this.presentValue(rendered, luaError);
    content.classList.add(
      block ? "sb-lua-directive-block" : "sb-lua-directive-inline",
    );
    const host = this.opts.host;
    if (host.kind === "transclusion" && host.openRef) {
      content.dataset.sbSource = encodeRef(host.openRef);
    }
    content.append(
      this.wrap(block, valueNode, {
        kind: rendered.kind,
        bakeable: rendered.bakeable,
        copyable: rendered.copyable,
        luaError,
      }),
    );
    const wrapper = document.createElement("span");
    wrapper.className = "sb-lua-wrapper";
    wrapper.append(content);
    return { wrapper, content, block };
  }

  private commit(
    div: HTMLElement,
    version: number,
    value: unknown,
    luaError: boolean,
    rendered: RenderedValue,
  ): void {
    const client = this.opts.client;
    this.scope.dispose();
    const { block, valueNode } = this.presentValue(rendered, luaError);
    // Reloads render into the same div, so replace the kind class rather than append
    div.classList.remove("sb-lua-directive-block", "sb-lua-directive-inline");
    div.classList.add(
      block ? "sb-lua-directive-block" : "sb-lua-directive-inline",
    );
    div.classList.toggle("sb-lua-view", rendered.kind === "view");
    this.shownValue = value;
    this.shownNode = rendered.node;
    const shown: ShownValue = {
      kind: rendered.kind,
      bakeable: rendered.bakeable,
      copyable: rendered.copyable,
      luaError,
    };
    const host = this.opts.host;
    // A transcluded page names its source in its card (editor.scss)
    if (host.kind === "transclusion" && host.openRef) {
      div.dataset.sbSource = encodeRef(host.openRef);
    }
    disposeRendered(div);
    div.replaceChildren(this.wrap(block, valueNode, shown));
    this.registerMenu(div, block, shown);
    releaseHeight(div);
    if (rendered.kind === "view" || rendered.kind === "sandbox") {
      // Views and sandboxes size themselves after mounting
      const observer = new ResizeObserver(() => {
        if (version !== this.renderVersion || !div.isConnected) return;
        client.widgetCache.setCachedWidgetMeta(this.opts.cacheKey, {
          height: div.offsetHeight,
          block: true,
          width: div.offsetWidth,
        });
        client.editorView.requestMeasure();
      });
      observer.observe(div);
      this.scope.add(() => observer.disconnect());
    }
    attachWidgetEventHandlers(
      div,
      client,
      this.cachesResult ? this.sourceText : undefined,
    );
    this.scope.add(bindWidgetEvents(div, rendered.chrome.events));

    setTimeout(() => {
      if (version !== this.renderVersion || !div.isConnected) return;
      client.widgetCache.setCachedWidgetMeta(this.opts.cacheKey, {
        height: div.offsetHeight,
        block,
        width: block ? div.offsetWidth : undefined,
      });
      // Skip during IME composition to avoid caret jumps, and while a
      // completion is open: setting the selection, even to where it is,
      // closes it (a widget re-rendering after an autosave did just that)
      if (
        !client.editorView.composing &&
        completionStatus(client.editorView.state) === null
      ) {
        // Reposition the caret after the widget changes the DOM.
        client.editorView.dispatch({
          selection: client.editorView.state.selection,
        });
      }
    });
  }

  private clear(div: HTMLElement): void {
    unregisterWidgetMenu(div);
    this.shownNode = undefined;
    this.shownSignature = undefined;
    this.scope.dispose();
    disposeRendered(div);
    div.replaceChildren();
    releaseHeight(div);
    this.opts.client.widgetCache.removeCachedWidgetMeta(this.opts.cacheKey);
  }

  private wrap(
    block: boolean,
    node: HTMLElement,
    shown: ShownValue,
  ): HTMLElement {
    const host = this.opts.host;
    if (!block && !(host.kind === "panel" && host.definitionRef)) {
      return host.kind === "directive" && host.wrappers.length
        ? wrapInline(node, host.wrappers)
        : node;
    }
    const container = document.createElement("div");
    const content = document.createElement("div");
    content.className = "content";
    content.appendChild(node);
    // On desktop the margin ⋮ has its menu (`registerMenu`)
    if (this.menuInMargin && widgetMenusInMargin(this.opts.client)) {
      container.appendChild(content);
      return container;
    }
    const buttonBar = document.createElement("div");
    buttonBar.className = "sb-widget-menu-bar";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "sb-widget-menu-button";
    button.setAttribute("data-button", "menu");
    button.setAttribute("title", "Widget actions");
    button.setAttribute("aria-label", "Widget actions");
    button.setAttribute("aria-haspopup", "menu");
    button.setAttribute("aria-expanded", "false");
    button.innerHTML = moreIcon;
    let closeMenu: (() => void) | undefined;
    this.scope.add(() => closeMenu?.());
    button.addEventListener("click", (e) => {
      e.stopPropagation();
      closeMenu = togglePopupMenu(button, this.cornerMenuEntries(shown), {
        className: "sb-widget-menu",
      });
    });
    buttonBar.appendChild(button);

    container.appendChild(buttonBar);
    container.appendChild(content);
    return container;
  }

  /**
   * Whether this widget's menu is a registered source the margin ⋮ opens on
   * desktop: all but panels and the frontmatter form, which keep their ⋯
   */
  private get menuInMargin(): boolean {
    const host = this.opts.host;
    if (host.kind === "panel") return false;
    return host.kind !== "object" || !!host.inMargin;
  }

  /**
   * The widget's own menu (the ⋯'s, and the ⋮'s own part): a `${…}`'s
   * (`directiveMenu`), else `widgetMenuEntries`
   */
  menuEntries(shown: ShownValue): PopupEntry<WidgetActionId>[] {
    const { client, host, expressionText } = this.opts;
    const readOnly = client.isReadOnlyMode();
    if (host.kind === "directive") {
      const widget = this;
      const caps = directiveMenuCaps(
        client,
        { expr: expressionText, assignmentName: host.label },
        shownCaps(shown),
      );
      // A stale result (its `${…}` text changed under it) can't be found to
      // query or bake: offer only what works on what's shown
      if (!this.dom || !directiveAtWidget(client, this.dom, expressionText)) {
        caps.query = caps.bake = false;
      }
      return directiveMenu(
        client,
        "rendered",
        caps,
        () => this.directiveTarget(),
        {
          // As shown when picked
          get value() {
            return { value: widget.shownValue };
          },
          edit: () => {
            if (this.dom)
              moveCursorToWidgetStart(client, this.dom, this.sourceText);
          },
        },
      );
    }
    return bindMenu(
      widgetMenuEntries(widgetCaps(host, shown, { readOnly })),
      (id) => this.runAction(id),
    );
  }

  /**
   * The corner ⋯'s menu: the widget's own, and for a block `${…}` Move up /
   * Move down / Delete too (the ⋮ adds those for every block)
   */
  private cornerMenuEntries(shown: ShownValue): PopupEntry[] {
    const own = this.menuEntries(shown);
    const { client, host } = this.opts;
    if (host.kind !== "directive" || client.isReadOnlyMode()) return own;
    return joinGroups([
      own,
      blockActionEntries(client, () => this.blockSpan()),
    ]);
  }

  /**
   * The whole block this widget stands for in the page, if it is one: a code
   * block's or an embed's (`blockSpanAt`), a block `${…}`'s (`blockDirectiveAt`,
   * which also finds one on lines of its own in a list item)
   */
  private blockSpan(): BlockSpan | undefined {
    const { client, host, expressionText } = this.opts;
    const view = client.editorView;
    if (!this.dom) return;
    try {
      if (host.kind === "directive") {
        const target = directiveAtWidget(client, this.dom, expressionText);
        return target && blockDirectiveAt(view.state, target.from);
      }
      if (!this.dom.isConnected) return;
      return blockSpanAt(view.state, view.posAtDOM(this.dom, 0));
    } catch {
      return;
    }
  }

  /** Registers the menu the margin ⋮ opens for this widget (see `block_menu.ts`) */
  private registerMenu(div: HTMLElement, block: boolean, shown: ShownValue) {
    const host = this.opts.host;
    // An inline widget is a section of its paragraph's menu: only a `${…}`
    // (a data block item is one of its card's submenus either way)
    if (
      !this.menuInMargin ||
      (!block && host.kind !== "directive" && host.kind !== "object")
    ) {
      unregisterWidgetMenu(div);
      return;
    }
    const label =
      host.kind === "directive"
        ? isQueryExpression(
            this.opts.expressionText,
            queryWidgetCalls(this.opts.client),
          )
          ? "Query"
          : "Expression"
        : host.kind === "transclusion"
          ? "Embed"
          : host.kind === "object"
            ? "Item"
            : "Widget";
    registerWidgetMenu(div, {
      label,
      block,
      entries: () => this.menuEntries(shown),
      span:
        host.kind === "directive" ||
        (block && (host.kind === "code" || host.kind === "transclusion"))
          ? () => this.blockSpan()
          : undefined,
    });
  }

  async runAction(id: WidgetActionId): Promise<void> {
    const { client, host } = this.opts;
    switch (id) {
      case "definition":
        if (
          (host.kind === "object" || host.kind === "panel") &&
          host.definitionRef
        ) {
          await client.navigate(host.definitionRef);
        }
        return;
      case "open":
        if (host.kind === "transclusion" && host.openRef) {
          await client.navigate(host.openRef);
        }
        return;
      case "edit":
        if (host.kind === "object") {
          const anchor = host.editPos();
          if (anchor === undefined) return;
          client.editorView.dispatch({ selection: { anchor } });
          client.focus();
        } else if (this.dom) {
          moveCursorToWidgetStart(client, this.dom, this.sourceText);
        }
        return;
      case "copy":
        await copyValue(client, this.shownValue);
        return;
      case "remove":
        if (host.kind === "object") await host.remove?.();
        return;
      case "deletePage":
        if (host.kind === "object") await host.deletePage?.();
        return;
    }
  }

  private directiveTarget(): DirectiveTarget | undefined {
    const target =
      this.dom &&
      directiveAtWidget(this.opts.client, this.dom, this.opts.expressionText);
    if (!target) {
      this.opts.client.ui.flashNotification(
        "Could not locate the directive",
        "error",
      );
    }
    return target;
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof LuaWidget &&
      other.opts.expressionText === this.opts.expressionText &&
      other.opts.cacheKey === this.opts.cacheKey &&
      other.wrapperKey === this.wrapperKey
    );
  }

  override ignoreEvent() {
    return true;
  }
}
