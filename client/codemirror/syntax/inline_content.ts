import { syntaxTree } from "@codemirror/language";
import type { EditorState, Range } from "@codemirror/state";
import { Decoration } from "@codemirror/view";
import { parseToRef } from "@silverbulletmd/silverbullet/lib/ref";
import {
  isLocalURL,
  resolveMarkdownLink,
} from "@silverbulletmd/silverbullet/lib/resolve";
import {
  nameFromTransclusion,
  parseTransclusion,
  resolveTransclusionUrl,
} from "@silverbulletmd/silverbullet/lib/transclusion";
import type { Client } from "../../client.ts";
import { aliasIndex } from "../../lib/page_meta.ts";
import { tryRenderLuaDocumentEmbed } from "../../lua_document_editor.ts";
import { parse } from "../../markdown_parser/parse_tree.ts";
import { buildExtendedMarkdownLanguage } from "../../markdown_parser/parser.ts";
import { renderMarkdown } from "../../markdown_renderer/compose.ts";
import { liveContextForClient } from "../../markdown_renderer/compose_client.ts";
import {
  createMediaElement,
  readTransclusionContent,
} from "../../markdown_renderer/inline.ts";
import { transclusionEvent } from "../../space_lua/dependencies.ts";
import {
  decoratorStateField,
  invisibleDecoration,
  isCursorInRange,
  widgetRenderMode,
} from "../util.ts";
import { LoadingWidget } from "../widgets/loading_widget.ts";
import { LuaWidget, OccurrenceKeys } from "../widgets/lua_widget.ts";
import { frontmatterInRange } from "./frontmatter_block.ts";

export function inlineContentPlugin(client: Client) {
  return decoratorStateField(
    (state: EditorState, _tr, range) => {
      const widgets: Range<Decoration>[] = [];
      const keys = range?.keys ?? new OccurrenceKeys();
      const renderMode = widgetRenderMode(client, state);
      if (renderMode === "disabled") {
        return Decoration.set([]);
      }

      syntaxTree(state).iterate({
        from: range?.from,
        to: range?.to,
        enter: ({ type, from, to }) => {
          if (type.name !== "Image") {
            return;
          }

          const text = state.sliceDoc(from, to);

          const transclusion = parseTransclusion(text);
          if (!transclusion) {
            return;
          }
          resolveTransclusionUrl(
            transclusion,
            client.currentPath(),
            client.clientSystem.allKnownFiles,
            aliasIndex(client.ui.viewState.allPages),
          );

          const renderingSyntax =
            client.ui.viewState.uiOptions.markdownSyntaxRendering;
          const cursorIsInRange = isCursorInRange(state, [from, to]);
          if (cursorIsInRange) {
            return;
          }
          if (!renderingSyntax && !cursorIsInRange) {
            widgets.push(invisibleDecoration.range(from, to));
          }

          if (renderMode === "loading") {
            widgets.push(
              Decoration.widget({
                widget: new LoadingWidget(true),
                block: true,
              }).range(from),
            );
            return;
          }

          widgets.push(
            Decoration.widget({
              widget: new LuaWidget({
                client,
                // The resolved target is part of the key: on a cold load the
                // file list arrives after the first render, and a key that only
                // names the source text would keep the unresolved widget
                cacheKey: keys.key(
                  `widget:${client.currentPath()}:${transclusion.url}:${text}`,
                ),
                expressionText: text,
                host: {
                  kind: "transclusion",
                  codeText: text,
                  openRef: parseToRef(transclusion.url),
                },
                callback: async (_body, _page, track) => {
                  // Resolve local URLs (only for markdown links, wikilinks are absolute)
                  if (
                    isLocalURL(transclusion.url) &&
                    transclusion.linktype !== "wikilink"
                  ) {
                    transclusion.url = resolveMarkdownLink(
                      client.currentName(),
                      decodeURI(transclusion.url),
                    );
                  }

                  const event = transclusionEvent(transclusion.url);
                  if (event) track?.(event);
                  try {
                    let content;
                    try {
                      const result = await readTransclusionContent(
                        client.space,
                        transclusion,
                      );
                      const syntaxExtensions = client.config.get(
                        "syntaxExtensions",
                        {},
                      );
                      const mdLang =
                        buildExtendedMarkdownLanguage(syntaxExtensions);
                      const tree = parse(mdLang, result.text, result.offset);
                      if (result.offset === 0 && tree.children) {
                        tree.children = tree.children.filter(
                          (c) => c.type !== "FrontMatter",
                        );
                      }
                      const { node, copyMarkdown } = await renderMarkdown(
                        tree,
                        liveContextForClient(client, {
                          sourcePage: nameFromTransclusion(transclusion),
                          taskRefs: "page",
                          track,
                        }),
                      );
                      content = { html: node, markdown: copyMarkdown };
                    } catch {
                      const embedded = await tryRenderLuaDocumentEmbed(
                        client,
                        transclusion,
                      );
                      if (embedded) {
                        content = embedded;
                      } else {
                        const element = createMediaElement(transclusion);
                        if (!element) {
                          throw new Error(
                            `Unsupported content: ${transclusion.url}`,
                          );
                        }
                        content = { html: element };
                      }
                    }

                    const extraClasses = Array.isArray(
                      (content as any)?.cssClasses,
                    )
                      ? (content as any).cssClasses
                      : [];
                    return {
                      _isWidget: true,
                      display: "block",
                      ...content,
                      cssClasses: ["sb-inline-content", ...extraClasses],
                    };
                  } catch (e: any) {
                    return {
                      _isWidget: true,
                      display: "block",
                      cssClasses: ["sb-inline-content"],
                      markdown: `**Error:** ${e.message}`,
                    };
                  }
                },
              }),
              block: true,
            }).range(from),
          );
        },
      });

      return Decoration.set(widgets, true);
    },
    { keyed: true, pageWide: frontmatterInRange },
  );
}
