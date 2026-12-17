import { expect, test } from "vitest";
import { withTagDecorations } from "./object_index.ts";

const page = (extra: Record<string, any> = {}) =>
  ({
    ref: "Some Page",
    tag: "page",
    tags: [],
    name: "Some Page",
    ...extra,
  }) as any;

test("the built-in page tag's icon does not decorate every page", () => {
  const out: any = withTagDecorations(page(), {
    page: { icon: "file-text" },
  });
  expect(out.pageDecoration?.icon).toBeUndefined();
});

test("a tag-level pageDecoration contributes its fields but not an icon", () => {
  const out: any = withTagDecorations(page({ tags: ["quote"] }), {
    quote: { pageDecoration: { icon: "x", prefix: "> " } },
  });
  expect(out.pageDecoration.prefix).toBe("> ");
  expect(out.pageDecoration.icon).toBeUndefined();
});
