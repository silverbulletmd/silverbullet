import { describe, expect, test } from "vitest";
import { parseMarkdown } from "../../client/markdown_parser/parser.ts";
import {
  indent,
  moveDown,
  moveListItemToGap,
  moveUp,
  type OutlineOp,
  type OutlineResult,
  outdent,
} from "./outline_ops.ts";

const CURSOR = "|^|";

function applyOp(
  op: (
    text: string,
    tree: ReturnType<typeof parseMarkdown>,
    cursor: number,
  ) => OutlineResult,
  input: string,
): string {
  const pos = input.indexOf(CURSOR);
  const clean = input.slice(0, pos) + input.slice(pos + CURSOR.length);
  const tree = parseMarkdown(clean);
  const result = op(clean, tree, pos);
  if (result === null || result === "blocked") {
    return input; // no-op returns unchanged
  }
  return (
    result.text.slice(0, result.from) + CURSOR + result.text.slice(result.from)
  );
}

describe("Bullet list move up/down", () => {
  test("swap two flat bullets", () => {
    expect(
      applyOp(
        moveUp,
        `- first
- sec|^|ond
`,
      ),
    ).toEqual(`- sec|^|ond
- first
`);
    expect(
      applyOp(
        moveDown,
        `- fir|^|st
- second
`,
      ),
    ).toEqual(`- second
- fir|^|st
`);
  });

  test("move up last item at end of file", () => {
    expect(
      applyOp(
        moveUp,
        `- alpha
- beta|^|`,
      ),
    ).toEqual(`- beta|^|
- alpha`);
  });

  test("boundary bullet is no-op", () => {
    const upInput = `- fir|^|st
- second
`;
    expect(applyOp(moveUp, upInput)).toEqual(upInput);
    const downInput = `- first
- sec|^|ond
`;
    expect(applyOp(moveDown, downInput)).toEqual(downInput);
  });

  test("item with children moves as unit", () => {
    expect(
      applyOp(
        moveUp,
        `- first
- sec|^|ond
  - child
`,
      ),
    ).toEqual(`- sec|^|ond
  - child
- first
`);
    expect(
      applyOp(
        moveDown,
        `- fir|^|st
  - child
- second
`,
      ),
    ).toEqual(`- second
- fir|^|st
  - child
`);
  });

  test("nested child: boundary no-op and swap", () => {
    const upBoundary = `- parent
  - child |^|one
  - child two
`;
    expect(applyOp(moveUp, upBoundary)).toEqual(upBoundary);
    const downBoundary = `- parent
  - child one
  - child |^|two
`;
    expect(applyOp(moveDown, downBoundary)).toEqual(downBoundary);

    expect(
      applyOp(
        moveUp,
        `- parent
  - child one
  - child |^|two
`,
      ),
    ).toEqual(`- parent
  - child |^|two
  - child one
`);
    expect(
      applyOp(
        moveDown,
        `- parent
  - child |^|one
  - child two
`,
      ),
    ).toEqual(`- parent
  - child two
  - child |^|one
`);
  });
});

describe("Bullet list indent/outdent", () => {
  test("indent then outdent flat bullet", () => {
    const flat = `- first
- sec|^|ond
`;
    const nested = `- first
  - sec|^|ond
`;
    expect(applyOp(indent, flat)).toEqual(nested);
    expect(applyOp(outdent, nested)).toEqual(flat);
  });

  test("boundary no-ops", () => {
    const input = `- fir|^|st
- second
`;
    expect(applyOp(indent, input)).toEqual(input);
    expect(applyOp(outdent, input)).toEqual(input);
  });

  test("with children", () => {
    const flat = `- first
- sec|^|ond
  - child
`;
    const nested = `- first
  - sec|^|ond
    - child
`;
    expect(applyOp(indent, flat)).toEqual(nested);
    expect(applyOp(outdent, nested)).toEqual(flat);
  });

  test("already nested item indents further", () => {
    expect(
      applyOp(
        indent,
        `- first
  - sec|^|ond
`,
      ),
    ).toEqual(`- first
    - sec|^|ond
`);
  });

  test("deeply nested item outdents one level", () => {
    expect(
      applyOp(
        outdent,
        `- first
  - second
    - th|^|ird
`,
      ),
    ).toEqual(`- first
  - second
  - th|^|ird
`);
  });

  // Issue #2107: a cursor after the last character (no trailing newline)
  // must indent and outdent the same item as a cursor inside that line.
  test("last item at end of file", () => {
    const flat = `- first
- second|^|`;
    const nested = `- first
  - second|^|`;
    expect(applyOp(indent, flat)).toEqual(nested);
    expect(applyOp(outdent, nested)).toEqual(flat);
  });

  test("nested item at end of file", () => {
    const shallow = `- first
  - second|^|`;
    const deep = `- first
    - second|^|`;
    expect(applyOp(indent, shallow)).toEqual(deep);
    expect(applyOp(outdent, deep)).toEqual(shallow);
  });

  test("multi-line item at end of file", () => {
    const flat = `- first
- second
  continuation|^|`;
    const nested = `- first
  - second
    continuation|^|`;
    expect(applyOp(indent, flat)).toEqual(nested);
    expect(applyOp(moveUp, flat)).toEqual(`- second
  continuation|^|
- first`);
  });

  test("first item at end of file is blocked rather than unrecognized", () => {
    const input = `- only|^|`;
    const pos = input.indexOf(CURSOR);
    const clean = input.slice(0, pos) + input.slice(pos + CURSOR.length);
    expect(indent(clean, parseMarkdown(clean), pos)).toEqual("blocked");
    expect(outdent(clean, parseMarkdown(clean), pos)).toEqual("blocked");
  });
});

// Bullet Lists: Mixed markers (issue #1936)
// CommonMark splits runs of list items into separate BulletLists whenever the
// marker character changes. The outline operations should still treat such a
// run as a single logical list.
describe("Bullet list mixed markers", () => {
  test("move up across marker change (- then *)", () => {
    expect(
      applyOp(
        moveUp,
        `- first
* sec|^|ond
`,
      ),
    ).toEqual(`* sec|^|ond
- first
`);
  });

  test("move down across marker change (* then -)", () => {
    expect(
      applyOp(
        moveDown,
        `* fir|^|st
- second
`,
      ),
    ).toEqual(`- second
* fir|^|st
`);
  });

  test("move through a run of three different markers", () => {
    expect(
      applyOp(
        moveUp,
        `- first
* second
+ thi|^|rd
`,
      ),
    ).toEqual(`- first
+ thi|^|rd
* second
`);
    expect(
      applyOp(
        moveDown,
        `- fir|^|st
* second
+ third
`,
      ),
    ).toEqual(`* second
- fir|^|st
+ third
`);
  });

  test("boundary no-ops across mixed markers", () => {
    const upInput = `- fir|^|st
* second
- third
`;
    expect(applyOp(moveUp, upInput)).toEqual(upInput);
    const downInput = `- first
* second
- thi|^|rd
`;
    expect(applyOp(moveDown, downInput)).toEqual(downInput);
  });

  test("item with children moves as unit across markers", () => {
    expect(
      applyOp(
        moveUp,
        `- first
* sec|^|ond
  - child
`,
      ),
    ).toEqual(`* sec|^|ond
  - child
- first
`);
  });

  test("mixed markers still move normally within same marker run", () => {
    expect(
      applyOp(
        moveUp,
        `- first
- second
* thi|^|rd
* fourth
`,
      ),
    ).toEqual(`- first
* thi|^|rd
- second
* fourth
`);
  });

  test("indent item that is first of its marker run but has preceding sibling", () => {
    expect(
      applyOp(
        indent,
        `- first
* sec|^|ond
`,
      ),
    ).toEqual(`- first
  * sec|^|ond
`);
  });

  test("outdent item across mixed markers", () => {
    expect(
      applyOp(
        outdent,
        `- first
  * sec|^|ond
`,
      ),
    ).toEqual(`- first
* sec|^|ond
`);
  });

  test("true first item across mixed markers cannot indent", () => {
    const input = `- fir|^|st
* second
`;
    expect(applyOp(indent, input)).toEqual(input);
  });

  test("mixed markers inside a nested list", () => {
    expect(
      applyOp(
        moveUp,
        `- parent
  - child one
  * child |^|two
`,
      ),
    ).toEqual(`- parent
  * child |^|two
  - child one
`);
  });

  test("adjacent ordered list does not merge with bullet list", () => {
    // An OrderedList sibling breaks the bullet-list run — the cursor item is
    // alone in its BulletList so it must not move across the OrderedList.
    const input = `1. one
* tw|^|o
1. three
`;
    expect(applyOp(moveUp, input)).toEqual(input);
    expect(applyOp(moveDown, input)).toEqual(input);
  });
});

describe("Heading move up/down", () => {
  test("swap two h2 sections", () => {
    expect(
      applyOp(
        moveUp,
        `## First
Content one
## Sec|^|ond
Content two
`,
      ),
    ).toEqual(`## Sec|^|ond
Content two
## First
Content one
`);
    expect(
      applyOp(
        moveDown,
        `## Fir|^|st
Content one
## Second
Content two
`,
      ),
    ).toEqual(`## Second
Content two
## Fir|^|st
Content one
`);
  });

  test("boundary heading is no-op", () => {
    const upInput = `## Fir|^|st
Content
## Second
`;
    expect(applyOp(moveUp, upInput)).toEqual(upInput);
    const downInput = `## First
## Sec|^|ond
`;
    expect(applyOp(moveDown, downInput)).toEqual(downInput);
  });

  test("h2 with sub-headings moves entire section", () => {
    expect(
      applyOp(
        moveUp,
        `## First
### Sub one
## Sec|^|ond
### Sub two
`,
      ),
    ).toEqual(`## Sec|^|ond
### Sub two
## First
### Sub one
`);
    expect(
      applyOp(
        moveDown,
        `## Fir|^|st
### Sub one
## Second
### Sub two
`,
      ),
    ).toEqual(`## Second
### Sub two
## Fir|^|st
### Sub one
`);
  });

  test("h3 swaps only within parent h2 scope", () => {
    expect(
      applyOp(
        moveUp,
        `## Parent
### Sub one
### Sub |^|two
`,
      ),
    ).toEqual(`## Parent
### Sub |^|two
### Sub one
`);
  });

  test("no trailing newline preserves content", () => {
    expect(
      applyOp(
        moveUp,
        `## First
Body
## Sec|^|ond
End`,
      ),
    ).toEqual(`## Sec|^|ond
End
## First
Body`);
    expect(
      applyOp(
        moveDown,
        `## Fir|^|st
Body
## Second
End`,
      ),
    ).toEqual(`## Second
End
## Fir|^|st
Body`);
  });

  test("no trailing newline, first has no body", () => {
    expect(
      applyOp(
        moveDown,
        `## |^|A
## B
Body`,
      ),
    ).toEqual(`## B
Body
## |^|A`);
  });

  test("roundtrip: move down then up returns to original", () => {
    const original = `## First
Body 1a
Body 1b
## Second
Body 2a
`;
    const after = moveDown(original, parseMarkdown(original), 4);
    if (after === null || after === "blocked") {
      throw new Error(`moveDown returned ${after}`);
    }
    const back = moveUp(after.text, parseMarkdown(after.text), after.from);
    if (back === null || back === "blocked") {
      throw new Error(`moveUp returned ${back}`);
    }
    expect(back.text).toEqual(original);
  });
});

describe("Heading indent/outdent", () => {
  test("basic", () => {
    const h2 = `## He|^|ading
`;
    const h3 = `### He|^|ading
`;
    expect(applyOp(indent, h2)).toEqual(h3);
    expect(applyOp(outdent, h3)).toEqual(h2);
  });

  test("level limit no-ops", () => {
    const h6 = `###### He|^|ading
`;
    expect(applyOp(indent, h6)).toEqual(h6);
    const h1 = `# He|^|ading
`;
    expect(applyOp(outdent, h1)).toEqual(h1);
  });

  test("with sub-headings", () => {
    const shallow = `## Ma|^|in
### Sub
`;
    const deep = `### Ma|^|in
#### Sub
`;
    expect(applyOp(indent, shallow)).toEqual(deep);
    expect(applyOp(outdent, deep)).toEqual(shallow);
  });

  test("at end of file with no trailing newline", () => {
    const h2 = `## Heading|^|`;
    const h3 = `### Heading|^|`;
    expect(applyOp(indent, h2)).toEqual(h3);
    expect(applyOp(outdent, h3)).toEqual(h2);
  });
});

describe("Paragraph operations", () => {
  test("swap two consecutive paragraphs", () => {
    expect(
      applyOp(
        moveUp,
        `First para.

Second |^|para.
`,
      ),
    ).toEqual(`Second |^|para.

First para.
`);
  });

  test("boundary no-ops", () => {
    const upInput = `First |^|para.

Second para.
`;
    expect(applyOp(moveUp, upInput)).toEqual(upInput);
    const downInput = `First para.

Second |^|para.
`;
    expect(applyOp(moveDown, downInput)).toEqual(downInput);
  });

  test("moves past an adjacent list block", () => {
    expect(
      applyOp(
        moveDown,
        `Some |^|text.

- item one
- item two
`,
      ),
    ).toEqual(`- item one
- item two

Some |^|text.
`);
  });
});

describe("Ordered list operations", () => {
  test("move up", () => {
    expect(
      applyOp(
        moveUp,
        `1. first
2. sec|^|ond
`,
      ),
    ).toEqual(`1. sec|^|ond
2. first
`);
  });

  test("move down", () => {
    expect(
      applyOp(
        moveDown,
        `1. fir|^|st
2. second
`,
      ),
    ).toEqual(`1. second
2. fir|^|st
`);
  });

  test("indent", () => {
    expect(
      applyOp(
        indent,
        `1. first
2. sec|^|ond
`,
      ),
    ).toEqual(`1. first
   2. sec|^|ond
`);
  });

  test("outdent", () => {
    expect(
      applyOp(
        outdent,
        `1. first
   2. sec|^|ond
`,
      ),
    ).toEqual(`1. first
2. sec|^|ond
`);
  });

  test("indent and outdent at end of file", () => {
    const flat = `1. first
2. second|^|`;
    const nested = `1. first
   2. second|^|`;
    expect(applyOp(indent, flat)).toEqual(nested);
    expect(applyOp(outdent, nested)).toEqual(flat);
  });

  test("move down leaves nested ordered lists and code block lines alone", () => {
    const input = [
      "1. |^|a",
      "2. b",
      "   1. b1",
      "   2. b2",
      "   ```",
      "   1. not a list",
      "   2. still code",
      "   ```",
      "3. c",
      "",
    ].join("\n");
    expect(applyOp(moveDown, input)).toBe(
      [
        "1. b",
        "   1. b1",
        "   2. b2",
        "   ```",
        "   1. not a list",
        "   2. still code",
        "   ```",
        "2. |^|a",
        "3. c",
        "",
      ].join("\n"),
    );
  });
});

describe("Edge cases", () => {
  test("empty and single-item no-ops", () => {
    const empty = `|^|`;
    expect(applyOp(moveUp, empty)).toEqual(empty);
    expect(applyOp(moveDown, empty)).toEqual(empty);
    expect(applyOp(indent, empty)).toEqual(empty);
    expect(applyOp(outdent, empty)).toEqual(empty);

    const single = `- on|^|ly
`;
    expect(applyOp(moveUp, single)).toEqual(single);
    expect(applyOp(moveDown, single)).toEqual(single);
  });

  describe("nested boundary no-ops", () => {
    test("move down last item with sub-items", () => {
      const input = "- a\n- b|^|\n  - sub1\n  - sub2";
      expect(applyOp(moveDown, input)).toEqual(input);
    });

    test("move down last nested item", () => {
      const input = "- a\n- b\n  - sub1\n  - sub2|^|";
      expect(applyOp(moveDown, input)).toEqual(input);
    });

    test("move up first item with sub-items", () => {
      const input = "- a|^|\n  - sub\n- b";
      expect(applyOp(moveUp, input)).toEqual(input);
    });

    test("cursor at end of last nested item blocks move down", () => {
      const input = "- a\n- b\n  - sub1\n  - sub2|^|\n- c";
      expect(applyOp(moveDown, input)).toEqual(input);
    });
  });

  test("cursor on leading whitespace of nested item is no-op", () => {
    const input = "  - a\n  - b\n    - sub1\n  |^|  - sub2\n  - c";
    expect(applyOp(moveDown, input)).toEqual(input);
  });

  test("cursor at end of nested item moves within nested list", () => {
    expect(applyOp(moveDown, "- a\n- b\n  - sub1|^|\n  - sub2\n- c")).toEqual(
      "- a\n- b\n  - sub2\n  - sub1|^|\n- c",
    );
  });
});

describe("Table row move up/down", () => {
  test("swap two data rows", () => {
    expect(
      applyOp(
        moveUp,
        `| A | B |
| --- | --- |
| 1 | 2 |
| 3|^| | 4 |
`,
      ),
    ).toEqual(`| A | B |
| --- | --- |
| 3|^| | 4 |
| 1 | 2 |
`);
    expect(
      applyOp(
        moveDown,
        `| A | B |
| --- | --- |
| 1|^| | 2 |
| 3 | 4 |
`,
      ),
    ).toEqual(`| A | B |
| --- | --- |
| 3 | 4 |
| 1|^| | 2 |
`);
  });

  test("first data row can't move up", () => {
    const input = `| A | B |
| --- | --- |
| 1|^| | 2 |
| 3 | 4 |
`;
    expect(applyOp(moveUp, input)).toEqual(input);
  });

  test("last data row can't move down", () => {
    const input = `| A | B |
| --- | --- |
| 1 | 2 |
| 3|^| | 4 |
`;
    expect(applyOp(moveDown, input)).toEqual(input);
  });

  test("header row is not movable", () => {
    const input = `| A|^| | B |
| --- | --- |
| 1 | 2 |
`;
    expect(applyOp(moveUp, input)).toEqual(input);
    expect(applyOp(moveDown, input)).toEqual(input);
  });

  test("three rows, swap middle", () => {
    expect(
      applyOp(
        moveUp,
        `| H1 | H2 |
| --- | --- |
| a | b |
| c|^| | d |
| e | f |
`,
      ),
    ).toEqual(`| H1 | H2 |
| --- | --- |
| c|^| | d |
| a | b |
| e | f |
`);
    expect(
      applyOp(
        moveDown,
        `| H1 | H2 |
| --- | --- |
| a | b |
| c|^| | d |
| e | f |
`,
      ),
    ).toEqual(`| H1 | H2 |
| --- | --- |
| a | b |
| e | f |
| c|^| | d |
`);
  });

  test("indent/outdent on table row is no-op", () => {
    const input = `| A | B |
| --- | --- |
| 1|^| | 2 |
`;
    expect(applyOp(indent, input)).toEqual(input);
    expect(applyOp(outdent, input)).toEqual(input);
  });
});

test("move and indent do nothing inside a code block, frontmatter or a table delimiter row", () => {
  for (const input of [
    "```\n|^|some code\n```\n",
    "---\n|^|title: Test\n---\nContent\n",
    "| A | B |\n| --|^|- | --- |\n| 1 | 2 |\n",
  ]) {
    for (const op of [moveUp, moveDown, indent, outdent]) {
      expect(applyOp(op, input)).toEqual(input);
    }
  }
});

/** Applies a range op to the `|<|`…`|>|` selection, rendering the result. */
function applyRangeOp(op: OutlineOp, input: string): string | "blocked" | null {
  const from = input.indexOf("|<|");
  const clean = input.replace("|<|", "").replace("|>|", "");
  const to = input.replace("|<|", "").indexOf("|>|");
  const result = op(clean, parseMarkdown(clean), from, to);
  if (result === null || result === "blocked") return result;
  return (
    result.text.slice(0, result.from) +
    "|<|" +
    result.text.slice(result.from, result.to) +
    "|>|" +
    result.text.slice(result.to)
  );
}

describe("Several list items selected", () => {
  test("indent and outdent every item the selection touches, keeping the selection", () => {
    expect(
      applyRangeOp(indent, "- one\n- |<|two\n- three\n- fo|>|ur\n"),
    ).toEqual("- one\n  - |<|two\n  - three\n  - fo|>|ur\n");
    expect(applyRangeOp(outdent, "- a\n  - |<|b\n  - c|>|\n- d\n")).toEqual(
      "- a\n- |<|b\n- c|>|\n- d\n",
    );
  });

  test("a selected item's selected children move with it, once", () => {
    expect(applyRangeOp(indent, "- a\n- |<|b\n  - c|>|\n")).toEqual(
      "- a\n  - |<|b\n    - c|>|\n",
    );
  });

  test("a selection ending at the start of a line leaves that line out", () => {
    expect(applyRangeOp(indent, "- a\n|<|- b\n- c\n|>|- d")).toEqual(
      "- a\n|<|  - b\n  - c\n|>|- d",
    );
  });

  test("blocked as a whole when one of the items can't go", () => {
    expect(applyRangeOp(indent, "- |<|a\n- b|>|\n")).toBe("blocked");
    expect(applyRangeOp(outdent, "- |<|a\n  - b|>|\n")).toBe("blocked");
    expect(applyRangeOp(moveUp, "- |<|a\n- b|>|\n- c\n")).toBe("blocked");
    expect(applyRangeOp(moveDown, "- a\n- |<|b\n- c|>|\n")).toBe("blocked");
  });

  test("move a run of sibling items up or down past its neighbor", () => {
    expect(applyRangeOp(moveUp, "- a\n- |<|b\n- c|>|\n- d\n")).toEqual(
      "- |<|b\n- c|>|\n- a\n- d\n",
    );
    expect(applyRangeOp(moveDown, "- a\n- |<|b\n- c|>|\n- d\n")).toEqual(
      "- a\n- d\n- |<|b\n- c|>|\n",
    );
    // A numbered list is renumbered
    expect(applyRangeOp(moveUp, "1. a\n2. |<|b\n3. c|>|\n")).toEqual(
      "1. |<|b\n2. c|>|\n3. a\n",
    );
  });

  test("items that aren't one run of siblings can't move together", () => {
    expect(applyRangeOp(moveUp, "- a\n- b\n  - |<|b1\n- c|>|\n")).toBe(
      "blocked",
    );
  });

  test("a selection touching no list item is left to the element at its start, and kept", () => {
    expect(applyRangeOp(indent, "|<|Para|>|\n\n- a\n")).toBe("blocked");
    expect(applyRangeOp(moveDown, "|<|Para|>|\n\n- a\n")).toEqual(
      "- a\n\n|<|Para|>|\n",
    );
    expect(applyRangeOp(moveDown, "# |<|A|>|\nx\n# B\n")).toEqual(
      "# B\n# |<|A|>|\nx\n",
    );
    expect(applyRangeOp(moveUp, "|h|\n|-|\n|1|\n|<|2|>||\n")).toEqual(
      "|h|\n|-|\n|<|2|>||\n|1|\n",
    );
  });

  test("a selection reaching past the moved element collapses to its start", () => {
    expect(applyRangeOp(moveDown, "|<|Para\n\nNext|>|\n\nLast\n")).toEqual(
      "Next\n\n|<||>|Para\n\nLast\n",
    );
  });

  test("a selection within one item moves it like the cursor, keeping the selection", () => {
    expect(applyRangeOp(moveDown, "- |<|a|>|\n- b\n")).toEqual(
      "- b\n- |<|a|>|\n",
    );
    expect(applyRangeOp(moveUp, "- |<|a|>|\n- b\n")).toBe("blocked");
  });

  test("a selection starting in an item's indentation stays there", () => {
    expect(applyRangeOp(moveUp, "- p\n  - a\n|<|  - b|>|\n")).toEqual(
      "- p\n|<|  - b|>|\n  - a\n",
    );
  });
});

describe("List item move to gap", () => {
  const gapText = (
    text: string,
    itemPos: number,
    gap: number,
    selection = itemPos,
  ) => {
    const result = moveListItemToGap(
      text,
      parseMarkdown(text),
      itemPos,
      gap,
      selection,
      selection,
    );
    return result && result !== "blocked" ? result : null;
  };
  const ordered = (count: number, prefix = "") =>
    Array.from(
      { length: count },
      (_, i) => `${prefix}${i + 1}. item ${i + 1}`,
    ).join("\n");

  test("moves a checkbox item with its children and across mixed bullet markers", () => {
    expect(
      gapText("- [ ] one\n- [ ] two\n  - [ ] child\n- [x] three\n", 0, 3)?.text,
    ).toBe("- [ ] two\n  - [ ] child\n- [x] three\n- [ ] one\n");
    const text = "- first\n* second\n+ third\n";
    const cursor = text.indexOf("first") + 2;
    const result = gapText(text, 0, 3, cursor);
    expect(result?.text).toBe("* second\n+ third\n- first\n");
    expect(result?.from).toBe(result!.text.indexOf("first") + 2);

    expect(gapText("- one\n- two\n", 0, 0)).toEqual({
      text: "- one\n- two\n",
      from: 0,
      to: 0,
    });
    expect(gapText("- one\n- two\n", 0, 1)).toEqual({
      text: "- one\n- two\n",
      from: 0,
      to: 0,
    });
    expect(
      moveListItemToGap("- one\n", parseMarkdown("- one\n"), 0, -1),
    ).toBeNull();
    expect(
      moveListItemToGap("- one\n", parseMarkdown("- one\n"), 0, 3),
    ).toBeNull();
  });

  test("renumbers ordered items across 9 to 10 and preserves the delimiter", () => {
    const text = ordered(10);
    const cursor = text.indexOf("item 1");
    const result = gapText(text, 0, 10, cursor);
    const lines = result!.text.split("\n");
    expect(lines[0]).toBe("1. item 2");
    expect(lines[9]).toBe("10. item 1");
    expect(result?.from).toBe(result!.text.lastIndexOf("item 1"));

    const delim = "1) first\n2) second\n";
    expect(
      gapText(delim, delim.indexOf("first"), 2, delim.indexOf("first")),
    ).toEqual({
      text: "1) second\n2) first\n",
      from: "1) second\n2) first\n".indexOf("first"),
      to: "1) second\n2) first\n".indexOf("first"),
    });
  });

  test("keeps child lines nested when marker width changes", () => {
    const text = `${ordered(8)}\n9. item 9\n   - child of 9\n10. item 10\n    - child of 10\n`;
    const childPos = text.indexOf("child of 9") + 2;
    const result = gapText(text, text.indexOf("9. item 9"), 10, childPos);
    expect(result?.text).toBe(
      `${ordered(8)}\n9. item 10\n   - child of 10\n10. item 9\n    - child of 9\n`,
    );
    expect(result?.from).toBe(result!.text.indexOf("child of 9") + 2);
    const items =
      parseMarkdown(result!.text)
        .children?.find((c) => c.type === "OrderedList")
        ?.children?.filter((c) => c.type === "ListItem") ?? [];
    expect(items).toHaveLength(10);
    expect(items[9].children?.some((c) => c.type === "BulletList")).toBe(true);

    const movedBack = gapText(text, text.indexOf("10. item 10"), 0);
    expect(
      movedBack?.text.startsWith("1. item 10\n   - child of 10\n2. item 1\n"),
    ).toBe(true);
    expect(
      movedBack?.text.endsWith("9. item 8\n10. item 9\n    - child of 9\n"),
    ).toBe(true);

    const quote = `${ordered(8, "> ")}\n> 9. item 9\n>    - child of 9\n> 10. item 10\n`;
    const quoted = gapText(quote, quote.indexOf("9. item 9"), 10);
    expect(quoted?.text).toBe(
      `${ordered(8, "> ")}\n> 9. item 10\n> 10. item 9\n>     - child of 9\n`,
    );
    const q = parseMarkdown(quoted!.text)
      .children?.find((c) => c.type === "Blockquote")
      ?.children?.find((c) => c.type === "OrderedList");
    expect(
      q?.children
        ?.filter((c) => c.type === "ListItem")[9]
        .children?.some((c) => c.type === "BulletList"),
    ).toBe(true);
  });

  test("renumbers only sibling markers, leaving nested lists and code blocks alone", () => {
    const text = [
      "1. a",
      "2. b",
      "   1. b1",
      "   2. b2",
      "   ```",
      "   1. not a list",
      "   2. still code",
      "   ```",
      "3. c",
      "",
    ].join("\n");
    const expected = [
      "1. b",
      "   1. b1",
      "   2. b2",
      "   ```",
      "   1. not a list",
      "   2. still code",
      "   ```",
      "2. c",
      "3. a",
      "",
    ].join("\n");
    expect(gapText(text, 0, 3)?.text).toBe(expected);
  });
});
