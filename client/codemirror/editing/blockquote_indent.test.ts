import { indentUnit } from "@codemirror/language";
import { EditorSelection, EditorState } from "@codemirror/state";
import { expect, test } from "vitest";
import { indentMoreWithBlockquote } from "./blockquote_indent.ts";

function applyIndent(doc: string, anchor: number, head = anchor, spaces = 2) {
  let state = EditorState.create({
    doc,
    selection: EditorSelection.single(anchor, head),
    extensions: [indentUnit.of(" ".repeat(spaces))],
  });
  const handled = indentMoreWithBlockquote({
    state,
    dispatch: (tr) => {
      state = tr.state;
    },
  });
  return { handled, doc: state.doc.toString() };
}

test("indents unordered list item inside a blockquote after the quote marker", () => {
  const doc = "> My content\n> - list item\n> - ";
  const result = applyIndent(doc, doc.length);
  expect(result.handled).toBe(true);
  expect(result.doc).toBe("> My content\n> - list item\n>   - ");
});

test("indents nested blockquote list items after all quote markers", () => {
  const doc = "> > - nested item";
  const result = applyIndent(doc, doc.length);
  expect(result.handled).toBe(true);
  expect(result.doc).toBe("> >   - nested item");
});

test("indents ordered and task list items inside a blockquote", () => {
  expect(applyIndent("> 1. first", 10).doc).toBe(">   1. first");
  expect(applyIndent("> - [ ] task", 12).doc).toBe(">   - [ ] task");
});

test("indents multiple selected list items inside a blockquote", () => {
  const doc = "> - a\n> - b";
  const result = applyIndent(doc, 0, doc.length);
  expect(result.handled).toBe(true);
  expect(result.doc).toBe(">   - a\n>   - b");
});

test("falls back to standard indentMore for plain blockquote text", () => {
  const doc = "> My content";
  const result = applyIndent(doc, doc.length);
  expect(result.handled).toBe(true);
  expect(result.doc).toBe("  > My content");
});

test("falls back to standard indentMore for regular list items", () => {
  const doc = "- item";
  const result = applyIndent(doc, doc.length);
  expect(result.handled).toBe(true);
  expect(result.doc).toBe("  - item");
});
