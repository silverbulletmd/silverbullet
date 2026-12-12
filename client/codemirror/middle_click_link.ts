import { EditorView } from "@codemirror/view";

function linkAt(event: MouseEvent): HTMLAnchorElement | null {
  if (!(event.target instanceof Element)) return null;
  return event.target.closest<HTMLAnchorElement>(".cm-content a[href]");
}

/**
 * Middle-clicking a link in the editor opens it, like it does for wiki links,
 * instead of moving the cursor into the link text and, on Linux, pasting the
 * primary selection there (#1089). Middle-clicks anywhere else, and with Alt
 * held (which also keeps a left-click from following a link), keep their
 * native behavior.
 */
export function middleClickLinks(open: (pos: number) => void) {
  // The link the middle button went down on, until the next press.
  let pressed: HTMLAnchorElement | null = null;
  return EditorView.domEventHandlers({
    mousedown(event) {
      pressed = event.button === 1 && !event.altKey ? linkAt(event) : null;
      if (!pressed) return false;
      // Keeps the cursor where it is and stops autoscroll.
      event.preventDefault();
      return true;
    },
    mouseup(event, view) {
      if (event.button !== 1 || !pressed) return false;
      // Chromium pastes the primary selection on an uncanceled mouseup, also
      // when the button is released away from the link.
      event.preventDefault();
      if (linkAt(event) === pressed) open(view.posAtDOM(pressed));
      return true;
    },
    auxclick(event) {
      if (event.button !== 1 || !pressed) return false;
      // Firefox pastes the primary selection on an uncanceled auxclick.
      event.preventDefault();
      return true;
    },
  });
}
