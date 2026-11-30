import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { iconSvg } from "../../../../plug-api/ui/icons/registry.ts";
import { placePopupMenu } from "../../../../plug-api/ui/menu_placement.ts";
import type {
  EnumValueMeta,
  EnumValues,
} from "../../../config_management/schema_lua.ts";
import { cssColorToHex } from "../../../space_theme.ts";
import { ColorPicker } from "../../shared/color_picker.tsx";
import { IconPicker } from "../icon_picker.tsx";
import { CommitInput } from "./commit_input.tsx";
import {
  addEnumValues,
  type EnumPresentationPatch,
  enumChip,
  moveEnumValue,
  PRESENTATION_KEYS,
  removeEnumValue,
  renameEnumValue,
  updateEnumValueMeta,
} from "./enum_values.ts";

const PRESENTATION_KEY_SET: ReadonlySet<string> = new Set(PRESENTATION_KEYS);
type TextField = "color" | "label" | "cssClass";

function cssClassToString(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string").join(" ");
  }
  return "";
}

function readTextFields(
  meta: EnumValueMeta | undefined,
): Record<TextField, string> {
  return {
    color: typeof meta?.color === "string" ? meta.color : "",
    label: typeof meta?.label === "string" ? meta.label : "",
    cssClass: cssClassToString(meta?.cssClass),
  };
}

function formatCustomValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export type EnumChipsEditorProps = {
  enumList: string[];
  values: EnumValues | undefined;
  disabled: boolean;
  onChange: (nextEnum: string[], nextValues: EnumValues | undefined) => void;
  onValue: (value: string) => void;
};

/** Interactive chip strip for editing an enum's values, order, and presentation metadata. */
export function EnumChipsEditor({
  enumList,
  values,
  disabled,
  onChange,
  onValue,
}: EnumChipsEditorProps) {
  const [openEnum, setOpenEnum] = useState<string | null>(null);
  const chipRefs = useRef<Map<string, HTMLElement>>(new Map());
  const [adding, setAdding] = useState(false);
  const [addDraft, setAddDraft] = useState("");
  const addInputRef = useRef<HTMLInputElement>(null);
  const [dragValue, setDragValue] = useState<string | null>(null);
  const [dropValue, setDropValue] = useState<string | null>(null);

  useEffect(() => {
    if (adding) addInputRef.current?.focus();
  }, [adding]);

  const activeEnum =
    !disabled && openEnum && enumList.includes(openEnum) ? openEnum : null;
  const activeIndex = activeEnum ? enumList.indexOf(activeEnum) : -1;

  const commitAdd = (raw: string, keepOpen: boolean) => {
    const next = addEnumValues(enumList, raw);
    if (next.length !== enumList.length) onChange(next, values);
    setAddDraft("");
    if (keepOpen) addInputRef.current?.focus();
    else setAdding(false);
  };

  return (
    <>
      <span className="sb-wbd-enum-chips">
        {enumList.map((v, idx) => {
          const chip = enumChip(v, values?.[v]);
          const { label } = chip;
          const icon = chip.icon ? iconSvg(chip.icon) : "";
          const isOpen = activeEnum === v;
          const isDrop = dropValue === v && dragValue && dragValue !== v;
          return (
            <button
              key={v}
              ref={(el) => {
                if (el) chipRefs.current.set(v, el);
                else chipRefs.current.delete(v);
              }}
              type="button"
              draggable={!disabled}
              className={`${chip.className} sb-wbd-enum-chip${isOpen ? " sb-wbd-enum-chip-active" : ""}${isDrop ? " sb-wbd-enum-chip-drop" : ""}`}
              style={chip.style}
              data-enum-value={v}
              title={
                disabled
                  ? `Show objects with ${v}`
                  : label !== v
                    ? `Edit "${v}"`
                    : `Edit ${v}`
              }
              aria-haspopup={disabled ? undefined : "dialog"}
              aria-expanded={disabled ? undefined : isOpen}
              onDragStart={(e) => {
                if (disabled) return;
                setDragValue(v);
                setOpenEnum(null);
                e.dataTransfer?.setData("text/plain", v);
                if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
              }}
              onDragOver={(e) => {
                if (!dragValue || dragValue === v) return;
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                if (dropValue !== v) setDropValue(v);
              }}
              onDragLeave={() => {
                if (dropValue === v) setDropValue(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (dragValue && dragValue !== v) {
                  const reordered = moveEnumValue(enumList, dragValue, idx);
                  if (reordered !== enumList) onChange(reordered, values);
                }
                setDragValue(null);
                setDropValue(null);
              }}
              onDragEnd={() => {
                setDragValue(null);
                setDropValue(null);
              }}
              onClick={() => {
                if (disabled) onValue(v);
                else setOpenEnum(openEnum === v ? null : v);
              }}
            >
              {icon ? (
                <span
                  className="sb-in-enum-icon"
                  aria-hidden="true"
                  dangerouslySetInnerHTML={{ __html: icon }}
                />
              ) : null}
              <span className="sb-in-enum-label">{label}</span>
            </button>
          );
        })}
        {disabled ? null : adding ? (
          <input
            ref={addInputRef}
            type="text"
            className="sb-wbd-enum-add-input"
            aria-label="New value"
            placeholder="Add value…"
            value={addDraft}
            onInput={(e) => setAddDraft(e.currentTarget.value)}
            onBlur={(e) => commitAdd(e.currentTarget.value, false)}
            onKeyDown={(e) => {
              if (e.isComposing) return;
              if (e.key === "Enter") {
                e.preventDefault();
                const raw = e.currentTarget.value;
                if (!raw.trim()) {
                  setAdding(false);
                  setAddDraft("");
                } else {
                  commitAdd(raw, true);
                }
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setAddDraft("");
                setAdding(false);
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="sb-wbd-enum-add"
            aria-label="Add value"
            title="Add value"
            onClick={() => {
              setOpenEnum(null);
              setAdding(true);
            }}
          >
            {enumList.length === 0 ? "+ Add value" : "+"}
          </button>
        )}
      </span>
      {activeEnum ? (
        <EnumValuePopover
          value={activeEnum}
          meta={values?.[activeEnum]}
          // Read when needed: a renamed value's chip is mounted after this renders
          anchor={() => chipRefs.current.get(activeEnum)}
          index={activeIndex}
          total={enumList.length}
          existingValues={enumList}
          onPatch={(patch) =>
            onChange(enumList, updateEnumValueMeta(values, activeEnum, patch))
          }
          onRename={(nextValue) => {
            const renamed = renameEnumValue(
              enumList,
              values,
              activeEnum,
              nextValue,
            );
            if (!renamed) return;
            onChange(renamed.enum, renamed.values);
            setOpenEnum(nextValue);
          }}
          onMove={(delta) => {
            const reordered = moveEnumValue(
              enumList,
              activeEnum,
              activeIndex + delta,
            );
            if (reordered !== enumList) onChange(reordered, values);
          }}
          onRemove={() => {
            const next = removeEnumValue(enumList, values, activeEnum);
            onChange(next.enum, next.values);
          }}
          onClose={() => setOpenEnum(null)}
        />
      ) : null}
    </>
  );
}

export type EnumValuePopoverProps = {
  value: string;
  meta: EnumValueMeta | undefined;
  /** The chip the popover belongs to */
  anchor: () => HTMLElement | undefined;
  index: number;
  total: number;
  existingValues: string[];
  onPatch: (patch: EnumPresentationPatch) => void;
  onRename: (nextValue: string) => void;
  onMove: (delta: -1 | 1) => void;
  onRemove: () => void;
  onClose: () => void;
};

const PLAIN_TEXT_FIELDS: readonly {
  field: "label" | "cssClass";
  label: string;
  placeholder?: string;
}[] = [
  { field: "label", label: "Label" },
  { field: "cssClass", label: "CSS class", placeholder: "e.g. issue-canceled" },
];

const UNSET_PICKER_COLOR = "#64748b";

/** Popover anchored to an enum chip to edit its value, order, and visual metadata while keeping custom keys. */
export function EnumValuePopover({
  value,
  meta,
  anchor,
  index,
  total,
  existingValues,
  onPatch,
  onRename,
  onMove,
  onRemove,
  onClose,
}: EnumValuePopoverProps) {
  const popoverRef = useRef<HTMLDivElement>(null);
  // The color being dragged in the native picker, shown before it is saved
  const [pickingColor, setPickingColor] = useState<string | null>(null);
  const fields = readTextFields(meta);
  const color = pickingColor ?? fields.color;

  // Empty, or another value's name: refused, and the field goes back
  const isRefusedValue = (raw: string) => {
    const trimmed = raw.trim();
    return !trimmed || (trimmed !== value && existingValues.includes(trimmed));
  };

  const commitValue = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed !== value) onRename(trimmed);
  };

  const commitField = (field: TextField, raw: string) => {
    const trimmed = raw.trim();
    if (trimmed === fields[field].trim()) return;
    onPatch({ [field]: trimmed || null });
  };

  const latestOnClose = useRef(onClose);
  latestOnClose.current = onClose;
  const latestAnchor = useRef(anchor);
  latestAnchor.current = anchor;

  useLayoutEffect(() => {
    const popover = popoverRef.current;
    const el = anchor();
    if (!popover || !el) return;
    const { top, left } = placePopupMenu(
      el.getBoundingClientRect(),
      popover.getBoundingClientRect(),
      { width: window.innerWidth, height: window.innerHeight },
      "start",
    );
    popover.style.top = `${top}px`;
    popover.style.left = `${left}px`;
  }, [value, index]);

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        popoverRef.current?.contains(target) ||
        latestAnchor.current()?.contains(target)
      ) {
        return;
      }
      const el = target instanceof Element ? target : target.parentElement;
      if (el?.closest(".sb-wbd-icongrid")) return;
      // Leave the focused field first: its blur saves what was typed
      const focused = document.activeElement;
      if (
        focused instanceof HTMLElement &&
        popoverRef.current?.contains(focused)
      ) {
        focused.blur();
      }
      latestOnClose.current();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Leave Escape to the nested IconPicker while its grid is open
      if (popoverRef.current?.querySelector(".sb-wbd-icongrid")) return;
      e.preventDefault();
      e.stopPropagation();
      latestOnClose.current();
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const currentIcon = typeof meta?.icon === "string" ? meta.icon : "";
  const customEntries = meta
    ? Object.entries(meta).filter(([k]) => !PRESENTATION_KEY_SET.has(k))
    : [];

  return (
    <div
      className="sb-wbd-enum-popover"
      role="dialog"
      aria-label={`Style for ${value}`}
      ref={popoverRef}
    >
      <div className="sb-wbd-enum-popover-header">
        <CommitInput
          className="sb-wbd-enum-popover-value-input"
          label="Value"
          value={value}
          disabled={false}
          isInvalid={isRefusedValue}
          onCommit={commitValue}
        />
        {total > 1 ? (
          <span className="sb-wbd-enum-order">
            <button
              type="button"
              className="sb-wbd-enum-order-btn"
              aria-label="Move left"
              title="Move left"
              disabled={index === 0}
              onClick={() => onMove(-1)}
            >
              ←
            </button>
            <button
              type="button"
              className="sb-wbd-enum-order-btn"
              aria-label="Move right"
              title="Move right"
              disabled={index === total - 1}
              onClick={() => onMove(1)}
            >
              →
            </button>
          </span>
        ) : null}
      </div>

      {customEntries.length > 0 ? (
        <span
          className="sb-wbd-enum-custom-meta"
          title="Custom metadata preserved (edit via Edit as Lua)"
        >
          {customEntries
            .map(([k, v]) => `${k}: ${formatCustomValue(v)}`)
            .join(", ")}
        </span>
      ) : null}

      <div className="sb-wbd-enum-popover-row">
        <span className="sb-wbd-enum-popover-label">Icon</span>
        <span className="sb-wbd-enum-icon-control">
          <IconPicker
            icon={currentIcon}
            disabled={false}
            onPick={(name) => onPatch({ icon: name })}
          />
          <span className="sb-wbd-meta">{currentIcon || "None"}</span>
          {currentIcon ? (
            <button
              type="button"
              className="sb-wbq-link"
              onClick={() => onPatch({ icon: null })}
            >
              Clear
            </button>
          ) : null}
        </span>
      </div>

      <div className="sb-wbd-enum-popover-row">
        <span className="sb-wbd-enum-popover-label">Color</span>
        <span className="sb-wbd-enum-color-control">
          <ColorPicker
            label="Color picker"
            disabled={false}
            value={(color.trim() && cssColorToHex(color)) || UNSET_PICKER_COLOR}
            onInput={setPickingColor}
            onDone={(hex) => {
              setPickingColor(null);
              commitField("color", hex);
            }}
          />
          <CommitInput
            className="sb-wbd-enum-popover-input"
            label="Color"
            placeholder="#3b82f6 or teal"
            value={color}
            disabled={false}
            onCommit={(v) => commitField("color", v)}
          />
          {color.trim() ? (
            <button
              type="button"
              className="sb-wbq-link"
              onClick={() => commitField("color", "")}
            >
              Clear
            </button>
          ) : null}
        </span>
      </div>

      {PLAIN_TEXT_FIELDS.map(({ field, label, placeholder }) => (
        <label key={field} className="sb-wbd-enum-popover-row">
          <span className="sb-wbd-enum-popover-label">{label}</span>
          <CommitInput
            className="sb-wbd-enum-popover-input"
            label={label}
            placeholder={placeholder ?? value}
            value={fields[field]}
            disabled={false}
            onCommit={(v) => commitField(field, v)}
          />
        </label>
      ))}

      <div className="sb-wbd-enum-popover-footer">
        <button
          type="button"
          className="sb-wbq-link sb-wbd-enum-remove"
          onClick={() => {
            onRemove();
            onClose();
          }}
        >
          Remove
        </button>
      </div>
    </div>
  );
}
