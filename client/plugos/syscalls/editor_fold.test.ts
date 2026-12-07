import { codeFolding, foldedRanges, syntaxTree } from "@codemirror/language";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { expect, test } from "vitest";
import type { Client } from "../../client.ts";
import { buildExtendedMarkdownLanguage } from "../../markdown_parser/parser.ts";
import { System } from "../system.ts";
import { editorSyscalls } from "./editor.ts";

const doc = `- parent\n${"  - child item with some text\n".repeat(300)}- sibling\n`;
const lastChildEnd = doc.indexOf("\n- sibling");

// Just enough of an EditorView for the fold commands
function fakeView() {
  let state = EditorState.create({
    doc,
    extensions: [buildExtendedMarkdownLanguage(), codeFolding()],
  });
  return {
    get state() {
      return state;
    },
    dispatch(spec: TransactionSpec) {
      state = state.update(spec).state;
    },
    lineBlockAt(pos: number) {
      return state.doc.lineAt(pos);
    },
    get viewportLineBlocks() {
      return [state.doc.lineAt(0)];
    },
    dom: { querySelector: () => null },
  };
}

for (const name of ["editor.fold", "editor.toggleFold", "editor.foldAll"]) {
  test(`${name} folds the whole block before parsing has finished`, async () => {
    const view = fakeView();
    const client = {
      editorView: view as unknown as EditorView,
    } as unknown as Client;
    const system = new System();
    system.registerSyscalls([], editorSyscalls(client));
    expect(syntaxTree(view.state).length).toBeLessThan(doc.length);

    await system.localSyscall(name, []);

    const ends: number[] = [];
    foldedRanges(view.state).between(0, doc.length, (_from, to) => {
      ends.push(to);
    });
    expect(Math.max(...ends)).toBe(lastChildEnd);
  });
}
