import { EditorSelection, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { expect, test } from "vitest";
import { Config } from "../../config.ts";
import { extendedMarkdownLanguage } from "../../markdown_parser/parser.ts";
import {
  createSmartQuoteKeyBindings,
  isInUnclosedStraightQuoteContext,
} from "./smart_quotes.ts";

function pressQuote(doc: string, pos: number, key: '"' | "'") {
  const config = new Config();
  config.define("smartQuotes", {
    type: "object",
    properties: {
      enabled: { type: "boolean", default: true },
      double: {
        type: "object",
        properties: {
          left: { type: "string", default: "“" },
          right: { type: "string", default: "”" },
        },
        default: { left: "“", right: "”" },
      },
      single: {
        type: "object",
        properties: {
          left: { type: "string", default: "‘" },
          right: { type: "string", default: "’" },
        },
        default: { left: "‘", right: "’" },
      },
    },
    default: {
      enabled: true,
      double: { left: "“", right: "”" },
      single: { left: "‘", right: "’" },
    },
  });

  const bindings = createSmartQuoteKeyBindings({ config } as any);
  let state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(pos),
    extensions: [extendedMarkdownLanguage],
  });
  const view = {
    get state() {
      return state;
    },
    dispatch(tr: any) {
      state = state.update(tr).state;
    },
  } as unknown as EditorView;

  let handled = false;
  for (const b of bindings) {
    if (b.any?.(view, { key } as KeyboardEvent)) {
      handled = true;
      break;
    }
  }
  return { handled, doc: state.doc.toString() };
}

test("detects unclosed inline code backticks", () => {
  expect(isInUnclosedStraightQuoteContext("Print `print(")).toBe(true);
  expect(isInUnclosedStraightQuoteContext('Print `print("hello")` in ')).toBe(
    false,
  );
  expect(isInUnclosedStraightQuoteContext("Use ``a ` b")).toBe(true);
  expect(isInUnclosedStraightQuoteContext("Use ``a ` b`` and ")).toBe(false);
  expect(isInUnclosedStraightQuoteContext("Escaped \\` text ")).toBe(false);
});

test("detects unclosed wiki links and markdown link destinations", () => {
  expect(isInUnclosedStraightQuoteContext("[[Mike")).toBe(true);
  expect(isInUnclosedStraightQuoteContext("[[Mike's notes]] and ")).toBe(false);
  expect(isInUnclosedStraightQuoteContext("[link](http://example.com ")).toBe(
    true,
  );
  expect(
    isInUnclosedStraightQuoteContext('[link](http://example.com/a_(b) "title'),
  ).toBe(true);
  expect(
    isInUnclosedStraightQuoteContext('[link](http://example.com "title") '),
  ).toBe(false);
  // Link label text still gets smart quotes
  expect(isInUnclosedStraightQuoteContext("[Mike")).toBe(false);
});

test("detects unclosed HTML tags while ignoring angle brackets in inline code", () => {
  expect(isInUnclosedStraightQuoteContext("<marquee class=")).toBe(true);
  expect(isInUnclosedStraightQuoteContext('<marquee class="x">')).toBe(false);
  expect(isInUnclosedStraightQuoteContext("`a < b` hello ")).toBe(false);
});

test("smart quote key binding skips unclosed inline code, link titles, and wiki links", () => {
  expect(pressQuote("Print `print(", 13, '"').handled).toBe(false);
  expect(pressQuote("[link](http://example.com ", 26, '"').handled).toBe(false);
  expect(pressQuote("[[Mike", 6, "'").handled).toBe(false);

  // Also skips inside already-closed wiki links and link titles
  expect(pressQuote("[[Mike notes]]", 6, "'").handled).toBe(false);
  expect(
    pressQuote('[link](http://example.com "My title")', 30, '"').handled,
  ).toBe(false);

  // Regular prose and markdown link labels still get smart quotes
  const prose = pressQuote("Hello ", 6, '"');
  expect(prose.handled).toBe(true);
  expect(prose.doc).toBe("Hello “");

  const label = pressQuote("[Mike", 5, "'");
  expect(label.handled).toBe(true);
  expect(label.doc).toBe("[Mike’");
});
