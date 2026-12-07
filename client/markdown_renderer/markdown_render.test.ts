import { parseTransclusion } from "@silverbulletmd/silverbullet/lib/transclusion";
import { renderToText } from "@silverbulletmd/silverbullet/lib/tree";
import { expect, test, vi } from "vitest";
import { parse } from "../markdown_parser/parse_tree.ts";
import {
  buildExtendedMarkdownLanguage,
  extendedMarkdownLanguage,
} from "../markdown_parser/parser.ts";
import type { Space } from "../space.ts";
import { LuaEnv } from "../space_lua/runtime.ts";
import type { SpaceLuaEnvironment } from "../space_lua.ts";
import { mediaTestDocument } from "../test_media_dom.ts";
import { useFullIcons } from "../../plug-api/ui/icons/test_icons.ts";
import {
  CustomSyntaxRenderedHtmlType,
  createMediaElement,
  expandMarkdown,
  type MarkdownExpandOptions,
} from "./inline.ts";
import { renderMarkdownToHtml } from "./markdown_render.ts";
import { renderMarkdownSummary } from "./summary.ts";

test("rendered links and summaries omit destination brackets", () => {
  const text = "[link](<https://example.com>)";
  expect(renderMarkdownToHtml(parse(extendedMarkdownLanguage, text))).toContain(
    'href="https://example.com"',
  );
  expect(
    renderMarkdownSummary(text, {
      page: "Notes/Source",
      language: extendedMarkdownLanguage,
    }),
  ).toContain('href="https://example.com"');
});

test.each([
  ["![[image.png|30%]]", "30%", undefined],
  ["![Sample|12.5%](image.png)", "12.5%", undefined],
  ["![[image.png|30%x200]]", "30%", "200px"],
])("media transclusion %s applies CSS dimensions", (text, width, height) => {
  vi.stubGlobal("document", mediaTestDocument());
  try {
    const element = createMediaElement(parseTransclusion(text)!)!;
    expect(element.style.width).toBe(width);
    expect(element.style.height).toBe(height);
    expect(element.style.maxWidth).toBe("100%");
  } finally {
    vi.unstubAllGlobals();
  }
});

test.each([
  ["clip.mp3", "AUDIO"],
  ["movie.mp4", "VIDEO"],
  ["drawing.svg", "IMG"],
])(
  "native transclusion for %s preserves its source and controls",
  (path, tag) => {
    vi.stubGlobal("document", mediaTestDocument());
    try {
      const element = createMediaElement(
        parseTransclusion(`![[${path}|Sample]]`)!,
      )!;
      expect(element.tagName).toBe(tag);
      expect(element.getAttribute("src")).toBe(`.fs/${path}`);
      const html = renderMarkdownToHtml(
        parse(extendedMarkdownLanguage, `![[${path}|Sample]]`),
      );
      expect(html).toContain(`<${tag}`);
      expect(html).toContain(`.fs/${path}`);
      if (tag === "AUDIO" || tag === "VIDEO") {
        expect(html).toContain('preload="metadata"');
        expect(html).toContain("controls");
      }
      if (tag === "VIDEO") expect(html).toContain("playsinline");
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

test("live PDF transclusions preserve their object element", () => {
  vi.stubGlobal("document", mediaTestDocument());
  try {
    const element = createMediaElement(
      parseTransclusion("![[paper.pdf|Sample]]")!,
    ) as HTMLObjectElement;
    expect(element.tagName).toBe("OBJECT");
    expect(element.data).toBe(".fs/paper.pdf");
    expect(element.type).toBe("application/pdf");
    expect(element.title).toBe("Sample");
  } finally {
    vi.unstubAllGlobals();
  }
});

const sampleMarkdown = `---
name: Sup
---

# Hello world

This is **bold** and _italic_, or _italic_. And a **_mix_**. And ==highlight==!

Lists:

- This
- Is a
- list
- And here we go nested
1. This is a numbered
2. Two
- And different
- Bla
- More bla

And:

1. Numbered
2. Two

## Second heading

And some

And like this:

  More code
  Bla

And a blockquote:

> Sup yo Empty line\
> Second part

<!-- this is a comment -->

And more custom stuff [[Page link]]

{[Command button]}

- [ ] #next Task
- [x] #next Task 2


## Tables

| type      | actor_login | created_at           | payload_ref            |
| --------- | ----------- | -------------------- | ---------------------- |
| PushEvent | avb         | 2022-10-27T08:27:48Z | refs/heads/master      |
| PushEvent | avb         | 2022-10-27T04:31:27Z | refs/heads/jitterSched |

Here is something

---

A new thing.
`;

test("Markdown render", () => {
  const tree = parse(extendedMarkdownLanguage, sampleMarkdown);
  renderMarkdownToHtml(tree, {
    failOnUnknown: true,
  });
});

test("Wiki links render the target page decoration icon before their label", () => {
  const tree = parse(extendedMarkdownLanguage, "[[Person/Ada|Ada]]");
  const html = renderMarkdownToHtml(tree, {}, [
    {
      ref: "Person/Ada",
      tag: "page",
      tags: [],
      name: "Person/Ada",
      perm: "rw",
      lastModified: "0",
      created: "0",
      pageDecoration: { icon: "user" },
    },
  ]);

  expect(html).toContain('class="sb-page-decoration-icon"');
  expect(html).toContain("<svg");
  expect(html).toMatch(/<svg[\s\S]*<\/svg><\/span>Ada<\/a>/);
});

test("Wiki link decoration icons never emit unsanitized literal SVG markup", () => {
  const tree = parse(extendedMarkdownLanguage, "[[Safe Page]]");
  const html = renderMarkdownToHtml(tree, {}, [
    {
      ref: "Safe Page",
      tag: "page",
      tags: [],
      name: "Safe Page",
      perm: "rw",
      lastModified: "0",
      created: "0",
      pageDecoration: {
        icon: '<svg onload="alert(1)"><script>alert(2)</script><circle cx="12" cy="12" r="4"></circle></svg>',
      },
    },
  ]);

  expect(html).not.toContain("onload");
  expect(html).not.toContain("<script");
  expect(html).not.toContain("alert(");
});

function decoratedLinkHtml(icon: unknown): string {
  useFullIcons();
  const tree = parse(extendedMarkdownLanguage, "[[Some Page]]");
  return renderMarkdownToHtml(tree, {}, [
    {
      ref: "Some Page",
      tag: "page",
      tags: [],
      name: "Some Page",
      perm: "rw",
      lastModified: "0",
      created: "0",
      pageDecoration: { icon: icon as string },
    },
  ]);
}

test("Wiki link decoration icons resolve deprecated names to Lucide", () => {
  expect(decoratedLinkHtml("md-home")).toContain("lucide-house");
});

test("Wiki link decoration icons render the fallback for inline SVG", () => {
  const html = decoratedLinkHtml("<svg/>");
  expect(html).toContain("lucide-circle-question-mark");
  expect(html).not.toContain("&lt;svg/&gt;");
});

test("Smart hard break test", () => {
  const example = `**Hello**
*world!*`;
  const tree = parse(extendedMarkdownLanguage, example);
  const html = renderMarkdownToHtml(tree, {
    failOnUnknown: true,
    smartHardBreak: true,
  });
  expect(html).toEqual(
    `<span class="p"><strong>Hello</strong><br/><em>world!</em></span>`,
  );

  const example2 = `This is going to be a text. With a new line.

And another

* and a list
* with a second item

### [[Bla]]
  Url: something
  Server: something else
  📅 last_updated - [Release notes](release_notes_url)`;

  const tree2 = parse(extendedMarkdownLanguage, example2);
  const html2 = renderMarkdownToHtml(tree2, {
    failOnUnknown: true,
    smartHardBreak: true,
  });

  console.log(html2);
});

test("Inline HTML tags with markdown content", () => {
  const tree = parse(
    extendedMarkdownLanguage,
    '<marquee class="x">Hello **there**</marquee>',
  );
  const html = renderMarkdownToHtml(tree, { failOnUnknown: true });
  expect(html).toEqual(
    '<span class="p"><marquee class="x">Hello <strong>there</strong></marquee></span>',
  );
});

test("Unmatched HTML tags render as literal text", () => {
  const tree = parse(extendedMarkdownLanguage, "text <b>unclosed");
  const html = renderMarkdownToHtml(tree, { failOnUnknown: true });
  expect(html).toEqual('<span class="p">text &lt;b&gt;unclosed</span>');
});

test("CustomSyntaxRenderedHtml renders raw HTML", () => {
  const tree = {
    type: "Document",
    children: [
      {
        type: "Paragraph",
        children: [
          { text: "Before " },
          {
            type: CustomSyntaxRenderedHtmlType,
            children: [{ text: "<em>rendered</em>" }],
          },
          { text: " after" },
        ],
      },
    ],
  };
  const html = renderMarkdownToHtml(tree, { failOnUnknown: true });
  expect(html).toEqual('<span class="p">Before <em>rendered</em> after</span>');
});

const stubSpace = {} as Space;
const stubSle = { env: new LuaEnv() } as SpaceLuaEnvironment;
const defaultExpandOpts: MarkdownExpandOptions = {
  expandTransclusions: false,
  taskRefs: "none",
};

const latexInlineSpec = {
  name: "LatexInline",
  startMarker: "\\$",
  endMarker: "\\$",
  mode: "inline" as const,
};
const latexBlockSpec = {
  name: "LatexBlock",
  startMarker: "^\\$\\$$",
  endMarker: "^\\$\\$$",
  mode: "block" as const,
};
const customSpec = {
  name: "Custom",
  startMarker: "<<",
  endMarker: ">>",
  mode: "inline" as const,
};

test("expandMarkdown resolves inline custom syntax renderHtml", async () => {
  const lang = buildExtendedMarkdownLanguage({
    LatexInline: latexInlineSpec,
  });
  const tree = parse(lang, "Hello $E=mc^2$ world");

  const expanded = await expandMarkdown(stubSpace, "test", tree, stubSle, {
    ...defaultExpandOpts,
    syntaxExtensions: {
      LatexInline: {
        ...latexInlineSpec,
        renderHtml: (body, _pageName) => `<span class="latex">${body}</span>`,
      },
    },
  });

  const html = renderMarkdownToHtml(expanded, { failOnUnknown: true });
  expect(html).toEqual(
    '<span class="p">Hello <span class="latex">E=mc^2</span> world</span>',
  );
});

test("expandMarkdown resolves block custom syntax renderHtml", async () => {
  const lang = buildExtendedMarkdownLanguage({
    LatexBlock: latexBlockSpec,
  });
  const tree = parse(lang, "$$\nE=mc^2\n$$");

  const expanded = await expandMarkdown(stubSpace, "test", tree, stubSle, {
    ...defaultExpandOpts,
    syntaxExtensions: {
      LatexBlock: {
        ...latexBlockSpec,
        renderHtml: (body, _pageName) =>
          `<div class="math-block">${body.trim()}</div>`,
      },
    },
  });

  const html = renderMarkdownToHtml(expanded, { failOnUnknown: true });
  expect(html).toEqual('<div class="math-block">E=mc^2</div>');
});

test("expandMarkdown passes pageName to renderHtml", async () => {
  const lang = buildExtendedMarkdownLanguage({ Custom: customSpec });
  const tree = parse(lang, "Hello <<content>> world");

  let receivedPageName: string | undefined;
  await expandMarkdown(stubSpace, "MyPage", tree, stubSle, {
    ...defaultExpandOpts,
    syntaxExtensions: {
      Custom: {
        ...customSpec,
        renderHtml: (_body, pageName) => {
          receivedPageName = pageName;
          return "<span>ok</span>";
        },
      },
    },
  });

  expect(receivedPageName).toEqual("MyPage");
});

test("expandMarkdown handles renderHtml errors gracefully", async () => {
  const lang = buildExtendedMarkdownLanguage({ Custom: customSpec });
  const tree = parse(lang, "Hello <<content>> world");

  const expanded = await expandMarkdown(stubSpace, "test", tree, stubSle, {
    ...defaultExpandOpts,
    syntaxExtensions: {
      Custom: {
        ...customSpec,
        renderHtml: () => {
          throw new Error("something failed");
        },
      },
    },
  });

  const html = renderMarkdownToHtml(expanded);
  expect(html).toContain("Error in Custom renderHtml: something failed");
  expect(html).toContain('<span class="error">');
});

test("expandMarkdown skips custom syntax without renderHtml", async () => {
  const lang = buildExtendedMarkdownLanguage({ Custom: customSpec });
  const tree = parse(lang, "Hello <<content>> world");

  const expanded = await expandMarkdown(stubSpace, "test", tree, stubSle, {
    ...defaultExpandOpts,
    syntaxExtensions: {
      Custom: {
        ...customSpec,
      },
    },
  });

  const html = renderMarkdownToHtml(expanded);
  expect(html).toContain("&lt;&lt;content&gt;&gt;");
});

test("Block HTML preserves data attributes", () => {
  const tree = parse(
    extendedMarkdownLanguage,
    '<td data-table-cell-type="number">42</td>',
  );
  const html = renderMarkdownToHtml(tree, { failOnUnknown: true });
  expect(html).toBe('<td data-table-cell-type="number">42</td>');
});

test("Markdown inside block HTML td is rendered", () => {
  const tree = parse(
    extendedMarkdownLanguage,
    "<table><tr><td>hello **world**</td></tr></table>",
  );
  const html = renderMarkdownToHtml(tree, { failOnUnknown: true });
  expect(html).toBe(
    "<table><tr><td>hello <strong>world</strong></td></tr></table>",
  );
});

test("Nested block HTML tables", () => {
  const tree = parse(
    extendedMarkdownLanguage,
    "<table><tr><td><table><tr><td>inner</td></tr></table></td></tr></table>",
  );
  const html = renderMarkdownToHtml(tree, { failOnUnknown: true });
  expect(html).toContain("<table><tr><td>inner</td></tr></table>");
  expect(html.match(/<table>/g)).toHaveLength(2);
  expect(html.match(/<\/table>/g)).toHaveLength(2);
});

test("HTML comment is still removed", () => {
  const tree = parse(extendedMarkdownLanguage, "<!-- comment -->");
  const html = renderMarkdownToHtml(tree, { failOnUnknown: true });
  expect(html).toBe("");
});

test("Whitespace between block siblings is dropped (no spurious <br>)", () => {
  const tree = parse(
    extendedMarkdownLanguage,
    "# Heading\n\n- item one\n- item two\n\n# Next heading\n",
  );
  const html = renderMarkdownToHtml(tree, { failOnUnknown: true });
  expect(html).toBe(
    "<h1>Heading</h1>" +
      '<ul><li><span class="p">item one</span></li>' +
      '<li><span class="p">item two</span></li></ul>' +
      "<h1>Next heading</h1>",
  );
});

test("Whitespace between paragraphs is preserved as <br/>", () => {
  const tree = parse(extendedMarkdownLanguage, "Hello there\n\nThis is cool\n");
  const html = renderMarkdownToHtml(tree, { failOnUnknown: true });
  expect(html).toBe(
    '<span class="p">Hello there</span>' +
      "<br/><br/>" +
      '<span class="p">This is cool</span>',
  );
});

test("Paragraph between two blocks keeps its surrounding breaks where needed", () => {
  // # heading\n\npara1\n\npara2\n\n# heading2
  // Whitespace adjacent to a paragraph stays (paragraphs are inline);
  // whitespace between two block-level siblings is dropped.
  const tree = parse(
    extendedMarkdownLanguage,
    "# H1\n\npara1\n\npara2\n\n# H2\n",
  );
  const html = renderMarkdownToHtml(tree, { failOnUnknown: true });
  expect(html).toBe(
    "<h1>H1</h1>" +
      "<br/>" +
      '<span class="p">para1</span>' +
      "<br/><br/>" +
      '<span class="p">para2</span>' +
      "<br/>" +
      "<h1>H2</h1>",
  );
});

test("renders at-mentions as plain styled text", () => {
  const tree = parse(extendedMarkdownLanguage, "Hello @PeteSmith");
  const html = renderMarkdownToHtml(tree);
  expect(html).toContain(
    `<span class="sb-at-mention" data-mention-name="PeteSmith"><span class="sb-at-mention-mark">@</span>PeteSmith</span>`,
  );
  expect(html).not.toContain("<a");
});

test("expandMarkdown strips a transcluded page's frontmatter", async () => {
  // A whole-page transclusion splices the target's text in. Its frontmatter
  // is metadata, not content -- and the two-pass widget pipelines round-trip
  // the expanded tree through text, where surviving `---` fences would
  // re-parse mid-document as setext/thematic-break garbage.
  const lang = buildExtendedMarkdownLanguage({});
  const tree = parse(lang, "Before\n![[Other]]\nAfter");
  const space = {
    readRef: async () => ({
      offset: 0,
      text: "---\nreferences:\n- some/file.ts\n---\nTranscluded body",
    }),
  } as unknown as Space;

  const expanded = await expandMarkdown(space, "test", tree, stubSle, {
    taskRefs: "none",
  });

  const roundTripped = renderToText(expanded);
  expect(roundTripped).toContain("Transcluded body");
  expect(roundTripped).not.toContain("references:");
  expect(roundTripped).not.toContain("---");
});

test("Blank table header cells render as empty cells (#178)", () => {
  const tree = parse(
    extendedMarkdownLanguage,
    "| | b |\n|---|---|\n| 1 | 2 |\n",
  );
  const html = renderMarkdownToHtml(tree, { failOnUnknown: true });
  expect(html).toBe(
    "<table><thead><tr><td></td><td>b</td></tr></thead><tr><td>1</td><td>2</td></tr></table>",
  );
});

test("Markdown table cells with long text are marked to wrap", () => {
  const tree = parse(
    extendedMarkdownLanguage,
    "| name | notes |\n|---|---|\n| Shed | Ask about the timber delivery window and the side gate |",
  );
  const html = renderMarkdownToHtml(tree, { failOnUnknown: true });
  expect(html).toContain("<td>Shed</td>");
  expect(html).toContain('<td data-table-cell-wrap="">Ask about');
});

test("Indentation between HTML block tags is not rendered as breaks", () => {
  const tree = parse(
    extendedMarkdownLanguage,
    "<table>\n  <tr>\n    <td>foo</td>\n  </tr>\n</table>",
  );
  expect(renderMarkdownToHtml(tree)).toBe(
    "<table> <tr> <td>foo</td> </tr> </table>",
  );
});

test("A newline between inline elements in an HTML block stays a space", () => {
  const tree = parse(
    extendedMarkdownLanguage,
    "<ul>\n<li><b>a</b>\n<i>b</i></li>\n</ul>",
  );
  const html = renderMarkdownToHtml(tree);
  expect(html).toContain("</b> <i>");
  expect(html).not.toContain("<br");
});

test("Whitespace inside pre in an HTML block is preserved", () => {
  const tree = parse(
    extendedMarkdownLanguage,
    "<div>\n<pre><b>a</b>\n  <b>b</b></pre>\n</div>",
  );
  expect(renderMarkdownToHtml(tree)).toContain(
    "<pre><b>a</b><br/>&nbsp; <b>b</b></pre>",
  );
});
