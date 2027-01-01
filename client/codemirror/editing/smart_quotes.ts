import { syntaxTree } from "@codemirror/language";
import { EditorSelection } from "@codemirror/state";
import type { KeyBinding } from "@codemirror/view";
import type { SmartQuotesConfig } from "../../../plug-api/types/config.ts";
import type { Client } from "../../client.ts";
import { isInsideLuaDirective } from "../../space_lua/directive_scan.ts";

const straightQuoteContexts = [
  "CommentMarkerBlock",
  "CodeBlock",
  "CodeText",
  "FencedCode",
  "InlineCode",
  "FrontMatterCode",
  "Attribute",
  "LuaDirective",
  "HTMLTag",
  "WikiLink",
  "LinkTitle",
  "URL",
];

/**
 * Text-based fallback for constructs that have not been closed yet while
 * typing left-to-right (so the syntax tree does not contain their node yet):
 * unclosed inline code backticks, HTML tags, wiki links (`[[`), and markdown
 * link destinations/titles (`](`).
 */
export function isInUnclosedStraightQuoteContext(textBefore: string): boolean {
  let codeTicks = 0;
  let inHtmlTag = false;
  let inWikiLink = false;
  let linkParenDepth = 0;

  for (let i = 0; i < textBefore.length; i++) {
    const ch = textBefore[i];

    if (codeTicks > 0) {
      if (ch === "`") {
        let count = 1;
        while (i + count < textBefore.length && textBefore[i + count] === "`") {
          count++;
        }
        if (count === codeTicks) {
          codeTicks = 0;
        }
        i += count - 1;
      }
      continue;
    }

    if (ch === "\\") {
      i++;
      continue;
    }

    if (ch === "`") {
      let count = 1;
      while (i + count < textBefore.length && textBefore[i + count] === "`") {
        count++;
      }
      codeTicks = count;
      i += count - 1;
      continue;
    }

    if (inWikiLink) {
      if (ch === "]" && textBefore[i + 1] === "]") {
        inWikiLink = false;
        i++;
      }
      continue;
    }

    if (linkParenDepth > 0) {
      if (ch === "(") {
        linkParenDepth++;
      } else if (ch === ")") {
        linkParenDepth--;
      }
      continue;
    }

    if (ch === "<") {
      inHtmlTag = true;
    } else if (ch === ">") {
      inHtmlTag = false;
    } else if (ch === "[" && textBefore[i + 1] === "[") {
      inWikiLink = true;
      i++;
    } else if (ch === "]" && textBefore[i + 1] === "(") {
      linkParenDepth = 1;
      i++;
    }
  }

  return codeTicks > 0 || inHtmlTag || inWikiLink || linkParenDepth > 0;
}

// TODO: Add support for selection (put quotes around or create blockquote block?)
function keyBindingForQuote(
  originalQuote: string,
  left: string,
  right: string,
): KeyBinding {
  return {
    any: (target, event): boolean => {
      // Moving this check here rather than using the regular "key" property because
      // for some reason the "ä" key is not recognized as a quote key by CodeMirror.
      if (event.key !== originalQuote) {
        return false;
      }
      const cursorPos = target.state.selection.main.from;
      const chBefore = target.state.sliceDoc(cursorPos - 1, cursorPos);

      let node = syntaxTree(target.state).resolveInner(cursorPos);
      while (node) {
        if (
          straightQuoteContexts.find((sqc) => sqc.startsWith(node.type.name))
        ) {
          return false;
        }
        if (node.parent) {
          node = node.parent;
        } else {
          break;
        }
      }

      // Text-based fallback: detect unclosed constructs while typing
      // left-to-right (inline code, HTML tags, wiki links, link titles)
      const line = target.state.doc.lineAt(cursorPos);
      const textBefore = target.state.sliceDoc(line.from, cursorPos);
      if (isInUnclosedStraightQuoteContext(textBefore)) {
        return false;
      }
      // Same for `${…}`: an unterminated Lua string stops the parser from
      // recognizing the directive, so the closing quote would turn smart
      if (isInsideLuaDirective(line.text, cursorPos - line.from)) {
        return false;
      }

      const changes = target.state.changeByRange((range) => {
        if (!range.empty) {
          return {
            changes: [
              { insert: left, from: range.from },
              { insert: right, from: range.to },
            ],
            range: EditorSelection.range(
              range.anchor + left.length,
              range.head + left.length,
            ),
          };
        } else {
          const quote =
            /\W/.exec(chBefore) && !/[!?,.\-=“]/.exec(chBefore) ? left : right;

          return {
            changes: {
              insert: quote,
              from: cursorPos,
            },
            range: EditorSelection.cursor(range.anchor + quote.length),
          };
        }
      });
      target.dispatch(changes);

      return true;
    },
  };
}

export function createSmartQuoteKeyBindings(client: Client): KeyBinding[] {
  const smartQuotes = client.config.get<SmartQuotesConfig>("smartQuotes", {
    enabled: true,
    double: { left: "“", right: "”" },
    single: { left: "‘", right: "’" },
  });
  if (smartQuotes.enabled === false) {
    return [];
  }
  return [
    keyBindingForQuote(
      '"',
      smartQuotes.double!.left!,
      smartQuotes.double!.right!,
    ),
    keyBindingForQuote(
      "'",
      smartQuotes.single!.left!,
      smartQuotes.single!.right!,
    ),
  ];
}
