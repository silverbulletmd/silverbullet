// @vitest-environment happy-dom
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { afterEach, expect, test } from "vitest";
import { nonLatinChordKeys } from "./layout_chords.ts";

let view: EditorView | undefined;
afterEach(() => view?.destroy());

function setup() {
  const ran: string[] = [];
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      extensions: [
        keymap.of([{ key: "Ctrl-q j", run: () => ran.push("journal") > 0 }]),
        nonLatinChordKeys(),
      ],
    }),
  });
  const press = (key: string, keyCode: number, ctrlKey = false) => {
    const event = new KeyboardEvent("keydown", {
      key,
      keyCode,
      ctrlKey,
      bubbles: true,
      cancelable: true,
    });
    view!.contentDOM.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { ran, press };
}

test("a Cyrillic layout completes a chord with an unmodified second key", () => {
  const { ran, press } = setup();
  press("й", 81, true); // Ctrl + physical Q
  expect(press("о", 74)).toBe(true); // physical J
  expect(ran).toEqual(["journal"]);
});

test("a non-Latin letter outside a chord is left to be typed", () => {
  const { ran, press } = setup();
  expect(press("о", 74)).toBe(false);
  expect(ran).toEqual([]);
});
