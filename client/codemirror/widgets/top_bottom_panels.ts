import type { EditorState } from "@codemirror/state";
import { Decoration, WidgetType } from "@codemirror/view";
import type { Ref } from "@silverbulletmd/silverbullet/lib/ref";
import type { Client } from "../../client.ts";
import { pageSlotViews } from "../../navigator/page_slots.ts";
import {
  renderPageSlot,
  unmountPageSlot,
} from "../../navigator/ui/components/page_widget.tsx";
import { isViewValue } from "../../navigator/view_value.ts";
import { decoratorStateField, widgetRenderMode } from "../util.ts";
import { activeWidgets, type DomWidget } from "./code_widget.ts";
import { LuaWidget, type LuaWidgetContent } from "./lua_widget.ts";
import { beforeDeadline, trackRender } from "./render_settle.ts";

class ArrayWidget extends WidgetType {
  public dom?: HTMLElement;
  private children: LuaWidget[] = [];
  private renderVersion = 0;

  override destroy(): void {
    this.renderVersion++;
    for (const child of this.children) child.destroy();
    this.children = [];
    activeWidgets.delete(this);
  }

  constructor(
    readonly client: Client,
    readonly cacheKey: string,
    readonly callback: (
      pageName: string,
    ) => Promise<{ value: LuaWidgetContent; definition: Ref | null }[] | null>,
    readonly childClass: string,
  ) {
    super();
  }

  override get estimatedHeight(): number {
    return this.client.widgetCache.getCachedWidgetHeight(this.cacheKey);
  }

  invalidatePrewarm() {
    // ArrayWidget doesn't itself go through the prewarm cache (its callback
    // runs directly in renderContent), and the inner LuaWidgets it creates
    // get fresh prewarms via their constructors against a cleared cache, so
    // nothing to do here.
  }

  toDOM(): HTMLElement {
    activeWidgets.add(this);

    const div = document.createElement("div");
    div.className = "sb-widget-array";

    // Reserve vertical space from the cached height so layout doesn't
    // shift when async render fills in content (see lua_widget.ts for why
    // we don't reinsert cached HTML).
    const cachedHeight = this.client.widgetCache.getCachedWidgetHeight(
      this.cacheKey,
    );
    if (cachedHeight > 0) {
      div.style.minHeight = `${cachedHeight}px`;
    }

    trackRender(this.renderContent(div)).catch(console.error);
    this.dom = div;
    return div;
  }

  async renderContent(div: HTMLElement) {
    const version = ++this.renderVersion;
    const content = await this.callback(this.client.currentName());
    if (version !== this.renderVersion) return;
    for (const child of this.children) child.destroy();
    this.children = [];
    if (!content) return;

    const renderedWidgets: HTMLElement[] = [];

    for (const [i, { value: widgetContent, definition }] of content.entries()) {
      // Filter out any "empty" widgets. Leaving the content empty, but
      // returning a valid widgets, seems to be a common pattern
      if (
        !widgetContent ||
        widgetContent === "" ||
        (widgetContent instanceof Object &&
          !isViewValue(widgetContent) &&
          !widgetContent.markdown &&
          !widgetContent.html)
      )
        continue;

      const widget = new LuaWidget({
        client: this.client,
        cacheKey: `${this.cacheKey}:${i}`,
        expressionText: "",
        callback: () => Promise.resolve(widgetContent),
        host: { kind: "panel", definitionRef: definition },
      });

      const wrapper = widget.toDOM();
      const html = wrapper.querySelector<HTMLDivElement>(":scope > div");
      if (!html) {
        console.log("There was an error rendering one of the panel widgets");
        continue;
      }

      html.classList.add(this.childClass);

      this.children.push(widget);
      renderedWidgets.push(wrapper);
    }

    if (renderedWidgets.length === 0) {
      div.style.display = "none";
      div.style.minHeight = "";
      return;
    }

    div.replaceChildren(...renderedWidgets);
    div.style.minHeight = "";

    // Wait for the clientHeight to settle
    setTimeout(() => {
      if (version !== this.renderVersion || !div.isConnected) return;
      this.client.widgetCache.setCachedWidgetMeta(this.cacheKey, {
        height: div.clientHeight,
        block: true,
      });
    });
  }

  override eq(other: WidgetType): boolean {
    return other instanceof ArrayWidget && other.cacheKey === this.cacheKey;
  }
}

// CodeMirror reuses an `eq` widget's DOM but destroys through its newest
// instance, which never mounted: teardown has to find the one that did.
const slotOwners = new WeakMap<HTMLElement, NavPageSlotWidget>();

/**
 * A slot rendered off-screen to measure it (height_probe.ts), kept mounted so
 * the editor adopts it when it draws the slot, rather than render its views,
 * and run their queries, a second time.
 */
type ParkedSlot = {
  cacheKey: string;
  div: HTMLElement;
  names: string[];
  settled: boolean;
  // Adopted or discarded: no longer the measurer's to unmount
  taken: boolean;
  // The adopting widget's, once adopted
  onSettled?: () => void;
};
let parked: ParkedSlot | undefined;

/** Unmounts the slot kept from measuring, if the editor never drew it. */
export function discardParkedSlot(): void {
  if (!parked) return;
  parked.taken = true;
  unmountPageSlot(parked.div);
  parked.div.remove();
  parked = undefined;
}

function takeParkedSlot(cacheKey: string): ParkedSlot | undefined {
  if (parked?.cacheKey !== cacheKey) return undefined;
  const slot = parked;
  slot.taken = true;
  parked = undefined;
  return slot;
}

/** A page slot: every navigator view whose resolved dock is this slot. */
export class NavPageSlotWidget extends WidgetType implements DomWidget {
  public dom?: HTMLElement;
  private host?: HTMLElement;
  private destroyed = false;
  private measureTimer?: ReturnType<typeof setTimeout>;
  // Whether the bottom slot's height was known when this was built.
  // CodeMirror reads estimatedHeight only for a changed decoration: once the
  // slot is measured off-screen (height_probe.ts), the next build compares
  // unequal, so it reads it again. Only then: a changed decoration at the top
  // redraws the frontmatter form beside it, and a drawn slot needs no estimate
  private readonly measured: boolean;

  constructor(
    readonly client: Client,
    readonly slot: "page-top" | "page-bottom",
    readonly cacheKey: string,
    readonly ready: boolean,
  ) {
    super();
    this.measured =
      slot === "page-bottom" &&
      client.widgetCache.getCachedWidgetHeight(cacheKey) >= 0;
  }

  override get estimatedHeight(): number {
    return this.client.widgetCache.getCachedWidgetHeight(this.cacheKey);
  }

  toDOM(): HTMLElement {
    const adopted = this.ready ? takeParkedSlot(this.cacheKey) : undefined;
    const div = adopted?.div ?? document.createElement("div");
    div.className = `sb-page-slot sb-page-slot-${this.slot}`;

    const cachedHeight = this.client.widgetCache.getCachedWidgetHeight(
      this.cacheKey,
    );
    if (cachedHeight > 0 && !adopted?.settled) {
      div.style.minHeight = `${cachedHeight}px`;
    }

    this.dom = div;
    slotOwners.set(div, this);
    activeWidgets.add(this);
    if (adopted) this.adopt(adopted);
    else if (this.ready) this.mount(div);
    return div;
  }

  invalidatePrewarm(): void {}

  /**
   * Renders the slot's views into `container` (a hidden copy of the editor's
   * content, see height_probe.ts) and caches the slot's height once they have
   * all settled, if that is by `deadline`. The views stay mounted, settled or
   * not, for the editor to adopt when it draws this slot, until the next
   * `discardParkedSlot`.
   */
  async measureDetached(
    container: HTMLElement,
    deadline: number,
  ): Promise<void> {
    if (!this.ready) return;
    discardParkedSlot();
    const div = document.createElement("div");
    div.className = `sb-page-slot sb-page-slot-${this.slot}`;
    container.append(div);
    const own: ParkedSlot = {
      cacheKey: this.cacheKey,
      div,
      names: [],
      settled: false,
      taken: false,
    };
    try {
      const views = await beforeDeadline(pageSlotViews(this.slot), deadline);
      if (!views) return;
      own.names = views.map((view) => view.name);
      parked = own;
      const settled = new Promise<true>((resolve) =>
        renderPageSlot(div, views, this.slot, this.client, () => {
          own.settled = true;
          if (own.onSettled) own.onSettled();
          // As `measure` does: once what settling set off has laid out
          else setTimeout(() => resolve(true), 0);
        }),
      );
      if (!(await beforeDeadline(settled, deadline))) return;
      if (parked !== own) return;
      this.client.widgetCache.setCachedWidgetMeta(this.cacheKey, {
        height: div.clientHeight,
        block: true,
      });
    } finally {
      // Out of the hidden copy, still mounted
      if (parked === own) div.remove();
      else if (!own.taken) {
        unmountPageSlot(div);
        div.remove();
      }
    }
  }

  /** Takes over a slot rendered while measuring, settled or still loading. */
  private adopt(slot: ParkedSlot): void {
    const host = slot.div;
    this.host = host;
    slot.onSettled = () => this.measure();
    if (slot.settled) this.measure();
    // Views opened or closed since are rendered in place; the rest keep
    // their state, so they don't load again
    trackRender(pageSlotViews(this.slot))
      .then((views) => {
        if (this.destroyed || this.host !== host) return;
        const names = views.map((view) => view.name);
        if (names.join("\n") !== slot.names.join("\n")) this.mount(host);
      })
      .catch(console.error);
  }

  // `reloadAllWidgets` empties `dom` and appends `div` after this resolves, so
  // the old Preact root must be unmounted here, before its DOM disappears.
  async renderContent(div: HTMLElement): Promise<void> {
    if (this.host) unmountPageSlot(this.host);
    if (this.ready) this.mount(div);
  }

  /** Redraws in place from the current open/dock state. */
  refresh(): void {
    const host = this.host;
    if (this.destroyed || !host?.isConnected) return;
    // `revealPageWidget` takes a settled slot without the view as "not here"
    delete host.dataset.settled;
    this.mount(host);
  }

  private mount(host: HTMLElement): void {
    this.host = host;
    trackRender(pageSlotViews(this.slot))
      .then((views) => {
        if (this.destroyed || this.host !== host) return;
        renderPageSlot(host, views, this.slot, this.client, () =>
          this.measure(),
        );
      })
      .catch(console.error);
  }

  /**
   * Measures only once the slot's views have all resolved.
   */
  private measure(): void {
    clearTimeout(this.measureTimer);
    this.measureTimer = setTimeout(() => {
      const div = this.dom;
      if (this.destroyed || !div) return;
      div.style.minHeight = "";
      div.dataset.settled = "1";
      if (!div.isConnected) return;
      this.client.widgetCache.setCachedWidgetMeta(this.cacheKey, {
        height: div.clientHeight,
        block: true,
      });
    }, 0);
  }

  override destroy(dom?: HTMLElement): void {
    const owner = (dom && slotOwners.get(dom)) || this;
    owner.teardown();
    if (owner !== this) this.teardown();
  }

  private teardown(): void {
    this.destroyed = true;
    clearTimeout(this.measureTimer);
    activeWidgets.delete(this);
    if (this.host) unmountPageSlot(this.host);
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof NavPageSlotWidget &&
      other.cacheKey === this.cacheKey &&
      other.ready === this.ready &&
      other.measured === this.measured
    );
  }

  /** A height now known alone keeps the mounted slot (see `measured`). */
  override updateDOM(dom: HTMLElement): boolean {
    const owner = slotOwners.get(dom);
    return (
      owner !== undefined &&
      owner.cacheKey === this.cacheKey &&
      owner.ready === this.ready
    );
  }
}

/**
 * Redraws the page slots after a view opened, closed or moved there. The
 * editor reconfigures in place, so rebuilding it keeps these widgets' DOM
 * (`eq`) without re-reading which views are open.
 */
export function refreshPageSlots(): void {
  for (const widget of activeWidgets) {
    if (widget instanceof NavPageSlotWidget) widget.refresh();
  }
}

export function postScriptPrefacePlugin(editor: Client) {
  return decoratorStateField((state: EditorState) => {
    if (!editor.clientSystem.scriptsLoaded) {
      return Decoration.none;
    }
    // Like every widget host: nothing runs until scripts and a page list are in
    const slotsReady = widgetRenderMode(editor, state) !== "loading";
    const widgets: any[] = [];

    // side -2/2 puts the navigator's page slots outside the legacy Lua top and bottom widgets
    widgets.push(
      Decoration.widget({
        widget: new NavPageSlotWidget(
          editor,
          "page-top",
          `pageslot:top:${editor.currentPath()}`,
          slotsReady,
        ),
        side: -2,
        block: true,
      }).range(0),
    );

    widgets.push(
      Decoration.widget({
        widget: new ArrayWidget(
          editor,
          `top:lua:${editor.currentPath()}`,
          async () =>
            await client.dispatchAppEventWithSources("hooks:renderTopWidgets"),
          "sb-lua-top-widget",
        ),
        side: -1,
        block: true,
      }).range(0),
    );

    widgets.push(
      Decoration.widget({
        widget: new ArrayWidget(
          editor,
          `bottom:lua:${editor.currentPath()}`,
          async () =>
            await client.dispatchAppEventWithSources(
              "hooks:renderBottomWidgets",
            ),
          "sb-lua-bottom-widget",
        ),
        side: 1,
        block: true,
      }).range(state.doc.length),
    );

    widgets.push(
      Decoration.widget({
        widget: new NavPageSlotWidget(
          editor,
          "page-bottom",
          `pageslot:bottom:${editor.currentPath()}`,
          slotsReady,
        ),
        side: 2,
        block: true,
      }).range(state.doc.length),
    );

    return Decoration.set(widgets);
  });
}
