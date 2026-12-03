import { describe, expect, test } from "vitest";
import { wikiLink } from "./wiki_link.ts";

describe("wikiLink", () => {
  test("links string targets and applies explicit alias", () => {
    expect(wikiLink("Books/Dune")).toBe("[[Books/Dune]]");
    expect(wikiLink("Books/Dune", "Dune")).toBe("[[Books/Dune|Dune]]");
    expect(wikiLink("")).toBeUndefined();
    expect(wikiLink(null)).toBeUndefined();
  });

  test("uses displayName on page and object tables when alias is omitted", () => {
    expect(
      wikiLink({
        tag: "page",
        name: "Issues/ENG-00001",
        displayName: "Fix sync retry",
      }),
    ).toBe("[[Issues/ENG-00001|Fix sync retry]]");

    expect(
      wikiLink({
        tag: "page",
        name: "Issues/ENG-00001",
        displayName: "  Trimmed title  ",
      }),
    ).toBe("[[Issues/ENG-00001|Trimmed title]]");

    // Explicit alias takes precedence over displayName
    expect(
      wikiLink(
        { tag: "page", name: "Issues/ENG-00001", displayName: "Fix sync" },
        "ENG-00001",
      ),
    ).toBe("[[Issues/ENG-00001|ENG-00001]]");

    // Blank displayName falls back to bare page link
    expect(
      wikiLink({ tag: "page", name: "Issues/ENG-00001", displayName: "   " }),
    ).toBe("[[Issues/ENG-00001]]");
  });

  test("links non-page objects by ref and cleans position refs", () => {
    expect(wikiLink({ tag: "task", ref: "Notes@42", name: "Follow up" })).toBe(
      "[[Notes@42|Notes]]",
    );
    expect(
      wikiLink({
        tag: "item",
        ref: "Notes@42",
        displayName: "Custom label",
      }),
    ).toBe("[[Notes@42|Custom label]]");
  });
});
