import type { FieldError } from "./types.ts";

/**
 * Server field keys mapped to the labels the dashboard shows. Keys may carry a
 * scope prefix (`space.host`, `<space id>.binding`); only the last segment
 * names the field.
 */
const FIELD_LABELS: Record<string, string> = {
  adminUsername: "Username",
  adminPassword: "Password",
  adminPassword2: "Repeat password",
  adminFullName: "Full name",
  adminEmail: "Email",
  name: "Name",
  host: "Hostname",
  prefix: "Path",
  binding: "Path",
  folder: "Folder",
  indexPage: "Index page",
  mounts: "Mounts",
  source: "Space",
  serverName: "Server name",
  primaryUrl: "Server address",
  model: "Search model",
  runtimeIdleTimeout: "Stop idle runtimes after",
};

/** The form field an error belongs to: `space.host` → `host`. */
export function fieldName(field: string): string {
  return field.slice(field.lastIndexOf(".") + 1);
}

/**
 * The mount row an error belongs to: `mounts.1.folder` (or scoped,
 * `garden.mounts.1.folder`) → row 1's `folder`. Section-wide mount errors
 * (`garden.mounts`) have no row.
 */
export function mountRowField(
  field: string,
): { index: number; name: string } | undefined {
  const match = /(?:^|\.)mounts\.(\d+)\.(\w+)$/.exec(field);
  return match ? { index: Number(match[1]), name: match[2] } : undefined;
}

function sentence(message: string): string {
  return message.charAt(0).toUpperCase() + message.slice(1);
}

/** One error as the user should read it: `Path: Prefix is required`. */
export function describeFieldError(error: FieldError): string {
  const message = sentence(error.message);
  const row = mountRowField(error.field);
  if (row) {
    const label = FIELD_LABELS[row.name] ?? row.name;
    return `Mount ${row.index + 1}, ${label.toLowerCase()}: ${message}`;
  }
  const label = FIELD_LABELS[fieldName(error.field)];
  return label ? `${label}: ${message}` : message;
}

/**
 * Errors for the fields a form renders inline, keyed by field name, and the
 * rest for a summary above the form.
 */
export function splitFieldErrors(
  errors: FieldError[],
  inline: string[],
): { byField: Record<string, string>; other: FieldError[] } {
  const byField: Record<string, string> = {};
  const other: FieldError[] = [];
  for (const error of errors) {
    const name = fieldName(error.field);
    // A mount row's `folder` is not the space's own folder field.
    if (error.field && !mountRowField(error.field) && inline.includes(name)) {
      const message = sentence(error.message);
      byField[name] = byField[name] ? `${byField[name]}; ${message}` : message;
    } else {
      other.push(error);
    }
  }
  return { byField, other };
}

/**
 * Errors for mount rows, keyed by row index and then field (`source`,
 * `folder`), and the rest, which the form shows above the section.
 */
export function splitMountErrors(errors: FieldError[]): {
  byRow: Record<number, Record<string, string>>;
  other: FieldError[];
} {
  const byRow: Record<number, Record<string, string>> = {};
  const other: FieldError[] = [];
  for (const error of errors) {
    const row = mountRowField(error.field);
    if (row && (row.name === "source" || row.name === "folder")) {
      const fields = (byRow[row.index] ??= {});
      const message = sentence(error.message);
      fields[row.name] = fields[row.name]
        ? `${fields[row.name]}; ${message}`
        : message;
    } else {
      other.push(error);
    }
  }
  return { byRow, other };
}
