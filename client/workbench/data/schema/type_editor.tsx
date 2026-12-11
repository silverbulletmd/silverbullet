import { useState } from "preact/hooks";
import {
  type JsonSchema,
  schemaFromLuaText,
  schemaToLua,
} from "../../../config_management/schema_lua.ts";
import { EnumChipsEditor } from "./enum_editor.tsx";
import {
  applyTypeChoice,
  choiceFor,
  ITEM_KINDS,
  type ItemKind,
  itemKindOf,
  itemsFor,
  readTypeChoice,
  TYPE_KINDS,
  type TypeChoice,
  type TypeKind,
  typeKindOf,
  typeLabel,
} from "./schema_type.ts";

const FORMATS = ["", "date", "date-time", "uri", "email"];

/** The type menu's way into the Lua editor, for any schema the controls don't cover */
const CUSTOM = "custom";

/** The item type menu's entry for an array without `items` */
const ANY = "any";

export /** Type, format, enum values, ref target and nullability of one rule */
function TypeEditor({
  schema,
  values,
  disabled,
  onChange,
  onValue,
  onEditLua,
}: {
  schema: JsonSchema;
  /** Values in use, which a new enum starts from */
  values: string[];
  disabled: boolean;
  onChange: (schema: JsonSchema) => void;
  onValue: (value: string) => void;
  onEditLua: () => void;
}) {
  const choice = readTypeChoice(schema);
  const kind = typeKindOf(choice);
  if (choice.kind === "advanced" || !kind) {
    return (
      <span className="sb-wbd-type">
        <span title="No simple controls for this rule">
          {typeLabel(schema)}
        </span>
        {disabled ? null : (
          <button type="button" className="sb-wbq-link" onClick={onEditLua}>
            Edit as Lua
          </button>
        )}
      </span>
    );
  }
  const set = (c: TypeChoice) => onChange(applyTypeChoice(schema, c));

  const typeSelect = (
    <select
      className="sb-select"
      aria-label="Type"
      value={kind}
      disabled={disabled}
      onChange={(e) => {
        const value = e.currentTarget.value;
        if (value === CUSTOM) {
          // The select keeps showing the current type until Lua replaces it
          e.currentTarget.value = kind;
          onEditLua();
          return;
        }
        set(choiceFor(value as TypeKind, choice.nullable, choice, values));
      }}
    >
      {TYPE_KINDS.map((k) => (
        <option key={k} value={k}>
          {k}
        </option>
      ))}
      <option value={CUSTOM}>custom (Lua)…</option>
    </select>
  );

  const nullableControl = (
    <label
      className="sb-wbd-nullable"
      title="Also accept the attribute left empty, like `due:` with nothing after it (a null value)"
    >
      <input
        type="checkbox"
        checked={choice.nullable}
        disabled={disabled}
        onChange={(e) => set({ ...choice, nullable: e.currentTarget.checked })}
      />
      allow empty
    </label>
  );

  if (choice.kind === "type" && choice.enum !== undefined) {
    return (
      <span className="sb-wbd-type sb-wbd-type-enum">
        <span className="sb-wbd-type-controls">
          {typeSelect}
          {nullableControl}
        </span>
        <EnumChipsEditor
          enumList={choice.enum}
          values={choice.values}
          disabled={disabled}
          onChange={(nextEnum, nextValues) => {
            const { values: _, ...rest } = choice;
            set(
              nextValues
                ? { ...rest, enum: nextEnum, values: nextValues }
                : { ...rest, enum: nextEnum },
            );
          }}
          onValue={onValue}
        />
      </span>
    );
  }

  if (choice.kind === "identities") {
    const mentionEnabled = choice.mention !== undefined;
    return (
      <span className="sb-wbd-type sb-wbd-type-identities">
        <span className="sb-wbd-type-controls">
          {typeSelect}
          {nullableControl}
        </span>
        <span className="sb-wbd-identities-mention">
          <label
            className="sb-wbd-nullable"
            title="Surface objects with this attribute in the Mention Inbox"
          >
            <input
              type="checkbox"
              aria-label="Mention in inbox"
              checked={mentionEnabled}
              disabled={disabled}
              onChange={(e) => {
                if (e.currentTarget.checked) {
                  set({ ...choice, mention: true });
                } else {
                  const { mention: _, ...rest } = choice;
                  set(rest);
                }
              }}
            />
            Mention in inbox
          </label>
          {choice.mention === "callback" ? (
            <span
              className="sb-wbd-of"
              title="Filtered by a Lua callback function in the tag definition"
            >
              (custom callback)
            </span>
          ) : null}
        </span>
      </span>
    );
  }

  return (
    <span className="sb-wbd-type">
      {typeSelect}
      {choice.kind === "type" && choice.type === "string" ? (
        <>
          <select
            className="sb-select"
            aria-label="Format"
            value={choice.format ?? ""}
            disabled={disabled}
            onChange={(e) => {
              const format = e.currentTarget.value;
              const { format: _, allowDate: _a, ...rest } = choice;
              set(format ? { ...rest, format } : rest);
            }}
          >
            {[...new Set([...FORMATS, choice.format ?? ""])].map((f) => (
              <option key={f} value={f}>
                {f || "any text"}
              </option>
            ))}
          </select>
          {choice.format === "date-time" ? (
            <label
              className="sb-wbd-nullable"
              title="Also accept date-only values like 2026-12-01 (schema.dateTime { allowDate = true })"
            >
              <input
                type="checkbox"
                aria-label="Allow date-only"
                checked={choice.allowDate === true}
                disabled={disabled}
                onChange={(e) => {
                  const { allowDate: _, ...rest } = choice;
                  set(
                    e.currentTarget.checked
                      ? { ...rest, allowDate: true }
                      : rest,
                  );
                }}
              />
              allow date-only
            </label>
          ) : null}
        </>
      ) : null}
      {choice.kind === "ref" ? (
        <TargetTagInput
          tag={choice.tag}
          disabled={disabled}
          onChange={(tag) =>
            set(
              tag
                ? { ...choice, tag }
                : { kind: "ref", nullable: choice.nullable },
            )
          }
        />
      ) : null}
      {choice.kind === "type" && choice.type === "array" ? (
        <ArrayItemsEditor
          items={choice.items}
          disabled={disabled}
          onChange={(items) => set({ ...choice, items })}
          onEditLua={onEditLua}
        />
      ) : null}
      {nullableControl}
    </span>
  );
}

/** The tag a ref points at; empty for any */
function TargetTagInput({
  tag,
  disabled,
  onChange,
}: {
  tag: string | undefined;
  disabled: boolean;
  onChange: (tag: string | undefined) => void;
}) {
  return (
    <input
      className="sb-wbd-input"
      aria-label="Target tag"
      placeholder="any tag"
      disabled={disabled}
      value={tag ?? ""}
      onChange={(e) =>
        onChange(e.currentTarget.value.trim().replace(/^#/, "") || undefined)
      }
    />
  );
}

/** An array's item type, and the target tag when its items are refs */
function ArrayItemsEditor({
  items,
  disabled,
  onChange,
  onEditLua,
}: {
  items: JsonSchema | undefined;
  disabled: boolean;
  onChange: (items: JsonSchema | undefined) => void;
  onEditLua: () => void;
}) {
  const kind = items === undefined ? ANY : itemKindOf(items);
  const itemChoice = items ? readTypeChoice(items) : null;
  return (
    <>
      <span className="sb-wbd-of">of</span>
      <select
        className="sb-select"
        aria-label="Item type"
        value={kind ?? CUSTOM}
        disabled={disabled}
        onChange={(e) => {
          const value = e.currentTarget.value;
          if (value === CUSTOM) {
            e.currentTarget.value = kind ?? CUSTOM;
            onEditLua();
            return;
          }
          onChange(
            value === ANY ? undefined : itemsFor(value as ItemKind, items),
          );
        }}
      >
        <option value={ANY}>anything</option>
        {ITEM_KINDS.map((k) => (
          <option key={k} value={k}>
            {k}
          </option>
        ))}
        <option value={CUSTOM}>
          {kind || !items ? "custom (Lua)…" : `${typeLabel(items)} (Lua)…`}
        </option>
      </select>
      {kind === "ref" && itemChoice?.kind === "ref" ? (
        <TargetTagInput
          tag={itemChoice.tag}
          disabled={disabled}
          onChange={(tag) => onChange(itemsFor("ref", items, tag))}
        />
      ) : null}
    </>
  );
}

export /** A rule as Lua, for shapes the type controls don't show */
function LuaSchemaEditor({
  schema,
  onApply,
  onCancel,
}: {
  schema: JsonSchema;
  onApply: (schema: JsonSchema) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(() => schemaToLua(schema));
  const [error, setError] = useState<string | null>(null);
  const apply = () => {
    const result = schemaFromLuaText(text);
    if ("error" in result) setError(result.error);
    else onApply(result.schema);
  };
  return (
    <span className="sb-wbd-lua">
      <textarea
        className="sb-wbd-input"
        aria-label="Rule as Lua"
        spellcheck={false}
        rows={Math.min(10, text.split("\n").length + 1)}
        value={text}
        ref={(el) => el?.focus()}
        onInput={(e) => {
          setText(e.currentTarget.value);
          setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            apply();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
      />
      {error ? <span className="sb-wbd-error">{error}</span> : null}
      <span>
        <button type="button" className="sb-wbq-link" onClick={apply}>
          Done
        </button>{" "}
        <button type="button" className="sb-wbq-link" onClick={onCancel}>
          Cancel
        </button>
      </span>
    </span>
  );
}
