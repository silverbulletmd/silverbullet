import { WidgetType } from "@codemirror/view";
import type { WidgetMeta } from "../../widget_cache.ts";
import { holdSize } from "./lua_widget.ts";

/**
 * Placeholder widget rendered while the client is still gathering the
 * state required to render real widgets (system ready, scripts loaded,
 * full index, page list). Shown in place of the raw widget source so
 * the editor doesn't flash unrendered code during boot.
 *
 * With `reserved`, the widget's size from an earlier session, it takes the
 * shape `LuaWidget` mounts in, so the text below stays put when the real
 * widget replaces it.
 */
export class LoadingWidget extends WidgetType {
  constructor(
    readonly block: boolean = false,
    readonly reserved?: WidgetMeta,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof LoadingWidget &&
      other.block === this.block &&
      other.reserved?.height === this.reserved?.height &&
      other.reserved?.block === this.reserved?.block &&
      other.reserved?.width === this.reserved?.width
    );
  }

  override toDOM(): HTMLElement {
    const wrapper = document.createElement("span");
    wrapper.className =
      "sb-loading-widget " +
      (this.block ? "sb-loading-widget-block" : "sb-loading-widget-inline");
    const spinner = document.createElement("span");
    spinner.className = "sb-loading-spinner";
    wrapper.appendChild(spinner);
    if (!this.reserved) return wrapper;
    const outer = document.createElement("span");
    outer.className = "sb-lua-wrapper";
    const inner = document.createElement("div");
    inner.className = this.reserved.block
      ? "sb-lua-directive-block"
      : "sb-lua-directive-inline";
    inner.appendChild(wrapper);
    outer.appendChild(inner);
    holdSize(inner, this.reserved);
    return outer;
  }

  override get estimatedHeight(): number {
    if (this.reserved) return this.reserved.height;
    return this.block ? 24 : -1;
  }
}
