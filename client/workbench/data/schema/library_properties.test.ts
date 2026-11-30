import { expect, test } from "vitest";
import { SCHEMAS_MARKER } from "../../../config_management/config_block.ts";
import { applySchemaChanges } from "../../../config_management/schema_block.ts";
import { libraryProperties, replacedProperties } from "./library_properties.ts";

test("names each property a library's tag.define gives the tag, with its page", () => {
  const props = libraryProperties(
    [
      {
        ref: "Library/Tracker@10",
        page: "Library/Tracker",
        script: `tag.define {
  name = "ticket",
  schema = {
    type = "object",
    properties = {
      status = schema.enum { { value = "done", done = true } },
      ["due date"] = schema.date(),
      check = { mention = function(o) return o end },
    },
  },
}
tag.define { name = "other", schema = { properties = { size = {} } } }`,
      },
      {
        ref: "Library/Computed@3",
        page: "Library/Computed",
        script: 'tag.define { name = "ticket", schema = build() }',
      },
      {
        ref: "Library/Config@1",
        page: "Library/Config",
        script: `${SCHEMAS_MARKER}\ntag.define { name = "ticket", schema = { properties = { owner = {} } } }`,
      },
      { ref: "Broken@1", page: "Broken", script: "tag.define {" },
    ],
    "ticket",
  );
  const source = { ref: "Library/Tracker@10", page: "Library/Tracker" };
  expect(Object.fromEntries(props)).toEqual({
    status: source,
    "due date": source,
    check: source,
  });
});

test("the block replaces a property it sets whole, not one whose description it sets", () => {
  const configText = applySchemaChanges("# Config\n", {
    define: {},
    set: [
      {
        path: ["tags", "ticket", "schema", "properties", "status"],
        value: { type: "string" },
      },
      {
        path: [
          "tags",
          "ticket",
          "schema",
          "properties",
          "owner",
          "description",
        ],
        value: "Who",
      },
      {
        path: ["tags", "other", "schema", "properties", "size"],
        value: { type: "number" },
      },
    ],
    reset: [],
    require: [],
  });
  expect([...replacedProperties(configText, "ticket")]).toEqual(["status"]);
});
