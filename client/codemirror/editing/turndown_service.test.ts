// @vitest-environment happy-dom
import { describe, expect, test } from "vitest";
import { createTurndownService } from "./turndown_service.ts";

describe("createTurndownService", () => {
  test("converts rich HTML links and formatting to markdown", () => {
    const svc = createTurndownService();
    const md = svc.turndown(
      '<p><strong>Hello</strong> <em>world</em> <a href="https://example.com">Reference</a></p>',
    );
    expect(md).toBe("**Hello** *world* [Reference](https://example.com)");
  });

  test("converts GFM task list items", () => {
    const svc = createTurndownService();
    const md = svc.turndown(
      '<ul><li><input type="checkbox" checked> Done</li><li><input type="checkbox"> Todo</li></ul>',
    );
    expect(md).toMatch(/^\*\s+\[x\]\s+Done/m);
    expect(md).toMatch(/^\*\s+\[ \]\s+Todo/m);
  });

  test("converts GFM tables", () => {
    const svc = createTurndownService();
    const md = svc.turndown(
      "<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>",
    );
    expect(md).toMatch(/\|\s*A\s*\|\s*B\s*\|/);
    expect(md).toMatch(/\|\s*---\s*\|\s*---\s*\|/);
    expect(md).toMatch(/\|\s*1\s*\|\s*2\s*\|/);
  });
});
