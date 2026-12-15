import type { SyntaxNode } from "@lezer/common";
import { expect, test } from "vitest";
import { lezerToParseTree } from "./parse_tree.ts";
import { extendedMarkdownLanguage } from "./parser.ts";

const DOC = [
  "# Title",
  "",
  "Some text with <b>bold</b> and <br/> in it.",
  "",
  "| A | B |",
  "|---|---|",
  "| 1 <meta x='a'> | two |",
  "| three | <span>4</span> |",
  "",
  "<details>",
  "<summary>More</summary>",
  "Hidden",
  "</details>",
  "",
].join("\n");

function nodesNamed(names: readonly string[]): SyntaxNode[] {
  const tree = extendedMarkdownLanguage.parser.parse(DOC);
  const found: SyntaxNode[] = [];
  tree.iterate({
    enter: (node) => {
      if (names.includes(node.name)) found.push(node.node);
    },
  });
  return found;
}

test("a node's tree from its own text (textFrom) is the tree from the whole document", () => {
  const nodes = nodesNamed(["Paragraph", "Table", "TableCell", "HTMLBlock"]);
  expect(nodes.map((n) => n.name)).toEqual(
    expect.arrayContaining(["Paragraph", "Table", "TableCell", "HTMLBlock"]),
  );
  for (const node of nodes) {
    // At offset 0 and shifted: positions move by the offset either way
    for (const offset of [0, 10]) {
      const whole = lezerToParseTree(DOC, node, offset);
      const own = lezerToParseTree(
        DOC.slice(node.from, node.to),
        node,
        offset,
        node.from,
      );
      expect(own).toEqual(whole);
    }
  }
});
