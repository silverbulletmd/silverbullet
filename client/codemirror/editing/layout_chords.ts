import { type Extension, Prec } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";

/**
 * CodeMirror only falls back to the physical key of a non-Latin layout when a
 * modifier is held, so the unmodified second stroke of a chord such as
 * `Mod-. l` never matches. Retry such a key as its Latin letter: only a pending
 * chord claims it, otherwise it is typed as usual.
 */
export function nonLatinChordKeys(): Extension {
  return Prec.highest(
    EditorView.domEventHandlers({
      keydown(event, view) {
        if (
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          event.shiftKey ||
          event.keyCode < 65 ||
          event.keyCode > 90 ||
          [...event.key].length !== 1 ||
          /\p{Script=Latin}/u.test(event.key)
        ) {
          return false;
        }
        const latin = new KeyboardEvent("keydown", {
          key: String.fromCharCode(event.keyCode).toLowerCase(),
          keyCode: event.keyCode,
        });
        return runScopeHandlers(view, latin, "editor");
      },
    }),
  );
}
