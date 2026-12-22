import { LanguageSupport } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { expect, test } from "vitest";
import { languageNameForExtension, loadLanguageFor } from "./languages.ts";

test.each([
  ["rs", "rs"],
  ["js", "js"],
  ["tex", "tex"],
  ["latex", "latex"],
  ["yml", "yaml"],
  ["jsx", "jsx"],
  ["tsx", "tsx"],
  ["unknown-source", null],
  ["constructor", null],
])("maps extension %s to its registered language", (extension, expected) => {
  expect(languageNameForExtension(extension!)).toBe(expected);
});

test.each(["tex", "latex", "jsx", "tsx", "yml"])(
  "lazily loads %s using the shared registry",
  async (name) => {
    const language = await loadLanguageFor(name);
    expect(language).not.toBeNull();
    expect(await loadLanguageFor(name)).toBe(language);
  },
);

test.each([
  ["gas", "#"],
  ["gas-arm", "@"],
])("loads the GNU assembler mode for %s", async (name, lineComment) => {
  const language = await loadLanguageFor(name);
  expect(language).not.toBeNull();
  const state = EditorState.create({
    doc: "mov %eax, %ebx",
    extensions: new LanguageSupport(language!),
  });
  expect(state.languageDataAt("commentTokens", 0)).toContainEqual(
    expect.objectContaining({ line: lineComment }),
  );
});
