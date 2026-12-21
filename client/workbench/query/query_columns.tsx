import type { Client } from "../../client.ts";
import { moveBy, removeAt, replaceAt } from "../shared/list_edit.ts";
import { LuaLineInput } from "../shared/lua_line_input.tsx";
import type { QueryBuilder } from "./query_builder.ts";
import { AddButton } from "./query_clauses.tsx";
import type {
  ColumnAdapter,
  ColumnChange,
  ColumnKind,
} from "./query_columns.ts";
import { AttributeSelect } from "./query_filter_editor.tsx";

const KIND_LABELS: Record<ColumnKind, string> = {
  attribute: "Attribute",
  link: "Page link",
  expr: "Expression",
};

export function MoveButtons({
  count,
  i,
  what,
  onMove,
  onRemove,
}: {
  count: number;
  i: number;
  what: string;
  onMove: (d: number) => void;
  onRemove: () => void;
}) {
  return (
    <span className="sb-wbq-move">
      <button
        type="button"
        className="sb-wbq-x"
        aria-label={`Move ${what} up`}
        disabled={i === 0}
        onClick={() => onMove(-1)}
      >
        ↑
      </button>
      <button
        type="button"
        className="sb-wbq-x"
        aria-label={`Move ${what} down`}
        disabled={i === count - 1}
        onClick={() => onMove(1)}
      >
        ↓
      </button>
      <button
        type="button"
        className="sb-wbq-x"
        aria-label={`Remove ${what}`}
        onClick={onRemove}
      >
        ✕
      </button>
    </span>
  );
}

/** A row's Label box (when it has one) and its flag checkboxes */
export function RowExtras({
  label,
  placeholder,
  flags,
  onLabel,
  onFlag,
}: {
  /** null: the row has no label */
  label: string | null;
  placeholder: string;
  flags: [name: string, on: boolean][];
  onLabel: (label: string) => void;
  onFlag: (name: string, on: boolean) => void;
}) {
  return (
    <span className="sb-wbq-extras">
      {label !== null ? (
        <input
          className="sb-wbq-input sb-wbq-header"
          aria-label="Label"
          placeholder={`Label (${placeholder})`}
          value={label}
          onInput={(e) => onLabel(e.currentTarget.value)}
        />
      ) : null}
      {flags.map(([name, on]) => (
        <label key={name} className="sb-wbq-note">
          <input
            type="checkbox"
            checked={on}
            onChange={(e) => onFlag(name, e.currentTarget.checked)}
          />{" "}
          {name}
        </label>
      ))}
    </span>
  );
}

/**
 * A list of columns (or a widget's fields): what each shows, its label and
 * flags, in order. The plain table, the Interactive table and the Board's
 * card fields all edit theirs here, so they look and work the same.
 */
export function ColumnEditor<T>({
  client,
  builder,
  noun,
  items,
  setItems,
  adapter,
  kinds,
  labelled,
  flags,
  names,
  onClear,
}: {
  client: Client;
  builder: QueryBuilder;
  /** What one row is called: "column", "field" */
  noun: string;
  items: T[];
  setItems: (items: T[]) => void;
  adapter: ColumnAdapter<T>;
  /** More than one offers a kind per row */
  kinds: ColumnKind[];
  /** Whether a row can have a label */
  labelled: boolean;
  flags: string[];
  /** The attributes offered for a row showing `current`; by default all */
  names?: (current: string) => string[];
  /** Absent where emptying the list means something else (a widget's default) */
  onClear?: () => void;
}) {
  const Noun = noun[0].toUpperCase() + noun.slice(1);
  const change = (i: number, c: ColumnChange) =>
    setItems(replaceAt(items, i, adapter.apply(items[i], c)));
  return (
    <div className="sb-wbq-columns">
      {items.map((item, i) => {
        const r = adapter.toRow(item, i);
        return (
          <div
            key={r.key}
            className="sb-wbq-column sb-wbq-colcard"
            role="group"
            aria-label={`${Noun} ${r.value}`}
          >
            {kinds.length > 1 ? (
              <select
                className="sb-select sb-wbq-kind"
                aria-label={`Kind of ${noun} ${r.value}`}
                value={r.kind}
                onChange={(e) =>
                  change(i, { kind: e.currentTarget.value as ColumnKind })
                }
              >
                {kinds.map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABELS[k]}
                  </option>
                ))}
              </select>
            ) : null}
            {r.kind === "expr" ? (
              <LuaLineInput
                client={client}
                label={`${Noun} expression`}
                initial={r.value}
                onChange={(value) => change(i, { value })}
              />
            ) : (
              <AttributeSelect
                builder={builder}
                value={r.value}
                withTypes={false}
                names={names?.(r.value)}
                onChange={(value) => change(i, { value })}
              />
            )}
            <MoveButtons
              count={items.length}
              i={i}
              what={noun}
              onMove={(d) => setItems(moveBy(items, i, d))}
              onRemove={() => setItems(removeAt(items, i))}
            />
            <RowExtras
              label={labelled ? r.label : null}
              placeholder={r.kind === "expr" ? "the expression" : r.value}
              flags={flags.map((f) => [f, r.flags[f] === true])}
              onLabel={(label) => change(i, { label })}
              onFlag={(flag, on) => change(i, { flag, on })}
            />
          </div>
        );
      })}
      <div className="sb-wbq-row">
        <AddButton onClick={() => setItems([...items, adapter.create()])}>
          {`+ ${Noun}`}
        </AddButton>
        <AddButton
          onClick={() => setItems([...items, ...adapter.missing(items)])}
        >
          + All schema attributes
        </AddButton>
        {onClear && items.length ? (
          <>
            <span className="sb-wbq-spacer" />
            <button type="button" className="sb-wbq-link" onClick={onClear}>
              Clear all
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}
