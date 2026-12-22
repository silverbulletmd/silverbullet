import { type Path, parseToRef } from "@silverbulletmd/silverbullet/lib/ref";
import {
  isLocalURL,
  resolveMarkdownLink,
} from "@silverbulletmd/silverbullet/lib/resolve";
import {
  resolveTransclusionUrl,
  type Transclusion,
} from "@silverbulletmd/silverbullet/lib/transclusion";
import { identityId } from "../../../plugs/index/identity_id.ts";
import type { Client } from "../../client.ts";
import type { ClientCore } from "../../client_core.ts";
import { aliasIndex } from "../../lib/page_meta.ts";
import { revealSource } from "../util.ts";

/**
 * Gives widget renderers the same wiki-link resolution the editor's own link
 * renderer uses, so an `![[embed]]` inside a rendered widget finds its file
 * the way a `[[link]]` would.
 */
export function buildResolveTransclusion(
  client: ClientCore,
): (t: Transclusion, fromPage?: string) => void {
  return (t, fromPage) =>
    resolveTransclusionUrl(
      t,
      (fromPage ? `${fromPage}.md` : client.currentPath()) as Path,
      client.clientSystem.allKnownFiles,
      aliasIndex(client.allPages()),
    );
}

export function buildTranslateUrls(
  client: ClientCore,
): (url: string) => string {
  return (url: string) => {
    if (isLocalURL(url)) {
      return resolveMarkdownLink(client.currentName(), decodeURI(url));
    }
    return url;
  };
}

export function moveCursorToWidgetStart(
  client: Client,
  widgetDom: HTMLElement,
  widgetText?: string,
) {
  const view = client.editorView;
  const pos = view.posAtDOM(widgetDom, 0);

  let anchor = pos;
  let end = view.state.doc.lineAt(pos).to;
  if (widgetText) {
    // The widget decoration may be placed at the end of the source range
    // (node.to). Search near posAtDOM for the actual text to find its start.
    const searchFrom = Math.max(0, pos - widgetText.length);
    const region = view.state.sliceDoc(searchFrom, pos + widgetText.length);
    const idx = region.lastIndexOf(widgetText);
    if (idx !== -1) {
      anchor = searchFrom + idx;
      end = anchor + widgetText.length;
    }
  }

  // Without the widget text, its source is taken to be the rest of the line
  revealSource(view, { anchor }, { from: anchor, to: end });
  client.focus();
}

/**
 * Click targets `attachWidgetEventHandlers` handles by delegation. Nested
 * widgets that isolate their clicks must still let these through.
 */
export const DELEGATED_CLICK_TARGETS = {
  link: "a[data-ref]",
  mention: "[data-mention-name]",
  command: "button[data-onclick]",
  task: "span[data-external-task-ref]",
} as const;

export function attachWidgetEventHandlers(
  div: HTMLElement,
  client: Client,
  widgetText?: string,
): void {
  // Delegated from `div` rather than bound to each link, button and task:
  // rendered content can be a cached element that outlives this widget, and
  // listeners on it would keep the widget alive and pile up on every remount.
  if (!div.dataset.handlersAttached) {
    div.dataset.handlersAttached = "true";
    const within = (e: Event, selector: string): HTMLElement | null => {
      const el =
        e.target instanceof Element
          ? e.target.closest<HTMLElement>(selector)
          : null;
      return el && div.contains(el) ? el : null;
    };

    // Nested views and widgets stop bubbling mouse events. Claim source
    // editing before their handlers can swallow Alt-click or activate a link.
    if (widgetText) {
      div.addEventListener(
        "mousedown",
        (e) => {
          if (!e.altKey) return;
          e.preventDefault();
          e.stopPropagation();
          moveCursorToWidgetStart(client, div, widgetText);
        },
        true,
      );
      div.addEventListener(
        "click",
        (e) => {
          if (!e.altKey) return;
          e.preventDefault();
          e.stopPropagation();
        },
        true,
      );
    }

    div.addEventListener("mousedown", (e) => {
      if (
        !e.altKey &&
        within(
          e,
          "span[data-external-task-ref] span.sb-task-state[data-task-state]",
        )
      ) {
        // Keep CodeMirror from moving the selection to the widget source
        e.preventDefault();
      }
      // Prevent CodeMirror's parent handler from moving the selection.
      e.stopPropagation();
    });

    div.addEventListener("mouseup", (e) => {
      e.stopPropagation();
    });

    div.addEventListener("click", (e) => {
      // Ctrl/meta-click navigates in a new window: we can't rely on the
      // browser's native "open in new tab" for the anchor's href, because
      // inside the desktop app's webview that just navigates in place.
      const link = within(e, DELEGATED_CLICK_TARGETS.link);
      if (link) {
        e.preventDefault();
        e.stopPropagation();
        void client.navigate(
          parseToRef(link.dataset.ref!),
          false,
          e.ctrlKey || e.metaKey,
        );
        return;
      }

      // Like a mention in the editor: open the Mention Inbox on that
      // recipient, leaving focus where it is.
      const mention = within(e, DELEGATED_CLICK_TARGETS.mention);
      if (mention) {
        e.preventDefault();
        e.stopPropagation();
        void client.openNavigatorView("inbox", {
          dropdown: identityId(mention.dataset.mentionName!),
          focus: false,
        });
        return;
      }

      const button = within(e, DELEGATED_CLICK_TARGETS.command);
      if (button) {
        const parsedOnclick = JSON.parse(button.dataset.onclick!);
        if (parsedOnclick[0] === "command") {
          e.preventDefault();
          e.stopPropagation();
          console.info(
            "Command link clicked in widget, running",
            parsedOnclick,
          );
          client
            .runCommandByName(parsedOnclick[1], parsedOnclick[2])
            .catch(console.error);
        }
        return;
      }

      const task = within(e, DELEGATED_CLICK_TARGETS.task);
      if (!task) return;
      if (within(e, "input[type=checkbox]")) {
        e.stopPropagation();
        return;
      }
      const taskStateSpan = within(e, "span.sb-task-state[data-task-state]");
      // Alt+Click is for cursor positioning
      if (!taskStateSpan || e.altKey) return;
      e.stopPropagation();
      const taskRef = task.dataset.externalTaskRef;
      const oldState = taskStateSpan.dataset.taskState;
      console.log("Cycling extended task", taskRef, oldState);
      client.clientSystem
        .localSyscall("system.invokeFunction", [
          "index.cycleTaskStateByRef",
          taskRef,
          oldState,
        ])
        .then((newState: string) => {
          taskStateSpan.dataset.taskState = newState;
          taskStateSpan.textContent = newState;
        })
        .catch(console.error);
    });

    div.addEventListener("change", (e) => {
      const task = within(e, DELEGATED_CLICK_TARGETS.task);
      const input = within(e, "input[type=checkbox]");
      if (!task || !input) return;
      e.stopPropagation();
      const taskRef = task.dataset.externalTaskRef;
      const oldState = input.dataset.state;
      const newState = oldState === " " ? "x" : " ";
      input.dataset.state = newState;
      console.log("Toggling task", taskRef);
      client.clientSystem
        .localSyscall("system.invokeFunction", [
          "index.updateTaskState",
          taskRef,
          oldState,
          newState,
        ])
        .catch(console.error);
    });
  }

  div
    .querySelectorAll<HTMLElement>(
      "span[data-external-task-ref] span.sb-task-state[data-task-state]",
    )
    .forEach((el) => {
      el.style.cursor = "pointer";
    });

  // Only markdown-rendered task boxes; DOM-built widget inputs stay live
  div.querySelectorAll("input[type=checkbox][data-state]").forEach((cb) => {
    if (!cb.closest("span[data-external-task-ref]")) {
      cb.setAttribute("disabled", "disabled");
    }
  });
}
