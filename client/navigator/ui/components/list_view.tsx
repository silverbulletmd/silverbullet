import { type ComponentChildren, Fragment } from "preact";
import { useEffect, useMemo, useRef } from "preact/hooks";
import { HoverTracker, resolveHover } from "../../../../plug-api/ui/hover.ts";
import { revealInClosest } from "../../../../plug-api/ui/scroll.ts";
import type { RankedRow, RowStates } from "../engine.ts";
import type { Client } from "../../../client.ts";
import type { ActionMeta } from "../../types.ts";
import { RowItem } from "./row_item.tsx";

/** The DOM id of the option at `index` in the list whose id is `listId`. */
export function listOptionId(listId: string, index: number): string {
  return `${listId}-option-${index}`;
}

export function ListView({
  client,
  rows,
  selectedIndex,
  showEmpty,
  emptyText,
  actions,
  actionIcons,
  rowState,
  hasIcon,
  readOnly,
  phrase,
  createRow,
  listId,
  onSelect,
  onAction,
}: {
  client: Client;
  /** An `undefined` entry is the create row's slot -- see `createRow`. */
  rows: (RankedRow | undefined)[];
  selectedIndex: number;
  showEmpty: boolean;
  emptyText?: string;
  actions?: ActionMeta[];
  actionIcons?: (Element | undefined)[];
  rowState?: RowStates;
  hasIcon: boolean;
  readOnly: boolean;
  /** The phrase ranking rows, for matched-character highlighting -- undefined while it's empty. */
  phrase?: string;
  /**
   * Renders the create row, which the list holds a slot for rather than
   * appending: it belongs *second*, under the best match, so one ArrowDown
   * from the top row means "create it instead".
   */
  createRow?: (selected: boolean, optionId?: string) => ComponentChildren;
  /**
   * Makes the list an ARIA listbox with this id, and each row an option, so
   * the filter input can point at the selected row with `aria-activedescendant`.
   */
  listId?: string;
  onSelect?: (index: number) => void;
  onAction: (index: number, actionIndex: number) => void;
}) {
  const selectedRef = useRef<HTMLDivElement>(null);
  // Which row's actions are mounted besides the selected one's. Outside the
  // render tree (see hover.ts), and delegated rather than a listener per row.
  const hover = useMemo(() => new HoverTracker(), []);

  /** The row a DOM node sits in, by identity -- never by position. */
  const rowAt = (node: Element | null | undefined) => {
    const el = node?.closest?.("[data-index]") as HTMLElement | null;
    const index = el?.dataset?.index;
    return index === undefined ? undefined : rows[Number(index)]?.row;
  };

  // Deliberately keyed on the selection alone: a refresh replaces `rows`
  // without moving the selection, and re-revealing there would yank the
  // user's manual scroll position back.
  useEffect(() => {
    revealInClosest(selectedRef.current, ".sb-nav-body");
  }, [selectedIndex]);

  // A new set of rows, or a scroll the pointer didn't ask for: whatever it was
  // over may be gone, and a different row now sits where it is parked.
  useEffect(() => {
    resolveHover(hover, rowAt);
  }, [rows, selectedIndex, hover]);

  if (rows.length === 0) {
    return showEmpty ? (
      <div className="sb-nav-empty">{emptyText ?? "No results"}</div>
    ) : null;
  }

  return (
    <div
      className="sb-nav-list"
      id={listId}
      role={listId ? "listbox" : undefined}
      onPointerOver={(e) => hover.track(e, rowAt)}
      onPointerLeave={() => hover.set(undefined)}
    >
      {rows.map((entry, i) =>
        entry === undefined ? (
          <Fragment key="create">
            {createRow?.(
              i === selectedIndex,
              listId ? listOptionId(listId, i) : undefined,
            )}
          </Fragment>
        ) : (
          <RowItem
            key={i}
            client={client}
            row={entry.row}
            index={i}
            optionId={listId ? listOptionId(listId, i) : undefined}
            selected={i === selectedIndex}
            actions={actions}
            actionIcons={actionIcons}
            hover={hover}
            state={rowState?.byRow?.get(entry.row)}
            hasIcon={hasIcon}
            readOnly={readOnly}
            phrase={phrase}
            segment={entry.segment}
            elRef={i === selectedIndex ? selectedRef : undefined}
            onClick={onSelect ? () => onSelect(i) : undefined}
            onAction={(actionIndex) => onAction(i, actionIndex)}
          />
        ),
      )}
    </div>
  );
}
