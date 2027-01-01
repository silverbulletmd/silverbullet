import type { EditorState, TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { ParseTree } from "@silverbulletmd/silverbullet/lib/tree";
import {
  listItemPosition,
  moveListItemToGap,
} from "../../plugs/editor/outline_ops.ts";
import { parseMarkdown } from "../markdown_parser/parser.ts";
import { lineElement } from "./line_geometry.ts";

export type ListItemSpan = {
  from: number;
  to: number;
  firstLine: number;
  lastLine: number;
};

export type ListDragTarget = {
  item: ListItemSpan;
  siblings: ListItemSpan[];
  index: number;
};

function spanOf(state: EditorState, node: ParseTree): ListItemSpan {
  const from = node.from!;
  const to = node.to!;
  return {
    from,
    to,
    firstLine: state.doc.lineAt(from).number,
    lastLine: state.doc.lineAt(Math.max(from, to - 1)).number,
  };
}

/**
 * Document position of the first content character on a line, skipping
 * indentation and container markers such as blockquotes.
 */
export function lineContentPos(
  lineFrom: number,
  lineText: string,
): number | undefined {
  const prefix = lineText.match(/^\s*(?:>\s*)*/)?.[0].length ?? 0;
  return prefix < lineText.length ? lineFrom + prefix : undefined;
}

export function listDragTargetAt(
  state: EditorState,
  pos: number,
): ListDragTarget | null {
  const tree = parseMarkdown(state.doc.toString());
  const position = listItemPosition(tree, pos);
  if (!position) return null;
  return {
    item: spanOf(state, position.item),
    siblings: position.siblings.map((sibling) => spanOf(state, sibling)),
    index: position.index,
  };
}

export function listDragTargetOnLine(
  state: EditorState,
  lineNumber: number,
): { target: ListDragTarget; itemPos: number } | null {
  if (lineNumber < 1 || lineNumber > state.doc.lines) return null;
  const line = state.doc.line(lineNumber);
  const itemPos = lineContentPos(line.from, line.text);
  if (itemPos === undefined) return null;
  const target = listDragTargetAt(state, itemPos);
  return target ? { target, itemPos } : null;
}

export function dropGapForY(
  y: number,
  blocks: readonly { top: number; bottom: number }[],
  edgeSlop: number,
): number | undefined {
  if (blocks.length === 0) return undefined;
  const firstTop = blocks[0].top;
  const lastBottom = blocks[blocks.length - 1].bottom;
  if (y < firstTop - edgeSlop || y > lastBottom + edgeSlop) return undefined;

  const boundaries = [firstTop];
  for (let i = 1; i < blocks.length; i++) {
    boundaries.push((blocks[i - 1].bottom + blocks[i].top) / 2);
  }
  boundaries.push(lastBottom);

  let best = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i < boundaries.length; i++) {
    const distance = Math.abs(y - boundaries[i]);
    if (distance < bestDistance) {
      best = i;
      bestDistance = distance;
    }
  }
  return best;
}

export function reorderListItem(
  state: EditorState,
  itemPos: number,
  gap: number,
): TransactionSpec | undefined {
  if (state.readOnly) return undefined;
  const text = state.doc.toString();
  const tree = parseMarkdown(text);
  const selection = state.selection.main;
  const result = moveListItemToGap(
    text,
    tree,
    itemPos,
    gap,
    selection.from,
    selection.to,
  );
  if (!result || result === "blocked" || result.text === text) return;

  let prefix = 0;
  const minLength = Math.min(text.length, result.text.length);
  while (prefix < minLength && text[prefix] === result.text[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < minLength - prefix &&
    text[text.length - 1 - suffix] ===
      result.text[result.text.length - 1 - suffix]
  ) {
    suffix++;
  }
  return {
    changes: {
      from: prefix,
      to: text.length - suffix,
      insert: result.text.slice(prefix, result.text.length - suffix),
    },
    selection: { anchor: result.from, head: result.to },
    scrollIntoView: true,
  };
}

export type ListDragHandleOptions = {
  view: EditorView;
  target: ListDragTarget;
  itemPos: number;
  event: PointerEvent;
  onStart: () => void;
  onEnd: (dragged: boolean) => void;
};

const DRAG_THRESHOLD = 4;
const TOUCH_DRAG_THRESHOLD = 8;
const DROP_LINE_CLASS = "sb-list-drop-line";
const DRAGGING_CLASS = "sb-list-dragging";

/** Views with a drag session in progress; a second pointerdown is ignored */
const activeDrags = new WeakSet<EditorView>();

/** The client-coordinate top of each sibling's rendered block */
function siblingBlocks(
  view: EditorView,
  target: ListDragTarget,
): { top: number; bottom: number }[] {
  return target.siblings.map((span) => {
    const first = view.state.doc.line(span.firstLine);
    const last = view.state.doc.line(span.lastLine);
    return {
      top: view.documentTop + view.lineBlockAt(first.from).top,
      bottom: view.documentTop + view.lineBlockAt(last.from).bottom,
    };
  });
}

function gapBoundaryY(
  blocks: readonly { top: number; bottom: number }[],
  gap: number,
): number {
  if (gap === 0) return blocks[0].top;
  if (gap === blocks.length) return blocks[blocks.length - 1].bottom;
  return (blocks[gap - 1].bottom + blocks[gap].top) / 2;
}

/**
 * Starts a pointer drag from a list item's line handle. Nothing is shown or
 * changed until the pointer moves past the drag threshold, so a plain click
 * still opens the line menu. Dropping applies the reorder as one transaction;
 * Escape and pointer cancellation leave the document alone.
 */
export function startListDrag(options: ListDragHandleOptions): void {
  const { view, target, itemPos, event, onStart, onEnd } = options;
  if (activeDrags.has(view)) return;
  const touch = event.pointerType === "touch";
  if (
    view.state.readOnly ||
    (event.pointerType !== "mouse" && !touch) ||
    event.button !== 0
  ) {
    onEnd(false);
    return;
  }
  activeDrags.add(view);

  const pointerId = event.pointerId;
  const threshold = touch ? TOUCH_DRAG_THRESHOLD : DRAG_THRESHOLD;
  const startX = event.clientX;
  const startY = event.clientY;
  let started = false;
  let finished = false;
  let currentGap: number | undefined;
  let indicator: HTMLElement | undefined;

  const cleanup = () => {
    document.removeEventListener("pointermove", onPointerMove, true);
    document.removeEventListener("pointerup", onPointerUp, true);
    document.removeEventListener("pointercancel", onPointerCancel, true);
    document.removeEventListener("keydown", onKeyDown, true);
    indicator?.remove();
    indicator = undefined;
    for (const line of view.contentDOM.querySelectorAll(
      `.cm-line.${DRAGGING_CLASS}`,
    )) {
      line.classList.remove(DRAGGING_CLASS);
    }
  };

  const stop = (dragged: boolean) => {
    if (finished) return;
    finished = true;
    activeDrags.delete(view);
    cleanup();
    onEnd(dragged);
  };

  const preview = (clientY: number) => {
    const blocks = siblingBlocks(view, target);
    currentGap = dropGapForY(clientY, blocks, view.defaultLineHeight);
    if (!indicator) return;
    if (
      currentGap === undefined ||
      currentGap === target.index ||
      currentGap === target.index + 1
    ) {
      indicator.hidden = true;
      return;
    }
    const scroller = view.scrollDOM.getBoundingClientRect();
    const content = view.contentDOM.getBoundingClientRect();
    const boundary = gapBoundaryY(blocks, currentGap);
    indicator.style.left = `${
      content.left - scroller.left + view.scrollDOM.scrollLeft
    }px`;
    indicator.style.width = `${content.width}px`;
    indicator.style.top = `${
      boundary - scroller.top + view.scrollDOM.scrollTop - 1
    }px`;
    indicator.hidden = false;
  };

  const begin = () => {
    started = true;
    onStart();
    for (
      let lineNo = target.item.firstLine;
      lineNo <= target.item.lastLine;
      lineNo++
    ) {
      lineElement(view, view.state.doc.line(lineNo))?.classList.add(
        DRAGGING_CLASS,
      );
    }
    indicator = document.createElement("div");
    indicator.className = DROP_LINE_CLASS;
    indicator.hidden = true;
    view.scrollDOM.appendChild(indicator);
  };

  const onPointerMove = (moveEvent: PointerEvent) => {
    if (finished || moveEvent.pointerId !== pointerId) return;
    if (!started) {
      if (
        Math.abs(moveEvent.clientX - startX) <= threshold &&
        Math.abs(moveEvent.clientY - startY) <= threshold
      ) {
        return;
      }
      begin();
    }
    preview(moveEvent.clientY);
  };

  const onPointerUp = (upEvent: PointerEvent) => {
    if (finished || upEvent.pointerId !== pointerId) return;
    if (!touch && upEvent.button !== 0) return;
    if (!started) {
      stop(false);
      return;
    }
    preview(upEvent.clientY);
    const gap = currentGap;
    const spec =
      gap === undefined ? undefined : reorderListItem(view.state, itemPos, gap);
    stop(true);
    if (spec) view.dispatch(spec);
  };

  const onPointerCancel = (cancelEvent: PointerEvent) => {
    if (cancelEvent.pointerId !== pointerId) return;
    stop(true);
  };

  const onKeyDown = (keyEvent: KeyboardEvent) => {
    if (keyEvent.key !== "Escape") return;
    keyEvent.preventDefault();
    keyEvent.stopPropagation();
    stop(true);
  };

  document.addEventListener("pointermove", onPointerMove, true);
  document.addEventListener("pointerup", onPointerUp, true);
  document.addEventListener("pointercancel", onPointerCancel, true);
  document.addEventListener("keydown", onKeyDown, true);
}
