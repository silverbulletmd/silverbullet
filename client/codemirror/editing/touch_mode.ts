import { Compartment } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Client } from "../../client.ts";
import {
  SOFT_KEYBOARD_INSET,
  subscribeKeyboardViewport,
} from "../../lib/keyboard_viewport.ts";

export const touchEditing = new Compartment();

export function toggleTouchMode(client: Client, pos?: number) {
  const view = client.editorView;
  if (view.state.readOnly || touchEditing.get(view.state) === undefined) return;
  const browse = view.state.facet(EditorView.editable);
  if (browse) {
    view.contentDOM.blur();
    // Safari can finish selecting the tapped word after touchend and blur.
    setTimeout(() => {
      const selection = document.getSelection();
      if (
        !view.state.facet(EditorView.editable) &&
        selection &&
        view.contentDOM.contains(selection.anchorNode)
      )
        selection.removeAllRanges();
    }, 250);
  }
  view.dispatch({
    effects: touchEditing.reconfigure(EditorView.editable.of(!browse)),
    selection: pos !== undefined ? { anchor: pos } : undefined,
    scrollIntoView: !browse,
  });
  client.ui.viewDispatch({
    type: "set-ui-option",
    key: "browseMode",
    value: browse,
  });
  // WebKit requires focus within the original gesture to open the keyboard.
  if (!browse) view.focus();
}

export function installTouchMode(client: Client) {
  const view = client.editorView;
  const content = view.contentDOM;
  type Tap = { x: number; y: number; time: number };
  let start: Tap | undefined;
  let previous: Tap | undefined;
  content.addEventListener(
    "touchstart",
    (event) => {
      const target = event.target;
      if (
        event.touches.length !== 1 ||
        !(target instanceof Element) ||
        !target.closest(".cm-line") ||
        target
          .closest(
            'a,button,input,textarea,select,[role="button"],[contenteditable="false"]',
          )
          ?.closest(".cm-line")
      ) {
        start = previous = undefined;
        return;
      }
      const touch = event.touches[0];
      start = { x: touch.clientX, y: touch.clientY, time: event.timeStamp };
      if (
        previous &&
        start.time - previous.time <= 350 &&
        Math.hypot(start.x - previous.x, start.y - previous.y) <= 28 &&
        !view.state.readOnly
      ) {
        // iOS starts word selection before the second touch ends.
        event.preventDefault();
      } else {
        previous = undefined;
      }
    },
    { passive: false },
  );
  content.addEventListener(
    "touchend",
    (event) => {
      const tap = start;
      const last = previous;
      start = previous = undefined;
      const touch = event.changedTouches[0];
      if (
        !tap ||
        view.state.readOnly ||
        event.timeStamp - tap.time > 300 ||
        Math.hypot(tap.x - touch.clientX, tap.y - touch.clientY) > 10
      )
        return;
      if (!last) {
        previous = tap;
        return;
      }
      const pos = view.posAtCoords(tap);
      if (pos === null) return;
      event.preventDefault();
      event.stopPropagation();
      toggleTouchMode(client, pos);
    },
    { passive: false },
  );

  // Only a keyboard that opened and closed with editor focus counts. Focus
  // transfers to a prompt or another control must leave editing enabled.
  let editorKeyboard = false;
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!content.contains(event.target as Node)) editorKeyboard = false;
    },
    true,
  );
  document.addEventListener("focusin", (event) => {
    if (event.target !== content) editorKeyboard = false;
  });
  subscribeKeyboardViewport(({ keyboardInset }) => {
    const visible = keyboardInset > SOFT_KEYBOARD_INSET;
    if (
      editorKeyboard &&
      !visible &&
      (view.hasFocus || document.activeElement === document.body) &&
      view.state.facet(EditorView.editable) &&
      document.hasFocus() &&
      (visualViewport?.scale ?? 1) === 1
    ) {
      toggleTouchMode(client);
    }
    editorKeyboard = visible && view.hasFocus;
  });
}
