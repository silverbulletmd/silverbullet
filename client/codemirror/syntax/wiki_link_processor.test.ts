import { EditorState } from "@codemirror/state";
import { BasenameIndex } from "@silverbulletmd/silverbullet/lib/resolve_path";
import { expect, test } from "vitest";
import { buildExtendedMarkdownLanguage } from "../../markdown_parser/parser.ts";
import { processWikiLink } from "./wiki_link_processor.ts";

test("live-preview wiki links carry the target page decoration icon", () => {
  const files = new BasenameIndex();
  files.add("Person/Ada.md");
  const client = {
    currentPath: () => "Notes.md",
    clientSystem: { allKnownFiles: files, knownFilesLoaded: true },
    fullSyncCompleted: true,
    ui: {
      viewState: {
        uiOptions: { markdownSyntaxRendering: false },
        allPages: [
          {
            ref: "Person/Ada",
            name: "Person/Ada",
            pageDecoration: { icon: "user" },
          },
        ],
      },
    },
  };
  const state = EditorState.create({
    doc: "x [[Person/Ada|Ada]]",
    selection: { anchor: 0 },
  });

  const decorations = processWikiLink({
    from: 2,
    to: 20,
    match: {
      leadingTrivia: "",
      stringRef: "Person/Ada",
      alias: "Ada",
      trailingTrivia: "",
    },
    matchFrom: 2,
    matchTo: 20,
    client: client as any,
    state,
    shortWikiLinks: false,
    callback: () => undefined,
  });

  expect(decorations[0].value.spec.widget.options.icon).toBe("user");
});

function linkStatusClass(target: string, allPages: any[]): string {
  const files = new BasenameIndex();
  for (const page of allPages) {
    files.add(`${page.name}.md`);
  }
  const client = {
    currentPath: () => "Notes.md",
    clientSystem: { allKnownFiles: files, knownFilesLoaded: true },
    fullSyncCompleted: true,
    ui: {
      viewState: {
        uiOptions: { markdownSyntaxRendering: false },
        allPages,
      },
    },
  };
  const text = `x [[${target}]]`;
  const state = EditorState.create({ doc: text, selection: { anchor: 0 } });
  const decorations = processWikiLink({
    from: 2,
    to: text.length,
    match: { leadingTrivia: "", stringRef: target, trailingTrivia: "" },
    matchFrom: 2,
    matchTo: text.length,
    client: client as any,
    state,
    shortWikiLinks: false,
    callback: () => undefined,
  });
  return decorations[0].value.spec.widget.options.cssClass;
}

test("a link to an alias is styled as an existing link", () => {
  const css = linkStatusClass("Old Plan", [
    { ref: "Projects/Plan", name: "Projects/Plan", aliases: ["Old Plan"] },
  ]);
  expect(css).not.toContain("sb-wiki-link-missing");
  expect(css).not.toContain("sb-wiki-link-ambiguous");
});

test("a link to a slash-template trigger word stays missing", () => {
  const css = linkStatusClass("callout", [
    {
      ref: "Library/Slash/Warning Box",
      name: "Library/Slash/Warning Box",
      aliases: ["callout"],
      tags: ["meta/template/slash"],
    },
  ]);
  expect(css).toContain("sb-wiki-link-missing");
});

test("an alias shared by two pages is ambiguous", () => {
  const css = linkStatusClass("Old Plan", [
    { ref: "Projects/Plan", name: "Projects/Plan", aliases: ["Old Plan"] },
    { ref: "Archive/Plan", name: "Archive/Plan", aliases: ["Old Plan"] },
  ]);
  expect(css).toContain("sb-wiki-link-ambiguous");
});

function renderedLinkClass(doc: string): string {
  const files = new BasenameIndex();
  files.add("Ada.md");
  const client = {
    currentPath: () => "Notes.md",
    clientSystem: { allKnownFiles: files, knownFilesLoaded: true },
    fullSyncCompleted: true,
    ui: {
      viewState: {
        uiOptions: { markdownSyntaxRendering: false },
        allPages: [],
      },
    },
  };
  const state = EditorState.create({
    doc: `${doc}\n\nCursor parks here.`,
    selection: { anchor: doc.length + 2 },
    extensions: [buildExtendedMarkdownLanguage()],
  });
  const from = doc.indexOf("[[");
  const to = doc.indexOf("]]") + 2;
  const [decoration] = processWikiLink({
    from,
    to,
    match: {
      leadingTrivia: "[[",
      stringRef: "Ada",
      trailingTrivia: "]]",
    },
    matchFrom: from,
    matchTo: to,
    client: client as any,
    state,
    shortWikiLinks: false,
    callback: () => undefined,
  });
  return decoration.value.spec.widget.options.cssClass;
}

test("a plain wiki link carries no formatting class", () => {
  const classes = renderedLinkClass("see [[Ada]]").split(" ");
  expect(classes).toContain("sb-wiki-link");
  for (const formatting of ["sb-strong", "sb-emphasis", "sb-strikethrough"]) {
    expect(classes).not.toContain(formatting);
  }
});

test.each([
  ["**see [[Ada]]**", "sb-strong"],
  ["_see [[Ada]]_", "sb-emphasis"],
  ["~~see [[Ada]]~~", "sb-strikethrough"],
])("a wiki link inside %s repeats its formatting", (doc, expected) => {
  expect(renderedLinkClass(doc).split(" ")).toContain(expected);
});

test("nested formatting stacks on the link", () => {
  const classes = renderedLinkClass("**_see [[Ada]]_**").split(" ");
  expect(classes).toContain("sb-strong");
  expect(classes).toContain("sb-emphasis");
});
