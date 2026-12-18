import { expect, test } from "vitest";
import {
  collectNodesOfType,
  renderToText,
} from "@silverbulletmd/silverbullet/lib/tree";
import { parseMarkdown } from "./parser.ts";

test("keeps table cells after an unmatched bracket in inline code", () => {
  const tree = parseMarkdown(
    "| key | value |\n| - | - |\n| `ESC[H` | moves cursor to home position (0, 0) |\n| some key | some value |",
  );
  const rows = collectNodesOfType(tree, "TableRow");
  expect(
    rows.map((row) => collectNodesOfType(row, "TableCell").map(renderToText)),
  ).toEqual([
    ["`ESC[H`", "moves cursor to home position (0, 0)"],
    ["some key", "some value"],
  ]);
  expect(collectNodesOfType(rows[0], "InlineCode")).toHaveLength(1);
});

test("counts header cells with a multi-backtick code span", () => {
  const tree = parseMarkdown("| ``ESC[`H`` | action |\n| - | - |\n| A | B |");
  const [header] = collectNodesOfType(tree, "TableHeader");
  expect(header).toBeDefined();
  expect(collectNodesOfType(header, "TableCell").map(renderToText)).toEqual([
    "``ESC[`H``",
    "action",
  ]);
  expect(collectNodesOfType(header, "InlineCode")).toHaveLength(1);
});

test("requires literal pipes in code spans to be escaped", () => {
  const tree = parseMarkdown(
    [
      "| A | B | C |",
      "| - | - | - |",
      "| `a|b` | value |",
      "| `a\\|b` | value | last |",
    ].join("\n"),
  );
  const rows = collectNodesOfType(tree, "TableRow");
  expect(
    rows.map((row) => collectNodesOfType(row, "TableCell").map(renderToText)),
  ).toEqual([
    ["`a", "b`", "value"],
    ["`a\\|b`", "value", "last"],
  ]);
});
