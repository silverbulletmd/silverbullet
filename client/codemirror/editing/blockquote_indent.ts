import { indentMore } from "@codemirror/commands";
import { getIndentUnit } from "@codemirror/language";
import type { ChangeSpec, StateCommand } from "@codemirror/state";

// Matches a line that starts with one or more blockquote markers (`>`) followed
// by a Markdown list marker (unordered, ordered, or task list item).
const BLOCKQUOTE_LIST_RE = /^((?:\s*>\s?)+)(\s*(?:[-*+]|\d+[.)])(?:\s|$).*)$/;

/**
 * Indents Markdown list items inside blockquotes after the quote prefix (`> `)
 * rather than before it, falling back to CodeMirror's `indentMore` otherwise.
 */
export const indentMoreWithBlockquote: StateCommand = (target) => {
  const { state, dispatch } = target;
  const lineStarts = new Set<number>();
  const matched: { pos: number }[] = [];

  for (const range of state.selection.ranges) {
    const startLine = state.doc.lineAt(range.from);
    const endLine =
      range.empty || range.to === startLine.from
        ? startLine
        : state.doc.lineAt(range.to > range.from ? range.to - 1 : range.to);
    for (let n = startLine.number; n <= endLine.number; n++) {
      const line = state.doc.line(n);
      if (lineStarts.has(line.from)) continue;
      lineStarts.add(line.from);
      const match = BLOCKQUOTE_LIST_RE.exec(line.text);
      if (match) {
        matched.push({ pos: line.from + match[1].length });
      }
    }
  }

  if (matched.length === 0 || matched.length !== lineStarts.size) {
    return indentMore(target);
  }

  const unit = " ".repeat(getIndentUnit(state));
  const changes: ChangeSpec[] = matched.map(({ pos }) => ({
    from: pos,
    insert: unit,
  }));
  dispatch(
    state.update({ changes, scrollIntoView: true, userEvent: "indent" }),
  );
  return true;
};
