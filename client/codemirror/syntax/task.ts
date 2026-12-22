import {
  closeCompletion,
  completionStatus,
  startCompletion,
} from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { Decoration, type EditorView, WidgetType } from "@codemirror/view";
import type { NodeType } from "@lezer/common";
import { caretElement } from "../../../plug-api/ui/caret.tsx";
import { decoratorStateField, isCursorInRange } from "../util.ts";

/**
 * Widget to render checkbox for a task list item.
 */
export class CheckboxWidget extends WidgetType {
  private dom?: HTMLElement;

  constructor(
    public checked: boolean,
    // Read-only pages show the checkbox, but it can't be toggled
    readonly disabled: boolean,
    readonly fallbackPos: number,
    readonly clickCallback: (pos: number) => void,
    readonly getView: () => EditorView | null,
  ) {
    super();
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement("span");
    wrap.classList.add("sb-checkbox");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = this.checked;
    wrap.appendChild(checkbox);
    this.dom = wrap;
    if (this.disabled) {
      checkbox.disabled = true;
      return wrap;
    }
    checkbox.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
    });
    // The whole wrapper is the click target (it shows a pointer cursor), but
    // only a left-button press that started on it counts, so releasing a
    // text selection or a right-click over it does not toggle the task.
    let pressed = false;
    wrap.addEventListener("mousedown", (e) => {
      pressed = e.button === 0;
    });
    wrap.addEventListener("mouseleave", () => {
      pressed = false;
    });
    wrap.addEventListener("mouseup", (e) => {
      const isClick = pressed && e.button === 0;
      pressed = false;
      if (!isClick) return;
      e.stopPropagation();
      // Resolve at click time: edits may have moved the decoration.
      let pos = this.fallbackPos;
      const view = this.getView();
      if (view && this.dom) {
        try {
          const domPos = view.posAtDOM(this.dom, 0);
          pos = domPos + 1;
        } catch {
          // Use fallback
        }
      }
      this.clickCallback(pos);
    });
    let touchCount = 0;
    wrap.addEventListener("touchmove", () => {
      touchCount++;
    });
    wrap.addEventListener("touchend", (e) => {
      if (touchCount === 0) {
        e.stopPropagation();
        e.preventDefault();
        let pos = this.fallbackPos;
        const view = this.getView();
        if (view && this.dom) {
          try {
            pos = view.posAtDOM(this.dom, 0) + 1;
          } catch {
            // use fallback
          }
        }
        this.clickCallback(pos);
      }
      touchCount = 0;
    });
    return wrap;
  }
}

/**
 * Tiny widget placed right after an extended task's `]`.
 * Click places cursor inside `[...]` and triggers autocomplete.
 */
class TaskDropdownWidget extends WidgetType {
  constructor(
    // Absolute position of the `[` (start of state content inside brackets)
    readonly stateFrom: number,
    // Absolute position of the `]` (end of TaskState node)
    readonly stateTo: number,
    readonly getView: () => EditorView | null,
  ) {
    super();
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "sb-task-dropdown sb-caret-inline";
    span.append(caretElement(true));
    span.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    span.addEventListener("click", (e) => {
      e.stopPropagation();
      const view = this.getView();
      if (!view) return;
      if (completionStatus(view.state)) {
        closeCompletion(view);
        return;
      }
      // Resolve at click time: edits may have moved the decoration
      let cursorPos = this.stateTo - 1;
      try {
        cursorPos = view.posAtDOM(span) - 1;
      } catch {
        // Use the position it was built at
      }
      view.dispatch({
        selection: { anchor: cursorPos },
      });
      view.focus();
      startCompletion(view);
    });
    return span;
  }

  eq(other: TaskDropdownWidget): boolean {
    return this.stateFrom === other.stateFrom && this.stateTo === other.stateTo;
  }
}

/**
 * Whether a task state (`[ ]`, `[x]`, `[TODO]`, with its brackets) is a
 * plain checkbox. Any other state is a custom one, shown with a dropdown caret.
 */
export function isCheckboxState(taskState: string): boolean {
  return taskState === "[ ]" || taskState === "[x]" || taskState === "[X]";
}

export function taskListPlugin({
  onCheckboxClick,
  getView,
  doneStates,
}: {
  onCheckboxClick: (pos: number) => void;
  getView: () => EditorView | null;
  doneStates?: Set<string>;
}) {
  return decoratorStateField((state: EditorState, _tr, range) => {
    const widgets: any[] = [];
    syntaxTree(state).iterate({
      from: range?.from,
      to: range?.to,
      enter({ type, from, to, node }) {
        if (type.name !== "Task") return;
        // true/false if this is a checkbox, undefined when it's a custom-status task
        let checkboxStatus: boolean | undefined;
        let taskStateEnd = -1;

        node.toTree().iterate({
          enter: (ref) => iterateInner(ref.type, ref.from, ref.to),
        });

        if (checkboxStatus === true) {
          let strikeFrom = taskStateEnd !== -1 ? taskStateEnd : from;
          while (
            strikeFrom < to &&
            " \t".includes(state.sliceDoc(strikeFrom, strikeFrom + 1))
          ) {
            strikeFrom++;
          }
          if (strikeFrom < to) {
            widgets.push(
              Decoration.mark({
                tagName: "span",
                class: "cm-task-checked",
              }).range(strikeFrom, to),
            );
          }
        }

        function iterateInner(type: NodeType, nfrom: number, nto: number) {
          if (type.name !== "TaskState") return;
          taskStateEnd = from + nto;
          const checkbox = state.sliceDoc(from + nfrom, from + nto);
          if (isCheckboxState(checkbox)) {
            checkboxStatus = checkbox !== "[ ]";
          }
          if (checkboxStatus === undefined) {
            const stateText = checkbox.slice(1, -1);
            if (doneStates?.has(stateText)) {
              checkboxStatus = true;
            }
            widgets.push(
              Decoration.mark({
                attributes: { "data-task-state": stateText },
              }).range(from + nfrom + 1, from + nto - 1),
            );
            const absTo = from + nto;
            widgets.push(
              Decoration.widget({
                widget: new TaskDropdownWidget(from + nfrom, absTo, getView),
                side: 1,
              }).range(absTo),
            );
            return;
          }
          if (isCursorInRange(state, [from + nfrom, from + nto])) return;
          const dec = Decoration.replace({
            widget: new CheckboxWidget(
              checkboxStatus,
              state.readOnly,
              from + nfrom + 1,
              onCheckboxClick,
              getView,
            ),
          });
          widgets.push(dec.range(from + nfrom, from + nto));
        }
      },
    });
    return Decoration.set(widgets, true);
  }, {});
}
