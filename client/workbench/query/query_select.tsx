import { Icon, iconSvg, useFitCollapse } from "@silverbulletmd/silverbullet/ui";
import { useRef } from "preact/hooks";
import {
  type PopupEntry,
  togglePopupMenu,
} from "../../components/popup_menu.ts";
import { openRef } from "../shared/action.ts";
import { replaceAt } from "../shared/list_edit.ts";
import { LuaLineInput } from "../shared/lua_line_input.tsx";
import { AddButton, Clause, type RowProps } from "./query_clauses.tsx";
import { tableAdapter } from "./query_columns.ts";
import { ColumnEditor } from "./query_columns.tsx";
import {
  changeGroupColumn,
  changeSelectMode,
  GROUP_KEY_CHOICE,
  isGrouped,
  removeGroupColumn,
} from "./query_edits.ts";
import { AttributeSelect } from "./query_filter_editor.tsx";
import { sourceType } from "./query_from.ts";
import {
  type GroupColumn,
  newId,
  objectVar,
  type TableColumn,
} from "./query_model.ts";
import { aggregateChoices } from "./query_source.ts";
import { loadTemplates, templatesFor } from "./query_templates.ts";
import { WidgetOptionsForm } from "./query_widget_form.tsx";
import { loadQueryWidgets, type QueryWidgetDef } from "./query_widgets.ts";

function TableColumns({ client, builder, model }: RowProps) {
  if (model.select.mode !== "table") return null;
  const columns = model.select.columns;
  const setColumns = (next: TableColumn[]) =>
    builder.update((m) => ({ ...m, select: { mode: "table", columns: next } }));
  return (
    <ColumnEditor
      client={client}
      builder={builder}
      noun="column"
      items={columns}
      setItems={setColumns}
      adapter={tableAdapter(
        objectVar(model),
        builder.firstAttribute(),
        builder.attributes,
      )}
      kinds={["attribute", "link", "expr"]}
      labelled={true}
      flags={[]}
      onClear={() => {
        builder.update(
          (m) => ({ ...m, select: { mode: "table", columns: [] } }),
          { undoable: true },
        );
        client.ui.flashNotification("Cleared the columns", "info", {
          actions: [{ name: "Undo", run: () => void builder.undo() }],
        });
      }}
    />
  );
}

function ListTemplate({ client, builder, model }: RowProps) {
  if (model.select.mode !== "list") return null;
  const list = model.select.list;
  const custom = "custom" in list;
  const templates = templatesFor(
    loadTemplates(client),
    sourceType(model.source),
  );
  // A template the query names that the space doesn't define (any more)
  const chosen = custom
    ? undefined
    : templates.find((t) => t.id === list.template);
  const missing = !custom && !chosen ? list.template : null;
  const setList = (next: typeof list) =>
    builder.update((m) => ({ ...m, select: { mode: "list", list: next } }));
  const insert = (text: string) =>
    custom && setList({ custom: list.custom + text });

  return (
    <div className="sb-wbq-columns">
      <div className="sb-wbq-row">
        <span className="sb-wbq-note">Template</span>
        <select
          className="sb-select"
          aria-label="Template"
          value={custom ? "custom" : list.template}
          onChange={(e) => {
            const v = e.currentTarget.value;
            setList(
              v === "custom"
                ? { custom: `* [[\${${builder.firstAttribute()}}]]` }
                : { template: v },
            );
          }}
        >
          {missing ? <option value={missing}>{missing}</option> : null}
          {templates.map((t) => (
            <option key={t.id} value={t.id} title={t.description}>
              {t.id}
            </option>
          ))}
          <option value="custom">Custom template…</option>
        </select>
        {chosen?.definition ? (
          <button
            type="button"
            className="sb-wbq-link"
            onClick={() => void openRef(client, chosen.definition!)}
          >
            Go to definition
          </button>
        ) : null}
      </div>
      {chosen?.description ? (
        <span className="sb-wbq-note">{chosen.description}</span>
      ) : null}
      {custom ? (
        <>
          <input
            className="sb-wbq-input sb-wbq-wide"
            aria-label="Custom template"
            value={list.custom}
            onInput={(e) => setList({ custom: e.currentTarget.value })}
          />
          <div className="sb-wbq-row">
            <span className="sb-wbq-note">Insert</span>
            {builder.offeredAttributes().map((f) => (
              <button
                key={f.name}
                type="button"
                className="sb-wbq-chip"
                onClick={() => insert(`\${${f.name}}`)}
              >
                {f.name}
              </button>
            ))}
            <span className="sb-wbq-note">as link</span>
            {builder
              .offeredAttributes()
              .filter((f) =>
                ["text", "pagelink"].includes(builder.typeOf(f.name)),
              )
              .map((f) => (
                <button
                  key={f.name}
                  type="button"
                  className="sb-wbq-chip sb-wbq-chip-off"
                  onClick={() => insert(`[[\${${f.name}}]]`)}
                >
                  [[{f.name}]]
                </button>
              ))}
          </div>
        </>
      ) : null}
    </div>
  );
}

function GroupColumns({ client, builder, model }: RowProps) {
  const aggregates = aggregateChoices(client);
  const setColumns = (next: GroupColumn[]) =>
    builder.update((m) => ({ ...m, groupColumns: next }));
  const patch = (i: number, c: GroupColumn) =>
    setColumns(replaceAt(model.groupColumns, i, c));

  return (
    <div className="sb-wbq-columns">
      {model.groupColumns.map((c, i) => (
        <div
          key={c.id}
          className="sb-wbq-column sb-wbq-aggcol"
          role="group"
          aria-label={`Column ${c.header || (c.kind === "agg" ? c.agg : c.attribute)}`}
        >
          <input
            className="sb-wbq-input sb-wbq-header"
            aria-label="Header"
            value={c.header}
            onInput={(e) => patch(i, { ...c, header: e.currentTarget.value })}
          />
          <select
            className="sb-select"
            aria-label="Aggregate"
            value={c.kind === "key" ? GROUP_KEY_CHOICE : c.agg}
            onChange={(e) =>
              patch(
                i,
                changeGroupColumn(
                  model,
                  c,
                  e.currentTarget.value,
                  builder.firstAttribute(),
                ),
              )
            }
          >
            <option value={GROUP_KEY_CHOICE}>group key</option>
            {aggregates.map((a) => (
              <option key={a.name} value={a.name} title={a.description}>
                {a.name}
              </option>
            ))}
          </select>
          {c.kind === "key" ? (
            model.group.length > 1 ? (
              <select
                className="sb-select"
                aria-label="Group key"
                value={c.attribute}
                onChange={(e) =>
                  patch(i, { ...c, attribute: e.currentTarget.value })
                }
              >
                {model.group.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
              </select>
            ) : null
          ) : (
            <>
              <AttributeSelect
                builder={builder}
                value={c.attribute}
                withTypes={false}
                onChange={(attribute) => patch(i, { ...c, attribute })}
              />
              {c.agg === "array_agg" ? (
                <label className="sb-wbq-note">
                  <input
                    type="checkbox"
                    checked={c.sorted}
                    onChange={(e) =>
                      patch(i, { ...c, sorted: e.currentTarget.checked })
                    }
                  />{" "}
                  sorted
                </label>
              ) : null}
              <LuaLineInput
                client={client}
                label="Only where"
                initial={c.where ?? ""}
                placeholder="only where…"
                onChange={(where) =>
                  patch(i, { ...c, where: where || undefined })
                }
              />
            </>
          )}
          <button
            type="button"
            className="sb-wbq-x"
            aria-label="Remove column"
            onClick={() => builder.update((m) => removeGroupColumn(m, c.id))}
          >
            ✕
          </button>
        </div>
      ))}
      <div className="sb-wbq-row">
        <AddButton
          onClick={() =>
            setColumns([
              ...model.groupColumns,
              {
                id: newId(),
                header: "",
                kind: "agg",
                agg: "count",
                attribute: builder.firstAttribute(),
                sorted: false,
              },
            ])
          }
        >
          + Column
        </AddButton>
        <span className="sb-wbq-note">
          Each column is a group key or an aggregate.
        </span>
      </div>
    </div>
  );
}

type DisplayChoice = {
  label: string;
  icon?: string;
  on: boolean;
  disabled?: boolean;
  title?: string;
  /** Opens a menu instead of picking itself */
  menu?: boolean;
  onPick: (button: HTMLElement) => void;
};

/**
 * Table, List and Widget, each with an icon. When the row doesn't fit, only
 * the picked choice keeps its label; the others show their icon, with the
 * label as tooltip and accessible name.
 */
function DisplayAs({ choices }: { choices: DisplayChoice[] }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const fit = useFitCollapse(
    wrapRef,
    barRef,
    choices.map((c) => c.label).join(" "),
  );
  const narrow = fit !== "full";
  return (
    <div className="sb-segments-wrap sb-wbq-display" ref={wrapRef}>
      <div
        ref={barRef}
        role="radiogroup"
        aria-label="Display as"
        className={`sb-segments${narrow ? " sb-segments-narrow" : ""}`}
      >
        {choices.map((c) => (
          <button
            key={c.menu ? "menu" : c.label}
            type="button"
            role="radio"
            aria-haspopup={c.menu ? "menu" : undefined}
            aria-checked={c.on}
            aria-label={c.label}
            disabled={c.disabled}
            title={c.title ?? (narrow && !c.on ? c.label : undefined)}
            className={`sb-segment${c.icon ? " sb-segment-iconed" : ""}${c.on ? " sb-segment-active" : ""}`}
            onClick={(e) => c.onPick(e.currentTarget)}
          >
            {c.icon ? <Icon name={c.icon} class="sb-segment-icon" /> : null}
            <span className="sb-segment-label">{c.label}</span>
            {c.menu ? (
              <Icon name="chevron-down" size={12} class="sb-segment-chevron" />
            ) : null}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The widgets under their category headings, uncategorized ones last */
function widgetMenu(
  widgets: QueryWidgetDef[],
  current: string | undefined,
): PopupEntry[] {
  const groups = new Map<string, QueryWidgetDef[]>();
  for (const w of widgets) {
    const category = w.category ?? "Other";
    groups.set(category, [...(groups.get(category) ?? []), w]);
  }
  const names = [...groups.keys()].sort((a, b) =>
    a === "Other" ? 1 : b === "Other" ? -1 : a.localeCompare(b),
  );
  return names.flatMap((name, i): PopupEntry[] => [
    ...(i > 0 ? [{ kind: "separator" as const }] : []),
    { kind: "info", text: name },
    ...groups.get(name)!.map(
      (w): PopupEntry => ({
        kind: "item",
        id: w.name,
        label: w.label,
        icon: iconSvg(w.icon ?? "layout-grid", { size: 16 }),
        current: w.name === current,
      }),
    ),
  ]);
}

export function SelectRow(props: RowProps) {
  const { client, builder, model } = props;
  const grouped = isGrouped(model);
  const mode = grouped ? "table" : model.select.mode;
  const widgets = loadQueryWidgets(client);
  const current =
    model.select.mode === "widget" && !grouped ? model.select : null;
  const def = current
    ? widgets.find((w) => w.name === current.widget)
    : undefined;
  const pick = (m: "table" | "list" | QueryWidgetDef) =>
    builder.update((x) =>
      changeSelectMode(
        x,
        typeof m === "string" ? m : { widget: m },
        builder.attributes,
        loadTemplates(client),
        typeof m === "string" ? undefined : builder.rememberedWidget(m.name),
      ),
    );
  const groupedTitle = "Grouped results are always a table";

  return (
    <Clause label="Display as">
      <DisplayAs
        choices={[
          {
            label: "Table",
            icon: "table",
            on: mode === "table",
            onPick: () => pick("table"),
          },
          {
            label: "List",
            icon: "list",
            on: mode === "list",
            disabled: grouped,
            title: grouped ? groupedTitle : undefined,
            onPick: () => pick("list"),
          },
          {
            label: current ? (def?.label ?? current.widget) : "Widget",
            icon: current ? (def?.icon ?? "layout-grid") : "layout-grid",
            on: current !== null,
            disabled: grouped || widgets.length === 0,
            title: grouped ? groupedTitle : undefined,
            menu: true,
            onPick: (button) =>
              togglePopupMenu(button, widgetMenu(widgets, current?.widget), {
                className: "sb-widget-menu",
                align: "start",
                onPick: (name) => {
                  const w = widgets.find((x) => x.name === name);
                  if (w) pick(w);
                },
              }),
          },
        ]}
      />
      {grouped ? (
        <GroupColumns {...props} />
      ) : current ? (
        <div className="sb-wbq-columns">
          {def ? (
            <>
              {def.description ? (
                <span className="sb-wbq-note">{def.description}</span>
              ) : null}
              <WidgetOptionsForm {...props} def={def} />
            </>
          ) : (
            <span className="sb-wbq-warn">
              No widget named {current.widget} is defined; its options are kept
              as written.
            </span>
          )}
        </div>
      ) : mode === "table" ? (
        <TableColumns {...props} />
      ) : (
        <ListTemplate {...props} />
      )}
    </Clause>
  );
}
