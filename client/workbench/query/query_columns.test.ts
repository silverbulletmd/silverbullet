import { describe, expect, test } from "vitest";
import type { AttributeInfo } from "./query_attributes.ts";
import { fieldAdapter, tableAdapter } from "./query_columns.ts";
import type { TableColumn } from "./query_model.ts";

const col = (
  value: string,
  header = value,
  kind: TableColumn["kind"] = "attribute",
): TableColumn => ({ id: value, header, kind, value });

const attr = (name: string, system = false): AttributeInfo => ({
  name,
  type: "text",
  source: "declared",
  system,
  present: 1,
  total: 1,
  values: [],
});

const attributes = [attr("name"), attr("due"), attr("ref", true)];

describe("table columns", () => {
  const table = tableAdapter("p", "name", attributes);

  test("a header equal to the attribute is the default label", () => {
    const rows = [col("name"), col("due", "Due date")].map(table.toRow);
    expect(rows.map((r) => [r.value, r.label])).toEqual([
      ["name", ""],
      ["due", "Due date"],
    ]);
    expect(rows[0].flags).toEqual({});
  });

  test("picking another attribute keeps a default header default", () => {
    expect(table.apply(col("name"), { value: "due" })).toEqual({
      id: "name",
      header: "",
      kind: "attribute",
      value: "due",
    });
  });

  test("picking another attribute keeps a custom header", () => {
    expect(table.apply(col("due", "When"), { value: "name" }).header).toBe(
      "When",
    );
  });

  test("the label is the header; empty falls back to the attribute", () => {
    expect(table.apply(col("due"), { label: "When" }).header).toBe("When");
    expect(table.apply(col("due", "When"), { label: "" }).header).toBe("");
  });

  test("changing the kind to an expression reads the attribute", () => {
    expect(table.apply(col("due"), { kind: "expr" }).value).toBe("p.due");
  });

  test("new columns show the first attribute; missing ones skip system attributes", () => {
    expect(table.create().value).toBe("name");
    expect(table.missing([col("due")]).map((c) => c.value)).toEqual(["name"]);
  });
});

describe("widget fields", () => {
  const fields = fieldAdapter(["editable"], "name", attributes);

  test("a plain name and a record read the same way", () => {
    const rows = [
      "priority",
      { attribute: "owner", label: "Who", editable: true },
    ].map(fields.toRow);
    expect(rows).toEqual([
      {
        key: "0",
        kind: "attribute",
        value: "priority",
        label: "",
        flags: { editable: false },
      },
      {
        key: "1",
        kind: "attribute",
        value: "owner",
        label: "Who",
        flags: { editable: true },
      },
    ]);
  });

  test("changes keep the entry's other keys", () => {
    const e = { attribute: "owner", label: "Who", editable: true };
    expect(fields.apply(e, { value: "due" })).toEqual({
      attribute: "due",
      label: "Who",
      editable: true,
    });
    expect(fields.apply(e, { label: "" })).toEqual({
      attribute: "owner",
      editable: true,
    });
    expect(fields.apply("owner", { flag: "sortable", on: true })).toEqual({
      attribute: "owner",
      sortable: true,
    });
  });

  test("missing lists the attributes not yet used, in order", () => {
    expect(fields.missing(["due"])).toEqual([{ attribute: "name" }]);
    expect(fields.create()).toEqual({ attribute: "name" });
  });
});
