import { expect, test } from "vitest";
import { countWords } from "./stats.ts";

test("plain words are counted", () => {
  expect(countWords("The quick brown fox")).toBe(4);
  expect(countWords("")).toBe(0);
});

test("list dashes and horizontal rules are not words", () => {
  expect(countWords("Shopping\n\n- Milk\n- Eggs\n- Bread\n")).toBe(4);
  expect(countWords("one\n\n---\n\ntwo")).toBe(2);
});

test("accented and non-Latin letters are counted as words", () => {
  expect(countWords("The naïve résumé of Zoë at the café.")).toBe(8);
  // Decomposed form: letter followed by a combining accent.
  expect(countWords("nai\u0308ve")).toBe(1);
  // Scripts other than Latin used to count as zero words.
  expect(countWords("Привет мир")).toBe(2);
});

test("hyphens and apostrophes inside a word do not split it", () => {
  expect(countWords("a well-known don't snake_case")).toBe(4);
});

test("text without spaces between words is not counted as zero", () => {
  expect(countWords("日本語のテキストです。")).toBeGreaterThan(0);
});
