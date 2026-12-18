import { expect, test } from "vitest";
import { patternFind, patternMatch } from "./pattern.ts";

// A tokenizer walks a long string with `string.find(s, pattern, init)`: each
// call must cost what it scans from `init`, not the length of the whole string
test("finding through a long string with a moving init is linear", () => {
  const s = "abc 12345 ".repeat(10_000); // 100k characters, 10k numbers
  const started = performance.now();
  let init = 1;
  let found = 0;
  for (;;) {
    const r = patternFind(s, "%d+", init);
    if (!r) break;
    found++;
    init = r.end + 1;
  }
  let matched = 0;
  for (let i = 1; i <= s.length; i += 10) {
    if (patternMatch(s, "^abc", i)) matched++;
  }
  const elapsed = performance.now() - started;
  expect(found).toBe(10_000);
  expect(matched).toBe(10_000);
  expect(elapsed).toBeLessThan(500);
});
