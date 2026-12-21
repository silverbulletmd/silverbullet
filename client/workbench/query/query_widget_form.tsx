import { moveBy, removeAt, replaceAt } from "../shared/list_edit.ts";
import type { RowProps } from "./query_clauses.tsx";
import { fieldAdapter } from "./query_columns.ts";
import { ColumnEditor, MoveButtons, RowExtras } from "./query_columns.tsx";
import { AttributeSelect } from "./query_filter_editor.tsx";
import {
  attributeChoices,
  isRecord,
  LuaSource,
  type OptionValue,
  type WidgetSelect,
} from "./query_model.ts";
import {
  AUTO,
  attributeChoice,
  attributeNames,
  entryValue,
  fromAttributeChoice,
  OFF,
  setEntryProp,
  setHour,
  setWidgetOption,
  toggleListValue,
  valuesAttribute,
} from "./query_widget_form.ts";
import type {
  OptionControl,
  QueryWidgetDef,
  WidgetOptionDef,
} from "./query_widgets.ts";

/** At most this many values are offered as lanes to add */
const VALUE_CHOICES = 30;

type FormProps = RowProps & { def: QueryWidgetDef };

type ControlProps<K extends OptionControl["kind"]> = FormProps & {
  sel: WidgetSelect;
  opt: WidgetOptionDef;
  control: Extract<OptionControl, { kind: K }>;
  value: OptionValue | undefined;
  /** undefined clears the option back to its default */
  set: (value: OptionValue | undefined) => void;
};

function AttributeControl({
  builder,
  opt,
  control,
  value,
  set,
}: ControlProps<"attribute">) {
  const choice = attributeChoice(value);
  const current = choice === AUTO || choice === OFF ? undefined : choice;
  return (
    <AttributeSelect
      builder={builder}
      label={opt.label}
      value={choice}
      withTypes={false}
      names={attributeNames(
        builder.offeredAttributes(),
        (n) => builder.typeOf(n),
        control.types,
        current,
      )}
      onChange={(c) => set(fromAttributeChoice(control, c))}
    >
      <option value={AUTO}>Default</option>
      {opt.off !== undefined ? <option value={OFF}>{opt.off}</option> : null}
    </AttributeSelect>
  );
}

function EnumControl({ opt, control, value, set }: ControlProps<"enum">) {
  const index =
    typeof value === "string" || typeof value === "number"
      ? control.values.indexOf(value)
      : -1;
  return (
    <select
      className="sb-select"
      aria-label={opt.label}
      value={value === false ? OFF : index < 0 ? AUTO : String(index)}
      onChange={(e) => {
        const v = e.currentTarget.value;
        set(
          v === AUTO
            ? undefined
            : v === OFF
              ? false
              : control.values[Number(v)],
        );
      }}
    >
      <option value={AUTO}>Default</option>
      {control.values.map((v, i) => (
        <option key={String(v)} value={String(i)}>
          {control.labels?.[i] ?? String(v)}
        </option>
      ))}
      {opt.off !== undefined ? <option value={OFF}>{opt.off}</option> : null}
    </select>
  );
}

function EnumListControl({
  opt,
  control,
  value,
  set,
}: ControlProps<"enumList">) {
  // Unset, the boxes show the default, and a click starts from it
  const list = Array.isArray(value)
    ? value
    : Array.isArray(opt.default)
      ? opt.default
      : undefined;
  const on = (list ?? []).map(String);
  return (
    <span className="sb-wbq-checks" role="group" aria-label={opt.label}>
      {control.values.map((v) => (
        <label key={v} className="sb-wbq-check">
          <input
            type="checkbox"
            checked={on.includes(v)}
            onChange={() => set(toggleListValue(list, v, control.values))}
          />
          {v}
        </label>
      ))}
    </span>
  );
}

function HourRangeControl({ opt, value, set }: ControlProps<"hourRange">) {
  const range = Array.isArray(value) && value.length === 2 ? value : null;
  const hour = (i: 0 | 1) => (
    <input
      type="number"
      className="sb-wbq-input sb-wbq-number"
      aria-label={`${opt.label} ${i === 0 ? "from" : "to"}`}
      min={0}
      max={24}
      value={range ? String(range[i]) : ""}
      onInput={(e) => {
        const text = e.currentTarget.value;
        if (text === "") {
          if (!range) set(undefined);
          return;
        }
        const h = Number(text);
        if (Number.isFinite(h)) set(setHour(value, i, h));
      }}
    />
  );
  return (
    <span className="sb-wbq-row">
      {hour(0)}
      <span className="sb-wbq-note">to</span>
      {hour(1)}
    </span>
  );
}

function AttributeValuesControl(props: ControlProps<"attributeValues">) {
  const { builder, def, sel, control, value, set } = props;
  const list = Array.isArray(value) ? value : [];
  const attribute = valuesAttribute(
    def,
    sel,
    control,
    builder.attributes,
    (n) => builder.typeOf(n),
  );
  const ofLabel =
    def.options.find((o) => o.key === control.of)?.label ?? control.of;
  const used = new Set(list.map((e) => entryValue(e, "value")));
  const more = attribute
    ? attributeChoices(builder.attributes, attribute)
        .map(([v]) => v)
        .filter((v) => !used.has(v))
        .slice(0, VALUE_CHOICES)
    : [];
  const collapsible = control.extras.collapsed === "boolean";
  const flagNames = Object.entries(control.extras)
    .filter(([k, t]) => t === "boolean" && k !== "collapsed")
    .map(([k]) => k);
  const patch = (i: number, key: string, v: string | boolean) =>
    set(replaceAt(list, i, setEntryProp(list[i], "value", key, v, true)));

  return (
    <div className="sb-wbq-columns">
      {list.map((e, i) => {
        const v = entryValue(e, "value");
        const record = isRecord(e) ? e : {};
        const collapsed = record.collapsed === true;
        return (
          <div
            key={v}
            className="sb-wbq-column sb-wbq-colcard"
            role="group"
            aria-label={`Value ${v}`}
          >
            {collapsible ? (
              <button
                type="button"
                className={`sb-wbq-chip${collapsed ? " sb-wbq-chip-off" : ""}`}
                aria-pressed={collapsed}
                title={
                  collapsed ? "Collapsed; click to expand" : "Click to collapse"
                }
                onClick={() => patch(i, "collapsed", !collapsed)}
              >
                {collapsed ? "▸ " : "▾ "}
                {v}
              </button>
            ) : (
              <span className="sb-wbq-chip">{v}</span>
            )}
            <MoveButtons
              count={list.length}
              i={i}
              what={`value ${v}`}
              onMove={(d) => set(moveBy(list, i, d))}
              onRemove={() => set(removeAt(list, i))}
            />
            <RowExtras
              label={
                control.extras.label === "string"
                  ? typeof record.label === "string"
                    ? record.label
                    : ""
                  : null
              }
              placeholder={v}
              flags={flagNames.map((f) => [f, record[f] === true])}
              onLabel={(label) => patch(i, "label", label)}
              onFlag={(flag, on) => patch(i, flag, on)}
            />
          </div>
        );
      })}
      {attribute ? (
        more.length ? (
          <div className="sb-wbq-row">
            {more.map((v) => (
              <button
                key={v}
                type="button"
                className="sb-wbq-chip sb-wbq-chip-off"
                title={`Add ${v}`}
                onClick={() => set([...list, v])}
              >
                + {v}
              </button>
            ))}
          </div>
        ) : null
      ) : (
        <span className="sb-wbq-note">Pick {ofLabel} first</span>
      )}
    </div>
  );
}

function FieldsControl({
  client,
  builder,
  control,
  value,
  set,
}: ControlProps<"fields">) {
  const flags = Object.entries(control.extras)
    .filter(([, t]) => t === "boolean")
    .map(([k]) => k);
  return (
    <ColumnEditor
      client={client}
      builder={builder}
      noun={control.item}
      items={Array.isArray(value) ? value : []}
      setItems={set}
      adapter={fieldAdapter(
        flags,
        builder.firstAttribute(),
        builder.attributes,
      )}
      kinds={["attribute"]}
      labelled={control.extras.label === "string"}
      flags={flags}
      names={(current) =>
        attributeNames(
          builder.offeredAttributes(),
          (n) => builder.typeOf(n),
          null,
          current,
        )
      }
    />
  );
}

function PlainControl({
  opt,
  control,
  value,
  set,
}: ControlProps<"string" | "number" | "boolean" | "date">) {
  switch (control.kind) {
    case "boolean":
      return (
        <select
          className="sb-select"
          aria-label={opt.label}
          value={value === true ? "on" : value === false ? "off" : AUTO}
          onChange={(e) => {
            const v = e.currentTarget.value;
            set(v === AUTO ? undefined : v === "on");
          }}
        >
          <option value={AUTO}>Default</option>
          <option value="on">On</option>
          <option value="off">Off</option>
        </select>
      );
    case "number":
      return (
        <input
          type="number"
          className="sb-wbq-input sb-wbq-number"
          aria-label={opt.label}
          value={typeof value === "number" ? String(value) : ""}
          onInput={(e) => {
            const text = e.currentTarget.value;
            if (text === "") return set(undefined);
            const n = Number(text);
            if (Number.isFinite(n)) set(n);
          }}
        />
      );
    default: {
      const text = typeof value === "string" ? value : "";
      return (
        <input
          className="sb-wbq-input"
          aria-label={opt.label}
          placeholder={control.kind === "date" ? "YYYY-MM-DD" : undefined}
          aria-invalid={
            control.kind === "date" &&
            text !== "" &&
            !/^\d{4}-\d{2}-\d{2}$/.test(text)
          }
          value={text}
          onInput={(e) => {
            const t = e.currentTarget.value;
            set(t === "" ? undefined : t);
          }}
        />
      );
    }
  }
}

function Control(props: ControlProps<OptionControl["kind"]>) {
  const c = props.control;
  switch (c.kind) {
    case "attribute":
      return <AttributeControl {...props} control={c} />;
    case "enum":
      return <EnumControl {...props} control={c} />;
    case "enumList":
      return <EnumListControl {...props} control={c} />;
    case "hourRange":
      return <HourRangeControl {...props} control={c} />;
    case "attributeValues":
      return <AttributeValuesControl {...props} control={c} />;
    case "fields":
      return <FieldsControl {...props} control={c} />;
    default:
      return <PlainControl {...props} control={c} />;
  }
}

/** Kinds whose own select offers Default and the `off` choice */
const SELECTS = new Set<OptionControl["kind"]>([
  "attribute",
  "enum",
  "boolean",
]);

function OptionRow(
  props: FormProps & {
    sel: WidgetSelect;
    opt: WidgetOptionDef;
    control: OptionControl;
    update: (fn: (s: WidgetSelect) => WidgetSelect) => void;
  },
) {
  const { def, sel, opt, control, update } = props;
  const raw = sel.options[opt.key];
  const inLua = raw instanceof LuaSource;
  const value = inLua ? undefined : raw;
  const set = (v: OptionValue | undefined) =>
    update((s) => setWidgetOption(def, s, opt.key, v));
  const select = SELECTS.has(control.kind);
  return (
    <div className="sb-wbq-wopt">
      <div className="sb-wbq-wopt-head">
        <span className="sb-wbq-wopt-label">{opt.label}</span>
        {!inLua && !select && value !== undefined ? (
          <button
            type="button"
            className="sb-wbq-link"
            onClick={() => set(undefined)}
          >
            Reset to default
          </button>
        ) : null}
      </div>
      {inLua ? (
        <span className="sb-wbq-note">Set in Lua</span>
      ) : (
        <>
          <div className="sb-wbq-row">
            <Control {...props} value={value} set={set} />
            {opt.off !== undefined && !select ? (
              <button
                type="button"
                aria-pressed={value === false}
                className={`sb-wbq-chip${value === false ? "" : " sb-wbq-chip-off"}`}
                onClick={() => set(value === false ? undefined : false)}
              >
                {opt.off}
              </button>
            ) : null}
          </div>
          {value === undefined && opt.auto ? (
            <span className="sb-wbq-note sb-wbq-auto">
              {select ? opt.auto : `Default: ${opt.auto}`}
            </span>
          ) : null}
        </>
      )}
    </div>
  );
}

export function WidgetOptionsForm(props: FormProps) {
  const { builder, model, def } = props;
  if (model.select.mode !== "widget") return null;
  const sel = model.select;
  const update = (fn: (s: WidgetSelect) => WidgetSelect) =>
    builder.update((m) =>
      m.select.mode === "widget" ? { ...m, select: fn(m.select) } : m,
    );
  const rows = (advanced: boolean) =>
    def.options.map((opt) =>
      opt.control && opt.advanced === advanced ? (
        <OptionRow
          key={opt.key}
          {...props}
          sel={sel}
          opt={opt}
          control={opt.control}
          update={update}
        />
      ) : null,
    );
  const hasAdvanced = def.options.some((o) => o.control && o.advanced);
  const inLua = Object.entries(sel.options).filter(
    (e): e is [string, LuaSource] => e[1] instanceof LuaSource,
  );

  return (
    <div className="sb-wbq-wform">
      <div className="sb-wbq-wopts">{rows(false)}</div>
      {hasAdvanced ? (
        <details className="sb-wbq-more">
          <summary>More options</summary>
          <div className="sb-wbq-wopts">{rows(true)}</div>
        </details>
      ) : null}
      {inLua.length ? (
        <div className="sb-wbq-inlua" role="group" aria-label="Set in Lua">
          <span className="sb-wbq-wopt-label">Set in Lua</span>
          <pre className="sb-wbq-code">
            {inLua.map(([k, v]) => `${k} = ${v.source}`).join("\n")}
          </pre>
          <span className="sb-wbq-note">
            Kept as written. Edit these in the page.
          </span>
        </div>
      ) : null}
    </div>
  );
}
