import { EditorState } from "@codemirror/state";
import { expect, test, vi } from "vitest";
import { numberListifySelection, quoteSelection } from "./text.ts";

let state: EditorState;
vi.mock("@silverbulletmd/silverbullet/syscalls", () => ({
  editor: {
    getText: async () => state.sliceDoc(),
    getSelection: async () => state.selection.main,
    replaceRange: async (from: number, to: number, insert: string) => {
      state = state.update({ changes: { from, to, insert } }).state;
    },
  },
}));

async function numberListify(doc: string, head = doc.length, anchor = 0) {
  state = EditorState.create({ doc, selection: { anchor, head } });
  await numberListifySelection();
  return state.sliceDoc();
}

test("number listify leaves the final newline after Select All", async () => {
  expect(await numberListify("Milk\nEggs\nBread\n")).toBe(
    "1. Milk\n2. Eggs\n3. Bread\n",
  );
});

test("number listify skips an empty line at the selection boundary", async () => {
  expect(await numberListify("a\n\nb\n\nc", 5)).toBe("1. a\n\n2. b\n\nc");
});

test("number listify prefixes the next line without selecting its text", async () => {
  expect(await numberListify("a\nb", 2)).toBe("1. a\n2. b");
  expect(state.selection.main.to).toBe(8);
});

test("number listify keeps a cursor inside a word", async () => {
  expect(await numberListify("Milk", 2, 2)).toBe("1. Milk");
  expect(state.selection.main.head).toBe(5);
});

async function runQuote(doc: string, head = doc.length) {
  state = EditorState.create({ doc, selection: { anchor: 0, head } });
  await quoteSelection();
  return state.sliceDoc();
}

test("Quote Selection quotes every line", async () => {
  expect(await runQuote("First\n\nSecond")).toEqual("> First\n> \n> Second");
});

test("Quote Selection unquotes lines quoted with a trailing space", async () => {
  expect(await runQuote("> First\n> \n> Second")).toEqual("First\n\nSecond");
});

test("Quote Selection unquotes an empty quote line written as a bare >", async () => {
  expect(await runQuote("> First\n>\n> Second")).toEqual("First\n\nSecond");
  expect(await runQuote("> First\n>")).toEqual("First\n");
});

test("Quote Selection keeps nested quote markers when unquoting", async () => {
  expect(await runQuote("> First\n>> Nested")).toEqual("First\n>> Nested");
});

test("Quote Selection only removes a final > at a real line end", async () => {
  const to = "> First\n>".length;
  expect(await runQuote("> First\n>\nLast", to)).toEqual("First\n\nLast");
  expect(await runQuote("> First\n>> Nested", to)).toEqual("First\n>> Nested");
});
