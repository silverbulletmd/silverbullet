import { iconsLoaded, loadIcons } from "../../../plug-api/ui/icons/registry.ts";
import {
  type ParseTree,
  renderToText,
} from "@silverbulletmd/silverbullet/lib/tree";
import * as TagConstants from "../../../plugs/index/constants.ts";
import { bakeSectionsInText } from "../../baked_sections/bake.ts";
import type { Client } from "../../client.ts";
import type { ClientCore } from "../../client_core.ts";
import { aliasIndex } from "../../lib/page_meta.ts";
import { wikiLink } from "../../lib/wiki_link.ts";
import { parse } from "../../markdown_parser/parse_tree.ts";
import { buildExtendedMarkdownLanguage } from "../../markdown_parser/parser.ts";
import {
  applyChrome,
  expandMarkdownStatic,
  portableMarkdown,
  renderMarkdownStatic,
  renderValue,
} from "../../markdown_renderer/compose.ts";
import {
  liveContextForClient,
  staticContextForClient,
} from "../../markdown_renderer/compose_client.ts";
import {
  expandMarkdown,
  type MarkdownExpandOptions,
  type TaskRefs,
} from "../../markdown_renderer/inline.ts";
import {
  type MarkdownRenderOptions,
  renderMarkdownToHtml,
} from "../../markdown_renderer/markdown_render.ts";
import {
  jsonToMDTable,
  refCellTransformer,
} from "../../markdown_renderer/result_render.ts";
import { renderMarkdownSummary } from "../../markdown_renderer/summary.ts";
import { isWidgetValue } from "../../space_lua/fragment.ts";
import { jsToLuaValue } from "../../space_lua/runtime.ts";
import type { SysCallMapping } from "../system.ts";

export function markdownSyscalls(client: ClientCore): SysCallMapping {
  return {
    "markdown.parseMarkdown": {
      callback: (_ctx, text: string): ParseTree => {
        return parse(markdownLanguageWithUserExtensions(client), text);
      },
      description: "Parses Markdown text into a syntax tree.",
      parameters: [
        { name: "text", type: "string", description: "Markdown source." },
      ],
      returns: [{ type: "table", description: "Parsed Markdown tree." }],
      examples: [{ code: 'local tree = markdown.parseMarkdown("# Title")' }],
    },
    "markdown.renderParseTree": {
      callback: (_ctx, tree: ParseTree): string => {
        return renderToText(tree);
      },
      description: "Renders a Markdown syntax tree back to source text.",
      parameters: [
        { name: "tree", type: "table", description: "Markdown syntax tree." },
      ],
      returns: [{ type: "string", description: "Rendered Markdown." }],
      examples: [
        {
          code: 'local tree = markdown.parseMarkdown("# Title")\nprint(markdown.renderParseTree(tree))',
        },
      ],
    },
    "markdown.expandMarkdown": {
      callback: async (
        _ctx,
        treeOrText: ParseTree | string,
        options: SyscallExpandOptions = {},
      ): Promise<ParseTree | string> => {
        const outputString = typeof treeOrText === "string";
        if (typeof treeOrText === "string") {
          treeOrText = parse(
            markdownLanguageWithUserExtensions(client),
            treeOrText,
          );
        }
        const { rewriteTasks, expandLuaDirectives, pageName, ...switches } =
          options;
        // The caller's text is the source of `pageName`, by default the open page
        const taskRefs: TaskRefs = rewriteTasks === false ? "none" : "page";
        const result =
          expandLuaDirectives === false
            ? await expandMarkdownWithClient(
                client,
                treeOrText,
                { ...switches, taskRefs },
                pageName,
              )
            : await expandMarkdownStatic(
                treeOrText,
                staticContextForClient(client, {}, taskRefs, pageName),
                switches,
              );
        if (outputString) {
          return renderToText(result);
        } else {
          return result;
        }
      },
      description:
        "Expands Markdown transclusions, Lua directives, and task references. Directive results are written as Markdown, or as HTML for widgets without Markdown (event handlers are dropped).",
      signatures: [
        "markdown.expandMarkdown(text, options?)",
        "markdown.expandMarkdown(tree, options?)",
      ],
      parameters: [
        { name: "textOrTree", description: "Markdown text or parsed tree." },
        {
          name: "options",
          type: "table",
          description:
            "Expansion switches: expandTransclusions, expandLuaDirectives, and rewriteTasks. All default to true. widgets = false writes a widget without Markdown as `[widget]` instead of HTML. pageName: the page the text comes from, which directives run as (default: the open page).",
          optional: true,
        },
      ],
      returns: [
        { description: "Expanded text or tree, matching the input form." },
      ],
      examples: [
        {
          code: 'local expanded = markdown.expandMarkdown("This is some Lua: ${1 + 2}")',
        },
      ],
    },
    "widget.markdownSummary": {
      callback: (
        _ctx,
        text: string,
        options: { sourcePage?: string; maxChars?: number } = {},
      ) => {
        const html = renderMarkdownSummary(
          text,
          {
            page: options.sourcePage ?? client.currentName(),
            files: client.clientSystem.allKnownFiles,
            aliases: aliasIndex(client.allPages()),
            language: markdownLanguageWithUserExtensions(client),
          },
          options.maxChars === undefined || !Number.isFinite(options.maxChars)
            ? undefined
            : Math.floor(options.maxChars),
        );
        // The portable copy must keep literal expression syntax inert when pasted.
        return jsToLuaValue({
          _isWidget: true,
          html,
          markdown: html.replaceAll("$", "&#36;"),
        });
      },
      description:
        "Creates an inline Markdown summary widget. Expressions are never evaluated.",
      parameters: [
        { name: "text", type: "string", description: "Markdown source." },
        {
          name: "options",
          type: "table",
          optional: true,
          description:
            "sourcePage: page for relative links (defaults to the current page). maxChars: maximum visible characters, including an ellipsis (defaults to 160).",
        },
      ],
      returns: [{ type: "table", description: "An inline widget." }],
    },
    "markdown.markdownToHtml": {
      callback: (_ctx, text: string, options: MarkdownRenderOptions = {}) => {
        if (!options.resolveTagHref) {
          options.resolveTagHref = (tagName: string) => {
            return (
              client.config.get<string | null>(
                ["tags", tagName, "tagPage"],
                null,
              ) ?? TagConstants.tagPrefix + tagName
            );
          };
        }
        const render = () => {
          if (options.expand) {
            const ctx = staticContextForClient(client, options, "page");
            return renderMarkdownStatic(text, ctx);
          }
          return renderMarkdownToHtml(
            parse(markdownLanguageWithUserExtensions(client), text),
            options,
          );
        };
        // Rendered HTML is static: icons can't fill in after the fact
        if (iconsLoaded()) return render();
        return loadIcons().then(render);
      },
      description: "Renders Markdown text to HTML.",
      parameters: [
        { name: "text", type: "string", description: "Markdown source." },
        {
          name: "options",
          type: "table",
          description:
            "HTML rendering options. `expand = true` first expands transclusions and Lua directives, as `markdown.expandMarkdown` does.",
          optional: true,
        },
      ],
      returns: [{ type: "string", description: "Rendered HTML." }],
      examples: [{ code: 'local html = markdown.markdownToHtml("# Title")' }],
    },
    "markdown.link": {
      callback: (_ctx, target: unknown, alias?: string) =>
        wikiLink(target, alias),
      description:
        "Markdown for a wiki link: to a page, to an object by its ref, or to a page or ref given as a string. When `alias` is omitted, uses `target.displayName` if present, or the page name for a position ref (`Page@123`). Nothing when there's nothing to link to, so a missing attribute leaves an empty table cell.",
      parameters: [
        {
          name: "target",
          type: "any",
          description:
            "A page object (linked by its name), any other object (linked by its ref), or a page name or ref.",
        },
        {
          name: "alias",
          type: "string",
          description: "Text to show instead of the target.",
          optional: true,
        },
      ],
      returns: [{ type: "string", description: "The link, or nil." }],
      examples: [
        { code: "markdown.link(p)" },
        { code: 'markdown.link("Books/Dune", "Dune")' },
      ],
    },
    "markdown.objectsToTable": {
      callback: (
        _ctx,
        data: any[],
        options: {
          renderCell?: (val: any, key: string) => Promise<any> | any;
        } = {},
      ) => {
        return jsonToMDTable(data, options.renderCell || refCellTransformer);
      },
      description: "Formats a list of objects as a Markdown table.",
      parameters: [
        { name: "data", type: "table", description: "Rows to render." },
        {
          name: "options",
          type: "table",
          description: "Optional renderCell callback.",
          optional: true,
        },
      ],
      returns: [{ type: "string", description: "Markdown table." }],
      examples: [
        {
          code: 'local tableText = markdown.objectsToTable({{name = "Pete", age = 20}})',
        },
      ],
    },
  };
}

/** The Markdown syscalls that render in the live editor's context. */
export function markdownUiSyscalls(client: Client): SysCallMapping {
  return {
    "lua:widget.toMarkdown": {
      callback: async (ctx, w: unknown): Promise<string> => {
        if (typeof w !== "string" && !isWidgetValue(w)) return "";
        const render = liveContextForClient(client);
        // Called while rendering: nest inside that render, so a widget that
        // converts itself stops at the depth limit and shares the Lua budget
        const thread = ctx.sf?.threadState;
        const result = await portableMarkdown(
          w,
          thread?.renderDepth === undefined
            ? render
            : {
                ...render,
                depth: thread.renderDepth + 1,
                budget: thread.budget ?? render.budget,
              },
        );
        return result.ok ? result.markdown : "";
      },
      description:
        'Returns a widget\'s Markdown: the text Copy as Markdown and Bake into page use. HTML-only widgets give "".',
      parameters: [
        { name: "w", type: "any", description: "A widget or string." },
      ],
      returns: [{ type: "string" }],
    },
    "markdown.renderToDom": {
      callback: async (_ctx, value: unknown): Promise<HTMLElement> => {
        const rendered = await renderValue(value, liveContextForClient(client));
        applyChrome(rendered.node, rendered.chrome);
        return rendered.node;
      },
      description:
        "Renders a Markdown string or a widget to a live DOM node (Space Lua only).",
      parameters: [
        {
          name: "value",
          type: "any",
          description: "Markdown string or widget.",
        },
      ],
      returns: [{ type: "any", description: "DOM node." }],
    },
    // Re-bake every baked section (`<!--#lua EXPR -->` … `<!--/lua-->`) in
    // `text` and return the updated markdown. Pure transform (no editor) — the
    // text-level counterpart of the "Baked Sections: Update" command. `pageName`
    // sets the `currentPage` context for the evaluated expressions.
    "markdown.bakeSections": {
      callback: (_ctx, text: string, pageName?: string): Promise<string> => {
        return bakeSectionsInText(client, text, pageName);
      },
      description:
        "Re-evaluates all baked Lua sections in Markdown text. Sections that error or only render as HTML are left unchanged.",
      parameters: [
        {
          name: "text",
          type: "string",
          description: "Markdown containing baked sections.",
        },
        {
          name: "pageName",
          type: "string",
          description: "Page used as currentPage during evaluation.",
          optional: true,
        },
      ],
      returns: [
        {
          type: "string",
          description: "Markdown with updated baked section bodies.",
        },
      ],
      examples: [
        {
          code: 'local text = "Total: <!--#lua 1 + 2 -->\\nold\\n<!--/lua-->"\nprint(markdown.bakeSections(text))',
        },
      ],
    },
  };
}

function markdownLanguageWithUserExtensions(client: ClientCore) {
  return buildExtendedMarkdownLanguage(
    client.config.get("syntaxExtensions", {}),
  );
}

// The documented syscall options; `rewriteTasks` maps to `TaskRefs`
type SyscallExpandOptions = {
  expandTransclusions?: boolean;
  expandLuaDirectives?: boolean;
  rewriteTasks?: boolean;
  widgets?: boolean;
  pageName?: string;
};

function expandMarkdownWithClient(
  client: ClientCore,
  tree: ParseTree,
  options: MarkdownExpandOptions,
  pageName = client.currentName(),
) {
  return expandMarkdown(
    client.space,
    pageName,
    tree,
    client.clientSystem.spaceLuaEnv,
    {
      ...options,
      syntaxExtensions: client.config.get("syntaxExtensions", {}),
    },
  );
}
