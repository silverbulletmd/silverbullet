import type {
  EnumValueMeta,
  EnumValues,
} from "../../../config_management/schema_lua.ts";

export const PRESENTATION_KEYS = [
  "icon",
  "color",
  "label",
  "cssClass",
] as const;

/** Presentation keys to set (a string) or clear (null); others stay as they are */
export type EnumPresentationPatch = Partial<
  Record<(typeof PRESENTATION_KEYS)[number], string | null>
>;

// Keep these rules in step with `Library/Std/Widgets/Inputs/Scalar`'s chip
// (both are checked against enum_chip_cases.ts)
const SAFE_CLASS_TOKEN = /^[A-Za-z0-9_-]+$/;
const CLASS_SEPARATOR = /[\s,]+/;
const UNSAFE_CSS_CHARS = /[;{}<>\\]/;

/** The trimmed color when the browser accepts it as a CSS color, else undefined */
export function validCssColor(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  if (!value || UNSAFE_CSS_CHARS.test(value)) return undefined;
  if (typeof CSS === "undefined" || typeof CSS.supports !== "function") {
    return undefined;
  }
  return CSS.supports("color", value) ? value : undefined;
}

export function safeCssClasses(raw: unknown): string[] {
  const items = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
  return items
    .filter((item): item is string => typeof item === "string")
    .flatMap((item) => item.split(CLASS_SEPARATOR))
    .filter((token) => SAFE_CLASS_TOKEN.test(token));
}

export function addEnumValues(currentEnum: string[], raw: string): string[] {
  const next = [...currentEnum];
  const seen = new Set(currentEnum);
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    next.push(trimmed);
  }
  return next;
}

export function renameEnumValue(
  currentEnum: string[],
  values: EnumValues | undefined,
  oldValue: string,
  rawNext: string,
): { enum: string[]; values?: EnumValues } | null {
  const nextValue = rawNext.trim();
  if (!nextValue || nextValue === oldValue) return null;
  const idx = currentEnum.indexOf(oldValue);
  if (idx === -1 || currentEnum.includes(nextValue)) return null;
  const nextEnum = [...currentEnum];
  nextEnum[idx] = nextValue;
  if (!values || !(oldValue in values)) {
    return values ? { enum: nextEnum, values } : { enum: nextEnum };
  }
  const nextValues: EnumValues = {};
  for (const [k, v] of Object.entries(values)) {
    nextValues[k === oldValue ? nextValue : k] = { ...v };
  }
  return { enum: nextEnum, values: nextValues };
}

export function moveEnumValue(
  currentEnum: string[],
  value: string,
  targetIndex: number,
): string[] {
  const from = currentEnum.indexOf(value);
  if (from === -1) return currentEnum;
  const to = Math.max(0, Math.min(currentEnum.length - 1, targetIndex));
  if (from === to) return currentEnum;
  const next = [...currentEnum];
  next.splice(from, 1);
  next.splice(to, 0, value);
  return next;
}

export function removeEnumValue(
  currentEnum: string[],
  values: EnumValues | undefined,
  value: string,
): { enum: string[]; values?: EnumValues } {
  const nextEnum = currentEnum.filter((v) => v !== value);
  if (!values || !(value in values)) {
    return values ? { enum: nextEnum, values } : { enum: nextEnum };
  }
  const nextValues: EnumValues = {};
  for (const [k, v] of Object.entries(values)) {
    if (k !== value) nextValues[k] = { ...v };
  }
  return Object.keys(nextValues).length > 0
    ? { enum: nextEnum, values: nextValues }
    : { enum: nextEnum };
}

export function updateEnumValueMeta(
  values: EnumValues | undefined,
  key: string,
  patch: EnumPresentationPatch,
): EnumValues | undefined {
  const next: EnumValues = {};
  if (values) {
    for (const [k, v] of Object.entries(values)) {
      next[k] = { ...v };
    }
  }
  const entry: EnumValueMeta = next[key] ? { ...next[key] } : {};
  for (const field of PRESENTATION_KEYS) {
    const val = patch[field];
    if (val === undefined) continue;
    if (val === null) {
      delete entry[field];
    } else {
      const trimmed = val.trim();
      if (trimmed) entry[field] = trimmed;
      else delete entry[field];
    }
  }
  if (Object.keys(entry).length > 0) next[key] = entry;
  else delete next[key];
  return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * An enum value's chip as `Library/Std/Widgets/Inputs/Scalar`'s
 * `enumChipNode` renders it: its label, icon name, classes and inline
 * variables.
 */
export function enumChip(
  value: string,
  meta: EnumValueMeta | undefined,
): {
  label: string;
  icon?: string;
  className: string;
  style?: Record<string, string>;
} {
  const label =
    typeof meta?.label === "string" && meta.label.trim() ? meta.label : value;
  const icon =
    typeof meta?.icon === "string" && meta.icon ? meta.icon : undefined;
  const classes = ["sb-in-enum-chip"];
  const color = validCssColor(meta?.color);
  classes.push(...safeCssClasses(meta?.cssClass));
  const chip = { label, icon, className: classes.join(" ") };
  if (!color) return chip;
  return {
    ...chip,
    style: {
      "--sb-enum-color": color,
      "--sb-enum-color-soft": `color-mix(in srgb, ${color} 16%, transparent)`,
    },
  };
}
