// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { setupTableEnv, type TableEnv } from "./table_lua_test_util.ts";

let env: TableEnv;

beforeAll(async () => {
  env = await setupTableEnv();
});

beforeEach(() => {
  env.reset();
});

const issueSchema = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["open", "done"], title: "State" },
    owner: { type: "string", format: "ref" },
    assignee: {
      type: "array",
      items: { type: "string", format: "identity" },
    },
    due: { type: "string", format: "date" },
    note: { type: "string" },
    done: { type: "boolean" },
    rank: { type: "number" },
    priority: { type: "number" },
  },
};

const twoIssues = `{
  { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open", due = "2026-01-01" },
  { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "done", due = "2026-02-02" },
}`;

async function render(code: string): Promise<HTMLElement> {
  const widget = await env.luaRaw(`out = ${code}`);
  return widget.rawGet("html") as HTMLElement;
}

test("renders a header and one row per item with cells per column", async () => {
  env.setSchema("issue", issueSchema);
  const el = await render(`widgets.table(${twoIssues})`);
  expect(el.classList.contains("sb-table")).toBe(true);
  expect(el.getAttribute("role")).toBe("table");
  const rows = el.querySelectorAll(".sb-table-row");
  expect(rows.length).toBe(3);
  const headers = Array.from(
    el.querySelectorAll(".sb-table-header [role=columnheader]"),
  ).map((h) => h.textContent);
  expect(headers).toEqual(["name", "State", "due"]);
  const body = Array.from(rows).filter(
    (r) => !r.classList.contains("sb-table-header"),
  );
  expect(body.length).toBe(2);
  const cells = Array.from(body[0].querySelectorAll(".sb-data-cell"));
  expect(cells.map((c) => c.getAttribute("data-attribute"))).toEqual([
    "name",
    "status",
    "due",
  ]);
  expect(cells[0].querySelector("a")?.getAttribute("data-ref")).toBe("a");
  expect(cells[2].textContent).toBe("2026-01-01");
  expect(el.getAttribute("style")).toContain("grid-template-columns");
});

test("a value that fails its schema shows as text marked invalid", async () => {
  env.setSchema("issue", issueSchema);
  env.rejectValues(["Bob"]);
  const el = await render(`widgets.table({
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", owner = "Bob" } },
    { columns = { { attribute = "owner" } } })`);
  const cell = el.querySelector(
    ".sb-data-cell[data-attribute=owner]",
  ) as HTMLElement;
  expect(cell.textContent).toBe("Bob");
  expect(cell.querySelector("[aria-invalid=true]")).not.toBeNull();
  expect(cell.querySelector("a")).toBeNull();
});

test("header = false hides the header", async () => {
  env.setSchema("issue", issueSchema);
  const el = await render(`widgets.table(${twoIssues}, { header = false })`);
  expect(el.querySelector(".sb-table-header")).toBeNull();
  expect(el.querySelectorAll(".sb-table-row").length).toBe(2);
});

test("no rows shows the empty message without needing a schema", async () => {
  env.setSchema("issue", null);
  const el = await render(`widgets.table({}, { empty = "Nothing" })`);
  expect(el.classList.contains("sb-table-empty")).toBe(true);
  expect(el.textContent).toBe("Nothing");
  const bare = await render(`widgets.table({})`);
  expect(bare.classList.contains("sb-table")).toBe(true);
});

test("an explicit tag without a schema renders an error", async () => {
  const el = await render(
    `widgets.table({ { tag = "page", name = "a", ref = "a" } }, { tag = "nope" })`,
  );
  expect(el.classList.contains("sb-table-error")).toBe(true);
  expect(el.textContent).toBe("widgets.table: the tag nope has no schema");
});

test("render-only columns show their render output", async () => {
  env.setSchema("issue", issueSchema);
  const el = await render(`widgets.table(${twoIssues}, { columns = {
    { label = "Key", render = function(obj) return "K-" .. obj.name end },
    { label = "Node", render = function(obj) return dom.b { dom.text(obj.name) } end },
  } })`);
  const headers = Array.from(el.querySelectorAll("[role=columnheader]")).map(
    (h) => h.textContent,
  );
  expect(headers).toEqual(["Key", "Node"]);
  const cells = el.querySelectorAll(
    ".sb-table-row:not(.sb-table-header) .sb-data-cell",
  );
  expect(Array.from(cells).map((c) => c.textContent)).toEqual([
    "K-a",
    "a",
    "K-b",
    "b",
  ]);
  expect(cells[1].querySelector("b")).not.toBeNull();
});

test("identities, booleans and refs render by kind", async () => {
  env.setSchema("issue", issueSchema);
  const el = await render(`widgets.table({
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", assignee = { "@ann", "@bob" }, done = true, owner = "[[Zed|Z]]" } },
    { columns = { { attribute = "assignee" }, { attribute = "done" }, { attribute = "owner" } } })`);
  const q = (a: string) =>
    el.querySelector(`.sb-data-cell[data-attribute=${a}]`) as HTMLElement;
  expect(
    Array.from(q("assignee").querySelectorAll(".sb-data-identity")).map(
      (n) => n.textContent,
    ),
  ).toEqual(["@ann", "@bob"]);
  const box = q("done").querySelector(
    "input[type=checkbox]",
  ) as HTMLInputElement;
  expect(box.disabled).toBe(true);
  expect(box.checked).toBe(true);
  const link = q("owner").querySelector("a") as HTMLElement;
  expect(link.getAttribute("data-ref")).toBe("Zed");
  expect(link.textContent).toBe("Z");
});

test("a render function that errors only breaks its own cell", async () => {
  env.setSchema("issue", issueSchema);
  const el = await render(`widgets.table(${twoIssues}, { columns = {
    { attribute = "name" },
    { label = "Key", render = function(obj)
        if obj.name == "a" then error("boom") end
        return "K-" .. obj.name
      end },
  } })`);
  const cells = Array.from(
    el.querySelectorAll(".sb-table-row:not(.sb-table-header) .sb-data-cell"),
  ) as HTMLElement[];
  expect(cells.length).toBe(4);
  expect(cells[1].querySelector("[aria-invalid=true]")?.textContent).toContain(
    "boom",
  );
  expect(cells[2].textContent).toBe("b");
  expect(cells[3].textContent).toBe("K-b");
});

// Editing

async function editTable(row: string, attrs: string, extra = "") {
  const el = await render(
    `widgets.table({ ${row} }, { columns = { ${attrs} }${extra} })`,
  );
  const cell = (a: string) =>
    el.querySelector(`.sb-data-cell[data-attribute=${a}]`) as HTMLElement;
  return { el, cell };
}

const pageRow = (extra: string) =>
  `{ tag = "page", tags = { "issue" }, name = "a", ref = "a", ${extra} }`;

function key(target: Element, k: string) {
  target.dispatchEvent(
    new window.KeyboardEvent("keydown", { key: k, bubbles: true }),
  );
}

test("picking an enum value saves it through object.update", async () => {
  env.setSchema("issue", issueSchema);
  const { cell } = await editTable(
    pageRow(`status = "open"`),
    `{ attribute = "status", editable = true }`,
  );
  const select = cell("status").querySelector("select") as HTMLSelectElement;
  select.value = "done";
  select.dispatchEvent(new window.Event("change", { bubbles: true }));
  await env.flush();
  expect(env.updatesLog.length).toBe(1);
  expect(env.updatesLog[0].patch).toEqual({ status: "done" });
  expect(env.updatesLog[0].target.ref).toBe("a");
  expect(cell("status").querySelector("option[selected]")?.textContent).toBe(
    "done",
  );
});

test("a text cell edits in place and saves on Enter", async () => {
  env.setSchema("issue", issueSchema);
  const { cell } = await editTable(
    pageRow(`note = "2026-01-01"`),
    `{ attribute = "note", editable = true }`,
  );
  expect(cell("note").getAttribute("tabindex")).toBe("0");
  cell("note").click();
  await env.flush();
  const input = cell("note").querySelector("input, textarea") as
    | HTMLInputElement
    | HTMLTextAreaElement;
  expect(input).not.toBeNull();
  expect(input.value).toBe("2026-01-01");
  input.value = "2026-03-03";
  key(input, "Enter");
  await env.flush();
  expect(env.updatesLog.length).toBe(1);
  expect(env.updatesLog[0].patch).toEqual({ note: "2026-03-03" });
  expect(cell("note").querySelector("input, textarea")).toBeNull();
  expect(cell("note").textContent).toBe("2026-03-03");
});

test("Escape puts the old value back without saving", async () => {
  env.setSchema("issue", issueSchema);
  const { cell } = await editTable(
    pageRow(`note = "2026-01-01"`),
    `{ attribute = "note", editable = true }`,
  );
  cell("note").click();
  await env.flush();
  const input = cell("note").querySelector(
    "input, textarea",
  ) as HTMLInputElement;
  input.value = "2026-09-09";
  key(input, "Escape");
  await env.flush();
  expect(cell("note").querySelector("input, textarea")).toBeNull();
  expect(cell("note").textContent).toBe("2026-01-01");
  expect(env.updatesLog.length).toBe(0);
});

test("clearing a value removes the attribute", async () => {
  env.setSchema("issue", issueSchema);
  const { cell } = await editTable(
    pageRow(`note = "2026-01-01"`),
    `{ attribute = "note", editable = true }`,
  );
  cell("note").click();
  await env.flush();
  const input = cell("note").querySelector(
    "input, textarea",
  ) as HTMLInputElement;
  input.value = "";
  key(input, "Enter");
  await env.flush();
  expect(env.updatesLog.length).toBe(1);
  expect(env.updatesLog[0].patch).toEqual({});
  expect(env.updatesLog[0].options).toEqual({ remove: ["note"] });
  expect(cell("note").textContent).toBe("");
});

test("an invalid value keeps the editor open, marked, until corrected or cancelled", async () => {
  env.setSchema("issue", issueSchema);
  env.rejectValues(["nope"]);
  const { cell } = await editTable(
    pageRow(`note = "2026-01-01"`),
    `{ attribute = "note", editable = true }`,
  );
  cell("note").click();
  await env.flush();
  const input = cell("note").querySelector(
    "input, textarea",
  ) as HTMLInputElement;
  input.value = "nope";
  key(input, "Enter");
  await env.flush();
  expect(env.updatesLog.length).toBe(0);
  expect(cell("note").getAttribute("aria-invalid")).toBe("true");
  expect(env.flashes[0].kind).toBe("error");
  // The typed value stays in the open editor so it can be corrected
  expect(cell("note").querySelector("input, textarea")).toBe(input);
  expect(input.value).toBe("nope");
  expect(input.getAttribute("aria-invalid")).toBe("true");
  input.value = "fixed";
  key(input, "Enter");
  await env.flush();
  expect(env.updatesLog.map((u) => u.patch)).toEqual([{ note: "fixed" }]);
  expect(cell("note").hasAttribute("aria-invalid")).toBe(false);
  expect(cell("note").textContent).toBe("fixed");
});

test("a refused save restores the value, flashes, and the next edit still works", async () => {
  env.setSchema("issue", issueSchema);
  env.failNextUpdates(0);
  const { cell } = await editTable(
    pageRow(`note = "2026-01-01"`),
    `{ attribute = "note", editable = true }`,
  );
  const edit = async (v: string) => {
    cell("note").click();
    await env.flush();
    const input = cell("note").querySelector(
      "input, textarea",
    ) as HTMLInputElement;
    input.value = v;
    key(input, "Enter");
    await env.flush();
  };
  await edit("2026-05-05");
  expect(cell("note").textContent).toBe("2026-01-01");
  expect(env.flashes.length).toBe(1);
  expect(env.flashes[0].kind).toBe("error");
  expect(env.flashes[0].msg).toBe("Failed to save note: disk full");
  expect(env.updatesLog.length).toBe(0);
  await edit("2026-06-06");
  expect(env.updatesLog[0].patch).toEqual({ note: "2026-06-06" });
  expect(cell("note").textContent).toBe("2026-06-06");
});

test("boolean cells toggle through object.update", async () => {
  env.setSchema("issue", issueSchema);
  const { cell } = await editTable(
    pageRow(`done = false`),
    `{ attribute = "done", editable = true }`,
  );
  const box = cell("done").querySelector("input") as HTMLInputElement;
  box.checked = true;
  box.dispatchEvent(new window.Event("change", { bubbles: true }));
  await env.flush();
  expect(env.updatesLog[0].patch).toEqual({ done: true });
});

test("a refusal after a successful save keeps the saved value, and the next edit writes", async () => {
  env.setSchema("issue", issueSchema);
  const { cell } = await editTable(
    pageRow(`note = "A"`),
    `{ attribute = "note", editable = true }`,
  );
  const edit = async (v: string) => {
    cell("note").click();
    await env.flush();
    const input = cell("note").querySelector("textarea") as HTMLTextAreaElement;
    input.value = v;
    key(input, "Enter");
    await env.flush();
  };
  await edit("B");
  expect(cell("note").textContent).toBe("B");
  env.failNextUpdates(0);
  await edit("C");
  expect(cell("note").textContent).toBe("B");
  expect(cell("note").querySelector("textarea")).toBeNull();
  expect(env.flashes[0].kind).toBe("error");
  await edit("D");
  expect(env.updatesLog.map((u) => u.patch)).toEqual([
    { note: "B" },
    { note: "D" },
  ]);
  expect(cell("note").textContent).toBe("D");
});

const sortRows = `{
  { tag = "page", tags = { "issue" }, name = "r1", ref = "r1", note = "b", due = "2026-03-01" },
  { tag = "page", tags = { "issue" }, name = "r2", ref = "r2", note = "c", due = "2026-01-01" },
  { tag = "page", tags = { "issue" }, name = "r3", ref = "r3", note = "a", due = "2026-02-01" },
}`;

const bodyOrder = (el: HTMLElement) =>
  Array.from(el.querySelectorAll(".sb-table-row:not(.sb-table-header)")).map(
    (r) => r.querySelector("[data-attribute=name]")?.textContent,
  );

const sortButton = (el: HTMLElement, label: string) =>
  el.querySelector(
    `button.sb-table-sort[aria-label="Sort by ${label}"]`,
  ) as HTMLElement | null;

const ariaSorts = (el: HTMLElement) =>
  Array.from(el.querySelectorAll("[role=columnheader]")).map((h) =>
    h.getAttribute("aria-sort"),
  );

async function clickSort(el: HTMLElement, label: string) {
  sortButton(el, label)!.click();
  await env.flush();
}

const sortColumns = `{ { attribute = "name" },
  { attribute = "note", sortable = true }, { attribute = "due", sortable = true } }`;

test("sort button cycles ascending, descending, off", async () => {
  env.setSchema("issue", issueSchema);
  const el = await render(
    `widgets.table(${sortRows}, { columns = ${sortColumns} })`,
  );
  expect(sortButton(el, "name")).toBeNull();
  expect(bodyOrder(el)).toEqual(["r1", "r2", "r3"]);
  expect(ariaSorts(el)).toEqual([null, "none", "none"]);
  await clickSort(el, "note");
  expect(bodyOrder(el)).toEqual(["r3", "r1", "r2"]);
  expect(ariaSorts(el)).toEqual([null, "ascending", "none"]);
  await clickSort(el, "note");
  expect(bodyOrder(el)).toEqual(["r2", "r1", "r3"]);
  expect(ariaSorts(el)).toEqual([null, "descending", "none"]);
  await clickSort(el, "note");
  expect(bodyOrder(el)).toEqual(["r1", "r2", "r3"]);
  expect(ariaSorts(el)).toEqual([null, "none", "none"]);
});

test("sorting another column clears the first", async () => {
  env.setSchema("issue", issueSchema);
  const el = await render(
    `widgets.table(${sortRows}, { columns = ${sortColumns} })`,
  );
  await clickSort(el, "note");
  await clickSort(el, "due");
  expect(bodyOrder(el)).toEqual(["r2", "r3", "r1"]);
  expect(ariaSorts(el)).toEqual([null, "none", "ascending"]);
});

// Filters

const filterSchema = {
  ...issueSchema,
  properties: {
    ...issueSchema.properties,
    points: { type: "number" },
  },
};

const filterRows = `{
  { tag = "page", tags = { "issue" }, name = "r1", ref = "r1", status = "open", assignee = "@alice", done = true, points = 1, due = "2026-01-01", note = "alpha" },
  { tag = "page", tags = { "issue" }, name = "r2", ref = "r2", status = "done", assignee = "@bob", done = false, points = 5, due = "2026-02-02", note = "beta" },
  { tag = "page", tags = { "issue" }, name = "r3", ref = "r3", status = "open", assignee = "@alice @carol", done = false, points = 9, due = "2026-03-03", note = "alphabet" },
}`;

const filterColumns = `{ { attribute = "name" },
  { attribute = "status", filter = true, editable = true, sortable = true },
  { attribute = "assignee", filter = true },
  { attribute = "done", filter = true },
  { attribute = "points", filter = true },
  { attribute = "due", filter = true },
  { attribute = "note", filter = true, editable = true } }`;

async function filterTable(extra = "") {
  env.setSchema("issue", filterSchema);
  return render(
    `widgets.table(${filterRows}, { columns = ${filterColumns}${extra} })`,
  );
}

const visibleRows = (el: HTMLElement) =>
  Array.from(el.querySelectorAll(".sb-table-row:not(.sb-table-header)"))
    .filter((r) => !r.hasAttribute("hidden"))
    .map((r) => r.querySelector("[data-attribute=name]")?.textContent)
    .sort();

const filterButton = (el: HTMLElement, label: string) =>
  el.querySelector(
    `button.sb-table-filter[aria-label="Filter by ${label}"]`,
  ) as HTMLElement;

async function openFilter(el: HTMLElement, label: string) {
  const button = filterButton(el, label);
  button.click();
  await env.flush();
  return button.parentElement!.querySelector(
    ".sb-table-filter-popover",
  ) as HTMLElement;
}

async function fire(node: Element, type: string) {
  node.dispatchEvent(new window.Event(type, { bubbles: true }));
  await env.flush();
}

async function setChecked(box: Element, checked: boolean) {
  (box as HTMLInputElement).checked = checked;
  await fire(box, "change");
}

const clearButton = (el: HTMLElement) =>
  el.querySelector(
    ".sb-table-header button.sb-table-clear-filters",
  ) as HTMLElement | null;

test("a values filter shows the enum values as checkboxes", async () => {
  const el = await filterTable();
  const popover = await openFilter(el, "State");
  expect(
    Array.from(popover.querySelectorAll(".sb-in-enum-chip")).map(
      (c) => c.textContent,
    ),
  ).toEqual(["open", "done"]);
  const boxes = popover.querySelectorAll("input[type=checkbox]");
  expect(boxes.length).toBe(2);
  await setChecked(boxes[0], true);
  expect(visibleRows(el)).toEqual(["r1", "r3"]);
  expect(filterButton(el, "State").getAttribute("aria-pressed")).toBe("true");
  await setChecked(boxes[1], true);
  expect(visibleRows(el)).toEqual(["r1", "r2", "r3"]);
  await setChecked(boxes[0], false);
  await setChecked(boxes[1], false);
  expect(visibleRows(el)).toEqual(["r1", "r2", "r3"]);
  expect(filterButton(el, "State").getAttribute("aria-pressed")).toBe("false");
});

test("filters outlive a reload on this device", async () => {
  const el = await filterTable();
  document.body.append(el);
  let next: HTMLElement | undefined;
  try {
    const states = await openFilter(el, "State");
    await setChecked(states.querySelectorAll("input[type=checkbox]")[0], true);
    const people = await openFilter(el, "assignee");
    await setChecked(people.querySelectorAll("input[type=checkbox]")[0], true);
    // The sort is kept too: ascending, then descending
    await clickSort(el, "State");
    await clickSort(el, "State");
    const shownBefore = visibleRows(el);
    env.reload();
    next = await filterTable();
    el.replaceWith(next);
    expect(visibleRows(next)).toEqual(shownBefore);
    expect(filterButton(next, "State").getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(stateSort(next)).toBe("descending");
    const reopened = await openFilter(next, "State");
    const boxes = reopened.querySelectorAll("input[type=checkbox]");
    expect((boxes[0] as HTMLInputElement).checked).toBe(true);
    expect((boxes[1] as HTMLInputElement).checked).toBe(false);
    // Turned off, the sort stays off after the next reload
    await clickSort(next, "State");
    env.reload();
    const third = await filterTable();
    next.replaceWith(third);
    next = third;
    expect(stateSort(third)).toBe("none");
  } finally {
    el.remove();
    next?.remove();
  }
});

const stateSort = (el: HTMLElement) =>
  sortButton(el, "State")!
    .closest("[role=columnheader]")!
    .getAttribute("aria-sort");

test("a boolean filter is Yes, No or Any", async () => {
  const el = await filterTable();
  const popover = await openFilter(el, "done");
  const choice = (name: string) =>
    Array.from(popover.querySelectorAll("button")).find(
      (b) => b.textContent === name,
    ) as HTMLElement;
  expect(choice("Any").getAttribute("aria-pressed")).toBe("true");
  choice("Yes").click();
  await env.flush();
  expect(visibleRows(el)).toEqual(["r1"]);
  expect(choice("Yes").getAttribute("aria-pressed")).toBe("true");
  expect(choice("Any").getAttribute("aria-pressed")).toBe("false");
  expect(filterButton(el, "done").getAttribute("aria-pressed")).toBe("true");
  choice("No").click();
  await env.flush();
  expect(visibleRows(el)).toEqual(["r2", "r3"]);
  choice("Any").click();
  await env.flush();
  expect(visibleRows(el)).toEqual(["r1", "r2", "r3"]);
  expect(filterButton(el, "done").getAttribute("aria-pressed")).toBe("false");
});

test("a number range filter takes from and to", async () => {
  const el = await filterTable();
  const popover = await openFilter(el, "points");
  const inputs = popover.querySelectorAll("input[type=number]");
  expect(inputs.length).toBe(2);
  (inputs[0] as HTMLInputElement).value = "2";
  await fire(inputs[0], "change");
  expect(visibleRows(el)).toEqual(["r2", "r3"]);
  (inputs[1] as HTMLInputElement).value = "6";
  await fire(inputs[1], "change");
  expect(visibleRows(el)).toEqual(["r2"]);
  (inputs[0] as HTMLInputElement).value = "";
  await fire(inputs[0], "change");
  expect(visibleRows(el)).toEqual(["r1", "r2"]);
});

test("a contains filter matches as you type", async () => {
  const el = await filterTable();
  const popover = await openFilter(el, "note");
  const input = popover.querySelector("input[type=text]") as HTMLInputElement;
  input.value = "alpha";
  await fire(input, "input");
  expect(visibleRows(el)).toEqual(["r1", "r3"]);
  input.value = "ALPHABET";
  await fire(input, "input");
  expect(visibleRows(el)).toEqual(["r3"]);
  input.value = "";
  await fire(input, "input");
  expect(visibleRows(el)).toEqual(["r1", "r2", "r3"]);
  expect(filterButton(el, "note").getAttribute("aria-pressed")).toBe("false");
});

test("Clear filters resets every filter and its button goes away", async () => {
  const el = await filterTable();
  let popover = await openFilter(el, "State");
  await setChecked(popover.querySelectorAll("input[type=checkbox]")[1], true);
  popover = await openFilter(el, "note");
  const input = popover.querySelector("input[type=text]") as HTMLInputElement;
  input.value = "zzz";
  await fire(input, "input");
  expect(visibleRows(el)).toEqual([]);
  const clear = clearButton(el)!;
  expect(clear.textContent).toBe("Clear filters");
  clear.click();
  await env.flush();
  expect(visibleRows(el)).toEqual(["r1", "r2", "r3"]);
  expect(clearButton(el)).toBeNull();
  expect(filterButton(el, "State").getAttribute("aria-pressed")).toBe("false");
  expect(filterButton(el, "note").getAttribute("aria-pressed")).toBe("false");
  const reopened = await openFilter(el, "State");
  expect(
    Array.from(reopened.querySelectorAll("input[type=checkbox]")).some(
      (b) => (b as HTMLInputElement).checked,
    ),
  ).toBe(false);
});

// Drag to reorder

const issueRow = (name: string, extra = "") =>
  `{ tag = "page", tags = { "issue" }, name = "${name}", ref = "${name}"${extra ? `, ${extra}` : ""} }`;
const rankedRows = (...rows: [string, number | null][]) =>
  `{ ${rows
    .map(([n, r]) => issueRow(n, r === null ? "" : `rank = ${r}`))
    .join(", ")} }`;
const rect = (el: HTMLElement, top = 0, height = 30) => {
  el.getBoundingClientRect = () =>
    ({
      top,
      height,
      bottom: top + height,
      left: 0,
      right: 200,
      width: 200,
    }) as DOMRect;
};
const bodyRows = (el: HTMLElement) =>
  Array.from(
    el.querySelectorAll(".sb-table-row:not(.sb-table-header)"),
  ) as HTMLElement[];
const rowNamed = (el: HTMLElement, name: string) =>
  bodyRows(el).find(
    (r) => r.querySelector("[data-attribute=name]")?.textContent === name,
  ) as HTMLElement;
const handleOf = (el: HTMLElement, name: string) =>
  rowNamed(el, name).querySelector(
    ".sb-table-menu-cell .sb-in-more",
  ) as HTMLElement;
const controls = (el: HTMLElement) =>
  el.querySelectorAll(".sb-table-menu-cell .sb-in-more");
const dragEvent = (target: Element, type: string, clientY = 0) =>
  target.dispatchEvent(
    new window.MouseEvent(type, { bubbles: true, cancelable: true, clientY }),
  );

/** Drags the row `from` onto the top (before) or bottom half of the row `to` */
async function dragOnto(
  el: HTMLElement,
  from: string,
  to: string,
  before: boolean,
) {
  const target = rowNamed(el, to);
  rect(target);
  dragEvent(handleOf(el, from), "dragstart");
  dragEvent(target, "dragover", before ? 5 : 25);
  dragEvent(target, "drop", before ? 5 : 25);
  await env.flush();
}

const reorderColumns = `{ { attribute = "name" }, { attribute = "note", sortable = true, editable = true } }`;

async function reorderTable(rows: string, extra = "reorder = true") {
  env.setSchema("issue", issueSchema);
  const el = await render(
    `widgets.table(${rows}, { columns = ${reorderColumns}, ${extra} })`,
  );
  document.body.appendChild(el);
  return el;
}

/** Drags the row at 1-based position `from` to position `to`; returns the order and writes */
async function dragMove(rows: string, from: number, to: number) {
  env.reset();
  const el = await reorderTable(rows);
  try {
    const names = bodyOrder(el) as string[];
    await dragOnto(el, names[from - 1], names[to - 1], to < from);
    return {
      next: bodyOrder(el),
      updates: env.updatesLog.map((u) => ({
        name: u.target.name,
        rank: u.patch.rank,
      })),
    };
  } finally {
    el.remove();
  }
}

test("a failed drag puts the rows back and flashes an error", async () => {
  const el = await reorderTable(
    rankedRows(["a", 1000], ["b", 2000], ["c", 3000]),
  );
  try {
    env.failNextUpdates(0);
    await dragOnto(el, "c", "a", true);
    expect(bodyOrder(el)).toEqual(["a", "b", "c"]);
    expect(env.updatesLog).toEqual([]);
    expect(env.flashes.length).toBe(1);
    expect(env.flashes[0].kind).toBe("error");
    expect(env.flashes[0].msg).toBe("Failed to reorder: disk full");
  } finally {
    el.remove();
  }
});

test("reorder.attribute stores the order in another attribute", async () => {
  env.setSchema("issue", issueSchema);
  // Decoy ranks in the opposite order show which attribute is read
  const el = await reorderTable(
    `{ ${[
      issueRow("p1", "priority = 1000, rank = 3"),
      issueRow("p2", "priority = 2000, rank = 2"),
      issueRow("p3", "priority = 3000, rank = 1"),
    ].join(", ")} }`,
    `reorder = { attribute = "priority" }`,
  );
  try {
    expect(bodyOrder(el)).toEqual(["p1", "p2", "p3"]);
    await dragOnto(el, "p3", "p2", true);
    expect(bodyOrder(el)).toEqual(["p1", "p3", "p2"]);
    expect(env.updatesLog.map((u) => u.patch)).toEqual([{ priority: 1500 }]);
    // The item is passed as queried, for object.update's check against the index
    expect(env.updatesLog[0].target.priority).toBe(3000);
  } finally {
    el.remove();
  }
});

test("while a sort is active the controls stay but don't drag", async () => {
  const el = await reorderTable(
    rankedRows(["a", 1000], ["b", 2000], ["c", 3000]),
  );
  try {
    const stale = handleOf(el, "c");
    await clickSort(el, "note");
    expect(controls(el).length).toBe(3);
    expect(el.querySelector("[draggable]")).toBeNull();
    expect(stale.getAttribute("title")).toBe("Click for actions");
    const start = new window.MouseEvent("dragstart", {
      bubbles: true,
      cancelable: true,
    });
    stale.dispatchEvent(start);
    await env.flush();
    expect(start.defaultPrevented).toBe(true);
    expect(el.querySelector(".sb-table-dragging")).toBeNull();
    await clickSort(el, "note");
    await clickSort(el, "note");
    expect(controls(el).length).toBe(3);
    expect(handleOf(el, "a").getAttribute("draggable")).toBe("true");
    expect(handleOf(el, "a").getAttribute("title")).toBe(
      "Drag to move, click for actions",
    );
  } finally {
    el.remove();
  }
});

test("no dragging while a cell is being edited", async () => {
  const el = await reorderTable(
    rankedRows(["a", 1000], ["b", 2000], ["c", 3000]),
  );
  try {
    const cell = rowNamed(el, "a").querySelector(
      "[data-attribute=note]",
    ) as HTMLElement;
    cell.click();
    await env.flush();
    const textarea = cell.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    expect(el.querySelector("[draggable]")).toBeNull();
    const start = new window.MouseEvent("dragstart", {
      bubbles: true,
      cancelable: true,
    });
    handleOf(el, "c").dispatchEvent(start);
    await env.flush();
    expect(start.defaultPrevented).toBe(true);
    expect(el.querySelector(".sb-table-dragging")).toBeNull();
    await dragOnto(el, "c", "a", true);
    expect(env.updatesLog).toEqual([]);
    expect(bodyOrder(el)).toEqual(["a", "b", "c"]);
    // Closing the editor makes the handles draggable again
    key(textarea, "Escape");
    await env.flush();
    expect(cell.querySelector("textarea")).toBeNull();
    expect(handleOf(el, "a").getAttribute("draggable")).toBe("true");
    expect(el.querySelector(".sb-table-row[draggable]")).toBeNull();
  } finally {
    el.remove();
  }
});

test("readOnly leaves a reorder-only table without controls, a leading column or dragging", async () => {
  const el = await reorderTable(
    rankedRows(["a", 1000], ["b", 2000]),
    "reorder = true, readOnly = true",
  );
  try {
    expect(el.querySelector(".sb-in-more")).toBeNull();
    expect(el.querySelector(".sb-table-menu-cell")).toBeNull();
    expect(el.querySelector("[draggable]")).toBeNull();
  } finally {
    el.remove();
  }
});

test("rows keep their rank order when readOnly turns dragging off", async () => {
  const el = await reorderTable(
    rankedRows(["a", 3000], ["b", 1000], ["c", null], ["d", 2000]),
    "reorder = true, readOnly = true",
  );
  try {
    expect(bodyOrder(el)).toEqual(["b", "d", "a", "c"]);
  } finally {
    el.remove();
  }
});

// View state across live re-renders

const rowNamedIn = (el: HTMLElement, name: string) =>
  Array.from(el.querySelectorAll(".sb-table-row:not(.sb-table-header)")).find(
    (r) => r.querySelector("[data-attribute=name]")?.textContent === name,
  ) as HTMLElement;

test("a live re-render keeps the sort, filters, dimmed rows and an open editor's draft", async () => {
  const el = await filterTable();
  document.body.appendChild(el);
  let next: HTMLElement | undefined;
  try {
    await clickSort(el, "State");
    const popover = await openFilter(el, "note");
    const text = popover.querySelector("input[type=text]") as HTMLInputElement;
    text.value = "alpha";
    await fire(text, "input");
    // r1 is edited out of the filter: it stays, dimmed
    const r1 = rowNamedIn(el, "r1").querySelector(
      "[data-attribute=note]",
    ) as HTMLElement;
    r1.click();
    await env.flush();
    const r1Editor = r1.querySelector("textarea") as HTMLTextAreaElement;
    r1Editor.value = "gamma";
    key(r1Editor, "Enter");
    await env.flush();
    // r3's note is being typed when the update arrives
    const r3 = rowNamedIn(el, "r3").querySelector(
      "[data-attribute=note]",
    ) as HTMLElement;
    r3.click();
    await env.flush();
    const r3Editor = r3.querySelector("textarea") as HTMLTextAreaElement;
    r3Editor.value = "alphabet soup";
    r3Editor.setSelectionRange(5, 5);
    await fire(r3Editor, "input");
    expect(env.updatesLog.map((u) => u.patch)).toEqual([{ note: "gamma" }]);

    // The re-query returns new item tables with the saved value
    next = await render(
      `widgets.table(${filterRows.replace('note = "alpha" }', 'note = "gamma" }')}, { columns = ${filterColumns} })`,
    );
    expect(next).not.toBe(el);
    el.replaceWith(next);
    await env.flush();

    expect(ariaSorts(next)).toEqual([
      null,
      "ascending",
      null,
      null,
      null,
      null,
      null,
    ]);
    // A row the restored filter hides is never built
    expect(bodyOrder(next)).toEqual(["r1", "r3"]);
    expect(filterButton(next, "note").getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(visibleRows(next)).toEqual(["r1", "r3"]);
    expect(
      rowNamedIn(next, "r1").classList.contains("sb-table-row-stale"),
    ).toBe(true);
    const reopened = rowNamedIn(next, "r3").querySelector(
      "[data-attribute=note] textarea",
    ) as HTMLTextAreaElement;
    expect(reopened).not.toBeNull();
    expect(reopened.value).toBe("alphabet soup");
    expect(document.activeElement).toBe(reopened);
    expect(reopened.selectionStart).toBe(5);
    // Nothing else was written by the swap, and the draft saves as a change
    expect(env.updatesLog.length).toBe(1);
    key(reopened, "Enter");
    await env.flush();
    expect(env.updatesLog.length).toBe(2);
    expect(env.updatesLog[1].patch).toEqual({ note: "alphabet soup" });
    expect(env.updatesLog[1].target.ref).toBe("r3");

    // Changing a filter forgets the edited rows: r1 no longer matches
    const again = await openFilter(next, "note");
    const field = again.querySelector("input[type=text]") as HTMLInputElement;
    expect(field.value).toBe("alpha");
    field.value = "alph";
    await fire(field, "input");
    expect(visibleRows(next)).toEqual(["r3"]);
    // A row the filters hide leaves the DOM
    expect(rowNamedIn(next, "r1")).toBeUndefined();
  } finally {
    el.remove();
    next?.remove();
  }
});

test("tables with different stateKeys keep separate view state", async () => {
  env.setSchema("issue", issueSchema);
  const table = (id: string) =>
    render(
      `widgets.table(${sortRows}, { stateKey = "${id}", columns = ${sortColumns} })`,
    );
  const a = await table("a");
  const b = await table("b");
  document.body.append(a, b);
  const shown: HTMLElement[] = [a, b];
  try {
    await clickSort(a, "note");
    expect(bodyOrder(a)).toEqual(["r3", "r1", "r2"]);
    const b2 = await table("b");
    b.replaceWith(b2);
    shown.push(b2);
    expect(ariaSorts(b2)).toEqual([null, "none", "none"]);
    expect(bodyOrder(b2)).toEqual(["r1", "r2", "r3"]);
    const a2 = await table("a");
    a.replaceWith(a2);
    shown.push(a2);
    expect(ariaSorts(a2)).toEqual([null, "ascending", "none"]);
    expect(bodyOrder(a2)).toEqual(["r3", "r1", "r2"]);
  } finally {
    for (const el of shown) el.remove();
  }
});

test("a render column with an attribute shows its render and still edits the attribute", async () => {
  env.setSchema("issue", issueSchema);
  const { cell } = await editTable(
    pageRow(""),
    `{ attribute = "note", editable = true,
       render = function(obj) return obj.note or ("untitled " .. obj.name) end }`,
  );
  expect(cell("note").textContent).toBe("untitled a");
  cell("note").click();
  await env.flush();
  const input = cell("note").querySelector("textarea") as HTMLTextAreaElement;
  expect(input.value).toBe("");
  input.value = "Named";
  key(input, "Enter");
  await env.flush();
  expect(env.updatesLog.map((u) => u.patch)).toEqual([{ note: "Named" }]);
  expect(cell("note").textContent).toBe("Named");
});

// Tables without a schema: inferred columns

const looseRows = `{
  { tag = "task", ref = "p@1", page = "p", pos = 1, range = { 1, 2 }, itags = { "task" }, ["$x"] = 1,
    name = "r1", n = 10, due = "2026-01-10", note = "alpha beta", done = false },
  { tag = "task", ref = "p@2", page = "p", pos = 2, name = "r2", n = 9, due = "2026-02-10", note = "gamma", done = true },
  { tag = "task", ref = "p@3", page = "p", pos = 3, name = "r3", n = 100, due = "2026-03-10", note = "alpha", done = false },
}`;

const headerLabels = (el: HTMLElement) =>
  Array.from(el.querySelectorAll(".sb-table-header [role=columnheader]")).map(
    (h) => h.textContent,
  );

test("without a schema the columns are the rows' attributes in first-seen order, minus bookkeeping", async () => {
  const el = await render(`widgets.table(${looseRows})`);
  expect(headerLabels(el)).toEqual(["name", "n", "due", "note", "done"]);
});

test("a column marked editable without a declared property is read-only with a hint and never writes", async () => {
  const { cell } = await editTable(
    `{ tag = "task", ref = "a", name = "a", note = "hello" }`,
    `{ attribute = "note", editable = true }`,
  );
  const note = cell("note");
  expect(note.getAttribute("title")).toBe(
    "Define a schema for note to edit it",
  );
  expect(note.hasAttribute("tabindex")).toBe(false);
  note.click();
  key(note, "Enter");
  await env.flush();
  expect(note.querySelector("input, textarea, select")).toBeNull();
  expect(env.updatesLog).toEqual([]);
});

test("a mixed table edits its declared columns and not the inferred ones", async () => {
  env.setSchema("issue", issueSchema);
  const { cell } = await editTable(
    pageRow(`status = "open", extra = "x"`),
    `{ attribute = "status", editable = true }, { attribute = "extra", editable = true }`,
  );
  const select = cell("status").querySelector("select") as HTMLSelectElement;
  select.value = "done";
  select.dispatchEvent(new window.Event("change", { bubbles: true }));
  await env.flush();
  expect(env.updatesLog.map((u) => u.patch)).toEqual([{ status: "done" }]);
  expect(cell("status").hasAttribute("title")).toBe(false);
  expect(cell("extra").getAttribute("title")).toBe(
    "Define a schema for extra to edit it",
  );
  cell("extra").click();
  await env.flush();
  expect(cell("extra").querySelector("input, textarea")).toBeNull();
});

test("reordering works on rows without a schema", async () => {
  const rows = `{
    { tag = "page", ref = "a", name = "a", rank = 1000 },
    { tag = "page", ref = "b", name = "b", rank = 2000 },
    { tag = "page", ref = "c", name = "c", rank = 3000 } }`;
  const el = await render(`widgets.table(${rows}, { reorder = true })`);
  document.body.appendChild(el);
  try {
    expect(bodyOrder(el)).toEqual(["a", "b", "c"]);
    await dragOnto(el, "c", "a", true);
    expect(bodyOrder(el)).toEqual(["c", "a", "b"]);
    expect(env.updatesLog.length).toBeGreaterThan(0);
    expect(env.updatesLog.every((u) => "rank" in u.patch)).toBe(true);
  } finally {
    el.remove();
  }
});

// Computed columns (`value`), `type` shorthand, `stateKey`, `reorder.attribute`

const cellTexts = (el: HTMLElement, attribute: string) =>
  Array.from(
    el.querySelectorAll(
      `.sb-table-row:not(.sb-table-header) [data-attribute=${attribute}]`,
    ),
  ).map((c) => c.textContent);

test("a value column shows its computed value, and sorts by it", async () => {
  env.setSchema("issue", issueSchema);
  const el = await render(`widgets.table(${sortRows}, { columns = {
    { attribute = "name" },
    { label = "Shout", value = function(obj) return string.upper(obj.note) end, sortable = true } } })`);
  const shown = Array.from(
    el.querySelectorAll(".sb-table-row:not(.sb-table-header)"),
  ).map((r) => r.querySelectorAll(".sb-data-cell")[1].textContent);
  expect(shown).toEqual(["B", "C", "A"]);
  await clickSort(el, "Shout");
  expect(bodyOrder(el)).toEqual(["r3", "r1", "r2"]);
  await clickSort(el, "Shout");
  expect(bodyOrder(el)).toEqual(["r2", "r1", "r3"]);
});

test("a value column filters by its computed value, and render only changes the look", async () => {
  env.setSchema("issue", issueSchema);
  const el = await render(`widgets.table(${sortRows}, { columns = {
    { attribute = "name" },
    { label = "Shout", filter = true, value = function(obj) return string.upper(obj.note) end,
      render = function(obj) return "<" .. obj.note .. ">" end } } })`);
  const shown = Array.from(
    el.querySelectorAll(".sb-table-row:not(.sb-table-header)"),
  ).map((r) => r.querySelectorAll(".sb-data-cell")[1].textContent);
  expect(shown).toEqual(["<b>", "<c>", "<a>"]);
  const body = await openFilter(el, "Shout");
  const input = body.querySelector("input[type=text]") as HTMLInputElement;
  input.value = "B";
  await fire(input, "input");
  expect(visibleRows(el)).toEqual(["r1"]);
  input.value = "b";
  await fire(input, "input");
  expect(visibleRows(el)).toEqual(["r1"]);
  input.value = "";
  await fire(input, "input");
  expect(visibleRows(el)).toEqual(["r1", "r2", "r3"]);
});

test("a render column with an attribute sorts and filters by the attribute", async () => {
  env.setSchema("issue", issueSchema);
  const el = await render(`widgets.table(${sortRows}, { columns = {
    { attribute = "name" },
    { attribute = "note", sortable = true, filter = true,
      render = function(obj) return "~" .. obj.name end } } })`);
  expect(cellTexts(el, "note")).toEqual(["~r1", "~r2", "~r3"]);
  await clickSort(el, "note");
  expect(bodyOrder(el)).toEqual(["r3", "r1", "r2"]);
  const body = await openFilter(el, "note");
  const input = body.querySelector("input[type=text]") as HTMLInputElement;
  input.value = "c";
  await fire(input, "input");
  expect(visibleRows(el)).toEqual(["r2"]);
});

const columnError = async (column: string, extra = "") => {
  env.setSchema("issue", issueSchema);
  const el = await render(
    `widgets.table(${sortRows}, { ${extra} columns = { { attribute = "name" }, ${column} } })`,
  );
  expect(el.classList.contains("sb-table-error")).toBe(true);
  return el.textContent;
};

test("old-style or invalid reorder options are errors", async () => {
  const reorder = 'widgets.table: reorder takes true or { attribute = "…" }';
  expect(
    await columnError(
      `{ attribute = "note" }`,
      `reorder = { rankField = "x" },`,
    ),
  ).toBe(reorder);
  expect(await columnError(`{ attribute = "note" }`, `reorder = "yes",`)).toBe(
    reorder,
  );
  expect(
    await columnError(
      `{ attribute = "note" }`,
      `reorder = { attribute = "" },`,
    ),
  ).toBe(reorder);
  expect(
    await columnError(
      `{ attribute = "note" }`,
      `reorder = { attribute = "a", extra = 1 },`,
    ),
  ).toBe(reorder);
});

test("a value column is read-only even when editable is asked for", async () => {
  env.setSchema("issue", issueSchema);
  const el =
    await render(`widgets.table(${sortRows}, { editable = true, columns = {
    { label = "Shout", value = function(obj) return string.upper(obj.note) end, editable = true } } })`);
  const cell = el.querySelector(
    ".sb-table-row:not(.sb-table-header) .sb-data-cell",
  ) as HTMLElement;
  cell.click();
  await env.flush();
  expect(cell.querySelector("textarea, input")).toBeNull();
  expect(env.updatesLog).toEqual([]);
});

test("a value that errors only breaks its own cell", async () => {
  env.setSchema("issue", issueSchema);
  const el = await render(`widgets.table(${sortRows}, { columns = {
    { attribute = "name" },
    { label = "V", sortable = true, value = function(obj)
        if obj.name == "r1" then error("boom") end
        return obj.name
      end } } })`);
  const cells = Array.from(
    el.querySelectorAll(".sb-table-row:not(.sb-table-header) .sb-data-cell"),
  ) as HTMLElement[];
  expect(cells[1].querySelector("[aria-invalid=true]")?.textContent).toContain(
    "boom",
  );
  expect(cells[3].textContent).toBe("r2");
  await clickSort(el, "V");
  expect(bodyOrder(el)).toEqual(["r2", "r3", "r1"]);
});

test("type shorthand declares the column: number sorts numerically and edits", async () => {
  const rows = `{
    { tag = "task", ref = "a", name = "r1", n = 10 },
    { tag = "task", ref = "b", name = "r2", n = 9 },
    { tag = "task", ref = "c", name = "r3", n = 100 } }`;
  const el = await render(`widgets.table(${rows}, { columns = {
    { attribute = "name" },
    { attribute = "n", type = "number", sortable = true, editable = true } } })`);
  await clickSort(el, "n");
  expect(bodyOrder(el)).toEqual(["r2", "r1", "r3"]);
  const cell = el.querySelector(
    ".sb-table-row:not(.sb-table-header) [data-attribute=n]",
  ) as HTMLElement;
  // Declared by `type`, so it isn't the read-only inferred case
  expect(cell.hasAttribute("title")).toBe(false);
  expect(cell.getAttribute("tabindex")).toBe("0");
});

test("type shorthand: boolean shows a checkbox, ref a link, text and markdown plain text, url text", async () => {
  const rows = `{ { tag = "task", ref = "a", name = "r1", b = true, r = "[[Some Page]]",
    t = "hello", m = "**md**", u = "https://example.com" } }`;
  const el = await render(`widgets.table(${rows}, { columns = {
    { attribute = "b", type = "boolean" }, { attribute = "r", type = "ref" },
    { attribute = "t", type = "text" }, { attribute = "m", type = "markdown" },
    { attribute = "u", type = "url" } } })`);
  const cell = (a: string) =>
    el.querySelector(
      `.sb-table-row:not(.sb-table-header) [data-attribute=${a}]`,
    ) as HTMLElement;
  expect((cell("b").querySelector("input") as HTMLInputElement).checked).toBe(
    true,
  );
  expect(cell("r").querySelector("a.wiki-link")?.getAttribute("data-ref")).toBe(
    "Some Page",
  );
  expect(cell("t").textContent).toBe("hello");
  expect(cell("m").textContent).toBe("**md**");
  expect(cell("u").textContent).toBe("https://example.com");
  expect(cell("u").querySelector("a")).toBeNull();
});

test("schema wins over type", async () => {
  const rows = `{ { tag = "task", ref = "a", name = "r1", n = 5 } }`;
  const el = await render(`widgets.table(${rows}, { columns = {
    { attribute = "n", type = "boolean", schema = { type = "number" }, editable = true } } })`);
  const cell = el.querySelector(
    ".sb-table-row:not(.sb-table-header) [data-attribute=n]",
  ) as HTMLElement;
  expect(cell.textContent).toBe("5");
  expect(cell.querySelector("input[type=checkbox]")).toBeNull();
});

// Row actions

const actionRows = `{
  { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open", done = false },
  { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "done", done = true },
}`;

async function actionTable(actions: string, extra = "") {
  await env.lua("calls = {} out = 1");
  env.setSchema("issue", issueSchema);
  return render(
    `widgets.table(${actionRows}, { columns = { { attribute = "name" }, { attribute = "status", editable = true } }, actions = ${actions}${extra} })`,
  );
}

const moreButton = (row: Element) =>
  row.querySelector(".sb-in-more") as HTMLElement | null;

async function openRowMenu(row: Element) {
  moreButton(row)!.click();
  await env.flush();
  return Array.from(
    row.querySelectorAll(".sb-in-menu .sb-in-option"),
  ) as HTMLElement[];
}

const labels = (items: Element[]) =>
  items.map((i) => i.querySelector(".sb-in-option-label")?.textContent);

const simpleAction = `{ label = "Do it", run = function(o) table.insert(calls, o.name) end }`;

test("when hides actions per row and a row with none keeps its cell without a menu", async () => {
  const el = await actionTable(`{
    { label = "Close", when = function(o) return not o.done end, run = function() end },
    { label = "Reopen", when = function(o) return o.done end, run = function() end },
  }`);
  const rows = bodyRows(el);
  expect(labels(await openRowMenu(rows[0]))).toEqual(["Close"]);
  expect(labels(await openRowMenu(rows[1]))).toEqual(["Reopen"]);
  const none = await actionTable(
    `{ { label = "Never", when = function() return false end, run = function() end } }`,
  );
  for (const row of bodyRows(none)) {
    expect(moreButton(row)).toBeNull();
    expect(row.children.length).toBe(3);
  }
});

test("when sees the row's optimistic values", async () => {
  const el = await actionTable(
    `{ { label = "Reopen", when = function(o) return o.status == "done" end, run = function() end } }`,
  );
  const rows = bodyRows(el);
  expect(moreButton(rows[0])).toBeNull();
  const select = rows[0].querySelector("select") as HTMLSelectElement;
  select.value = "done";
  select.dispatchEvent(new window.Event("change", { bubbles: true }));
  await env.flush();
  expect(labels(await openRowMenu(rows[0]))).toEqual(["Reopen"]);
});

test("requireMode rw hides an action in read-only mode and with opts.readOnly", async () => {
  const actions = `{
    { label = "Edit", requireMode = "rw", run = function() end },
    { label = "Open", run = function() end },
  }`;
  expect(
    labels(await openRowMenu(bodyRows(await actionTable(actions))[0])),
  ).toEqual(["Edit", "Open"]);
  env.setMode("ro");
  expect(
    labels(await openRowMenu(bodyRows(await actionTable(actions))[0])),
  ).toEqual(["Open"]);
  env.setMode("rw");
  const ro = await actionTable(actions, ", readOnly = true");
  expect(labels(await openRowMenu(bodyRows(ro)[0]))).toEqual(["Open"]);
  const only = await actionTable(
    `{ { label = "Edit", requireMode = "rw", run = function() end } }`,
    ", readOnly = true",
  );
  expect(moreButton(bodyRows(only)[0])).toBeNull();
});

test("picking an action runs it with the queried object", async () => {
  const el = await actionTable(`{ ${simpleAction} }`);
  const rows = bodyRows(el);
  const items = await openRowMenu(rows[1]);
  items[0].click();
  await env.flush();
  expect(await env.lua("out = calls")).toEqual(["b"]);
});

test("a second pick while the action runs does not run it twice", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  (window as any).waitGate = () => gate;
  const el = await actionTable(`{ { label = "Slow", run = function(o)
    table.insert(calls, o.name)
    js.window.waitGate()
  end } }`);
  const row = bodyRows(el)[0];
  (await openRowMenu(row))[0].click();
  await env.flush();
  // Still running: the menu reopens with its entries disabled
  const [again] = await openRowMenu(row);
  expect(again.getAttribute("aria-disabled")).toBe("true");
  again.click();
  await env.flush();
  expect(env.flashes.map((f) => f.msg)).toEqual(["Running…"]);
  release();
  await env.flush();
  const [done] = await openRowMenu(row);
  expect(done.getAttribute("aria-disabled")).toBeNull();
  done.click();
  await env.flush();
  expect(await env.lua("out = calls")).toEqual(["a", "a"]);
  delete (window as any).waitGate;
});

test("Shift+F10 and the ContextMenu key on a focused cell open the menu", async () => {
  const el = await actionTable(`{ ${simpleAction} }`);
  const [a, b] = bodyRows(el);
  const press = (target: Element, init: KeyboardEventInit) => {
    const e = new window.KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    target.dispatchEvent(e);
    return e;
  };
  const e1 = press(a.querySelector("[data-attribute=name]")!, {
    key: "F10",
    shiftKey: true,
  });
  await env.flush();
  expect(e1.defaultPrevented).toBe(true);
  expect(a.querySelector(".sb-in-menu")).not.toBeNull();
  press(b.querySelector("[data-attribute=name]")!, { key: "ContextMenu" });
  await env.flush();
  expect(b.querySelector(".sb-in-menu")).not.toBeNull();
  const plain = press(b.querySelector("[data-attribute=name]")!, {
    key: "F10",
  });
  expect(plain.defaultPrevented).toBe(false);
});

// List-kind cell editors

const attached: HTMLElement[] = [];
afterEach(() => {
  for (const el of attached.splice(0)) el.remove();
});

const lastPatch = () => env.updatesLog[env.updatesLog.length - 1].patch;

async function openChips(value: string, attribute = "assignee") {
  env.setSchema("issue", issueSchema);
  await env.lua(
    `system.invokeFunction = function() return { { name = "ana" } } end out = 1`,
  );
  const t = await editTable(
    pageRow(`${attribute} = ${value}`),
    `{ attribute = "${attribute}", editable = true }`,
  );
  document.body.appendChild(t.el);
  attached.push(t.el);
  t.cell(attribute).click();
  await env.flush();
  const chipLabels = () =>
    Array.from(t.cell(attribute).querySelectorAll(".sb-in-chip-label")).map(
      (n) => n.textContent,
    );
  const input = t.cell(attribute).querySelector("input") as HTMLInputElement;
  const addChip = async (text: string) => {
    input.value = text;
    key(input, "Enter");
    await env.flush();
  };
  return { ...t, chipLabels, input, addChip };
}

test("a string identities value opens as one chip per person", async () => {
  const t = await openChips(`"@ana @ben"`);
  expect(t.chipLabels()).toEqual(["@ana", "@ben"]);
});

test("a string identities value stays a string when a chip is added", async () => {
  const t = await openChips(`"@ana @ben"`);
  await t.addChip("chen");
  expect(lastPatch()).toEqual({ assignee: "@ana @ben chen" });
});

test("a list identities value stays a list when a chip is added", async () => {
  const t = await openChips(`{ "@ana" }`);
  expect(t.chipLabels()).toEqual(["@ana"]);
  await t.addChip("ben");
  expect(lastPatch()).toEqual({ assignee: ["@ana", "ben"] });
});

test("Enter in an empty chips box commits nothing and keeps every chip", async () => {
  const t = await openChips(`"@chen"`);
  await new Promise((r) => setTimeout(r, 10));
  const before = env.updatesLog.length;
  key(document.activeElement as Element, "Enter");
  await env.flush();
  expect(env.updatesLog.length).toBe(before);
  expect(t.chipLabels()).toEqual(["@chen"]);
});

test("picking a completion appends it to a string value", async () => {
  const t = await openChips(`"@chen"`);
  t.input.value = "an";
  t.input.dispatchEvent(new window.Event("input", { bubbles: true }));
  await env.flush();
  (t.cell("assignee").querySelector(".sb-in-option") as HTMLElement).click();
  await env.flush();
  expect(lastPatch()).toEqual({ assignee: "@chen ana" });
});

test("an editable link cell has an edit button that opens the editor; the link still navigates", async () => {
  env.setSchema("issue", issueSchema);
  const t = await editTable(
    pageRow(`owner = "[[Other]]", note = "plain"`),
    `{ attribute = "owner", editable = true }, { attribute = "note", editable = true },
     { attribute = "owner", label = "Read", editable = false }`,
  );
  const owner = t.el.querySelectorAll(
    ".sb-data-cell[data-attribute=owner]",
  )[0] as HTMLElement;
  const readOnly = t.el.querySelectorAll(
    ".sb-data-cell[data-attribute=owner]",
  )[1] as HTMLElement;
  // Only editable cells showing a link get one
  expect(t.cell("note").querySelector(".sb-data-edit")).toBeNull();
  expect(readOnly.querySelector("a.wiki-link")).not.toBeNull();
  expect(readOnly.querySelector(".sb-data-edit")).toBeNull();

  const button = owner.querySelector(".sb-data-edit") as HTMLButtonElement;
  expect(button).not.toBeNull();
  expect(button.getAttribute("aria-label")).toBe("Edit owner");
  expect(button.getAttribute("type")).toBe("button");
  // the pencil icon, or ✎ where icons aren't available (as here)
  expect(button.childNodes.length).toBe(1);

  // A click on the link doesn't open the editor
  (owner.querySelector("a.wiki-link") as HTMLElement).click();
  await env.flush();
  expect(owner.querySelector(".sb-data-editor")).toBeNull();

  button.click();
  await env.flush();
  expect(owner.querySelector(".sb-data-editor")).not.toBeNull();
  expect(owner.querySelector(".sb-data-edit")).toBeNull();
  // Closing the editor brings the button back
  key(
    owner.querySelector(
      ".sb-data-editor input, .sb-data-editor textarea",
    ) as Element,
    "Escape",
  );
  await env.flush();
  expect(owner.querySelector(".sb-data-editor")).toBeNull();
  expect(owner.querySelector(".sb-data-edit")).not.toBeNull();
});

// Renaming pages from their name cell

const pageSchema = {
  type: "object",
  properties: { name: { type: "string" }, note: { type: "string" } },
};

async function nameTable(columns: string, extra = "") {
  env.setSchema("page", pageSchema);
  return editTable(
    `{ tag = "page", name = "a", ref = "a", note = "n" }`,
    columns,
    `, tag = "page"${extra}`,
  );
}

const editableName = `{ attribute = "name", editable = true }`;

// Opens the name cell's editor with its pencil, types `value` and presses Enter
async function rename(cell: HTMLElement, value: string) {
  const pencil = cell.querySelector(".sb-data-edit") as HTMLButtonElement;
  expect(pencil).not.toBeNull();
  pencil.click();
  await env.flush();
  const input = cell.querySelector(
    ".sb-data-editor input, .sb-data-editor textarea",
  ) as HTMLInputElement | HTMLTextAreaElement;
  expect(input.value).toBe("a");
  input.value = value;
  key(input, "Enter");
  await env.flush();
}

const renames = () =>
  env.invocations.filter((c) => c.name === "index.renamePageCommand");

test("an editable name column on page rows renames the page instead of writing name", async () => {
  const { cell } = await nameTable(editableName);
  const name = cell("name");
  expect(name.getAttribute("tabindex")).toBe("0");
  const pencil = name.querySelector(".sb-data-edit") as HTMLButtonElement;
  expect(pencil.getAttribute("aria-label")).toBe("Edit name");
  // A click on the link navigates; it doesn't open the editor
  (name.querySelector("a.wiki-link") as HTMLElement).click();
  await env.flush();
  expect(name.querySelector(".sb-data-editor")).toBeNull();
  // Enter on the focused cell opens it too
  key(name, "Enter");
  await env.flush();
  expect(name.querySelector(".sb-data-editor")).not.toBeNull();
  key(
    name.querySelector(".sb-data-editor input, .sb-data-editor textarea")!,
    "Escape",
  );
  await env.flush();

  await rename(name, "  New name ");
  expect(env.invocations).toEqual([
    {
      name: "index.renamePageCommand",
      args: [{ oldPage: "a", page: "New name" }],
    },
  ]);
  expect(env.updatesLog).toEqual([]);
  expect(env.flashes).toEqual([]);
  // Until the re-query, the cell shows the new name, linking to the new page
  const link = name.querySelector("a.wiki-link") as HTMLElement;
  expect(link.textContent).toBe("New name");
  expect(link.getAttribute("data-ref")).toBe("New name");
});

test("a second rename before the re-query starts from the name shown", async () => {
  const { cell } = await nameTable(editableName);
  await rename(cell("name"), "b");
  const pencil = cell("name").querySelector(".sb-data-edit") as HTMLElement;
  pencil.click();
  await env.flush();
  const input = cell("name").querySelector(
    ".sb-data-editor input, .sb-data-editor textarea",
  ) as HTMLTextAreaElement;
  expect(input.value).toBe("b");
  input.value = "c";
  key(input, "Enter");
  await env.flush();
  expect(renames().map((c) => c.args[0])).toEqual([
    { oldPage: "a", page: "b" },
    { oldPage: "b", page: "c" },
  ]);
});

test("an unchanged page name renames nothing", async () => {
  const { cell } = await nameTable(editableName);
  await rename(cell("name"), " a ");
  expect(env.invocations).toEqual([]);
  expect(env.flashes).toEqual([]);
  expect(env.updatesLog).toEqual([]);
  expect(cell("name").querySelector("a.wiki-link")?.textContent).toBe("a");
});

test("an empty page name is refused", async () => {
  const { cell } = await nameTable(editableName);
  await rename(cell("name"), "   ");
  expect(env.invocations).toEqual([]);
  expect(env.updatesLog).toEqual([]);
  expect(env.flashes).toEqual([{ msg: "A page needs a name", kind: "error" }]);
  expect(cell("name").querySelector("a.wiki-link")?.textContent).toBe("a");
});

test("renaming onto an existing page is refused", async () => {
  env.setPages(["Taken"]);
  const { cell } = await nameTable(editableName);
  await rename(cell("name"), "Taken");
  expect(env.invocations).toEqual([]);
  expect(env.updatesLog).toEqual([]);
  expect(env.flashes).toEqual([
    { msg: 'Page "Taken" already exists', kind: "error" },
  ]);
  expect(cell("name").querySelector("a.wiki-link")?.textContent).toBe("a");
});

test("a rename that throws puts the old name back and flashes", async () => {
  env.onInvoke(() => {
    throw new Error("disk gone");
  });
  const { cell } = await nameTable(editableName);
  await rename(cell("name"), "b");
  expect(renames().length).toBe(1);
  expect(env.updatesLog).toEqual([]);
  expect(env.flashes).toEqual([
    {
      msg: expect.stringMatching(/^Failed to save name: .*disk gone/),
      kind: "error",
    },
  ]);
  const link = cell("name").querySelector("a.wiki-link") as HTMLElement;
  expect(link.textContent).toBe("a");
  expect(link.getAttribute("data-ref")).toBe("a");
});

test("a rename the command refuses puts the old name back without a second flash", async () => {
  // renamePageCommand returns false after flashing why itself
  env.onInvoke(() => false);
  const { cell } = await nameTable(editableName);
  await rename(cell("name"), "b");
  expect(renames().length).toBe(1);
  expect(env.flashes).toEqual([]);
  const link = cell("name").querySelector("a.wiki-link") as HTMLElement;
  expect(link.textContent).toBe("a");
  expect(link.getAttribute("data-ref")).toBe("a");
  // The next edit still works
  await rename(cell("name"), "c");
  expect(renames().length).toBe(2);
});

test("a renamed row keeps its view state when the re-query arrives", async () => {
  env.setSchema("page", pageSchema);
  const pages = (...names: string[]) =>
    `{ ${names.map((n) => `{ tag = "page", name = "${n}", ref = "${n}" }`).join(", ")} }`;
  const columns = `{ { attribute = "name", editable = true, filter = true } }`;
  const table = (rows: string) =>
    render(`widgets.table(${rows}, { tag = "page", columns = ${columns} })`);
  const shownNames = (el: HTMLElement) =>
    bodyRows(el)
      .filter((r) => !r.hasAttribute("hidden"))
      .map((r) => r.querySelector("a.wiki-link")?.textContent);
  const nameCell = (el: HTMLElement, name: string) =>
    bodyRows(el)
      .find((r) => r.querySelector("a.wiki-link")?.textContent === name)!
      .querySelector("[data-attribute=name]") as HTMLElement;
  const el = await table(pages("apple", "berry"));
  document.body.appendChild(el);
  let next: HTMLElement | undefined;
  try {
    const popover = await openFilter(el, "name");
    const field = popover.querySelector("input[type=text]") as HTMLInputElement;
    field.value = "ap";
    await fire(field, "input");
    expect(shownNames(el)).toEqual(["apple"]);

    // Renamed out of the filter: it stays, dimmed
    const cell = nameCell(el, "apple");
    (cell.querySelector(".sb-data-edit") as HTMLElement).click();
    await env.flush();
    let input = cell.querySelector("textarea, input") as HTMLTextAreaElement;
    input.value = "kiwi";
    key(input, "Enter");
    await env.flush();
    expect(renames().map((c) => c.args[0])).toEqual([
      { oldPage: "apple", page: "kiwi" },
    ]);
    expect(shownNames(el)).toEqual(["kiwi"]);

    // A second rename is being typed when the re-query arrives
    (cell.querySelector(".sb-data-edit") as HTMLElement).click();
    await env.flush();
    input = cell.querySelector("textarea, input") as HTMLTextAreaElement;
    input.value = "kiwis";
    await fire(input, "input");

    next = await table(pages("kiwi", "berry"));
    el.replaceWith(next);
    await env.flush();
    expect(shownNames(next)).toEqual(["kiwi"]);
    const row = nameCell(next, "kiwi").closest(".sb-table-row")!;
    expect(row.classList.contains("sb-table-row-stale")).toBe(true);
    const reopened = nameCell(next, "kiwi").querySelector(
      ".sb-data-editor textarea, .sb-data-editor input",
    ) as HTMLTextAreaElement;
    expect(reopened).not.toBeNull();
    expect(reopened.value).toBe("kiwis");
  } finally {
    el.remove();
    next?.remove();
  }
});

test("page names aren't editable in read-only mode or with readOnly", async () => {
  env.setMode("ro");
  const ro = await nameTable(editableName);
  expect(ro.cell("name").getAttribute("tabindex")).toBeNull();
  expect(ro.cell("name").querySelector(".sb-data-edit")).toBeNull();
  env.setMode("rw");
  const opt = await nameTable(editableName, ", readOnly = true");
  expect(opt.cell("name").getAttribute("tabindex")).toBeNull();
  expect(opt.cell("name").querySelector(".sb-data-edit")).toBeNull();
});

test("no cell is editable in read-only mode", async () => {
  env.setSchema("issue", issueSchema);
  env.setMode("ro");
  const { cell } = await editTable(
    pageRow(`note = "x", status = "open", done = false, owner = "[[O]]"`),
    `{ attribute = "note", editable = true }, { attribute = "status", editable = true },
     { attribute = "done", editable = true }, { attribute = "owner", editable = true }`,
  );
  cell("note").click();
  key(cell("note"), "Enter");
  await env.flush();
  expect(cell("note").getAttribute("tabindex")).toBeNull();
  expect(cell("note").querySelector(".sb-data-editor")).toBeNull();
  expect(cell("status").querySelector("select")).toBeNull();
  expect(
    (cell("done").querySelector("input") as HTMLInputElement).disabled,
  ).toBe(true);
  expect(cell("owner").querySelector(".sb-data-edit")).toBeNull();
  expect(env.updatesLog).toEqual([]);
});

test("a rename that only changes case isn't refused by the page itself", async () => {
  // A case-insensitive space finds the page itself under its new spelling
  env.setPages(["A"]);
  const { cell } = await nameTable(editableName);
  await rename(cell("name"), "A");
  expect(env.flashes).toEqual([]);
  expect(renames().map((c) => c.args[0])).toEqual([
    { oldPage: "a", page: "A" },
  ]);
});

test("a name attribute on rows that aren't pages saves through object.update", async () => {
  env.setSchema("task", {
    type: "object",
    properties: { name: { type: "string" } },
  });
  const { cell } = await editTable(
    `{ tag = "task", name = "do it", ref = "p@1", page = "p" }`,
    editableName,
    `, tag = "task"`,
  );
  cell("name").click();
  await env.flush();
  const input = cell("name").querySelector(
    "input, textarea",
  ) as HTMLTextAreaElement;
  input.value = "done it";
  key(input, "Enter");
  await env.flush();
  expect(env.invocations).toEqual([]);
  expect(env.updatesLog.map((u) => u.patch)).toEqual([{ name: "done it" }]);
  expect(cell("name").textContent).toBe("done it");
});

// The table's own width against its scroll area's (`.content`) width
let fakeTableWidth = 0;
const realRect = window.HTMLElement.prototype.getBoundingClientRect;
afterEach(() => {
  fakeTableWidth = 0;
  window.HTMLElement.prototype.getBoundingClientRect = realRect;
});

function fakeWidths(
  area: HTMLElement,
  tableWidth: number,
  clientWidth: number,
) {
  fakeTableWidth = tableWidth;
  window.HTMLElement.prototype.getBoundingClientRect = function (
    this: HTMLElement,
  ) {
    if (fakeTableWidth > 0 && this.classList.contains("sb-table")) {
      return {
        left: 0,
        right: fakeTableWidth,
        width: fakeTableWidth,
        top: 0,
        bottom: 40,
        height: 40,
      } as DOMRect;
    }
    return realRect.call(this);
  };
  Object.defineProperty(area, "clientWidth", {
    configurable: true,
    get: () => clientWidth,
  });
}

const tableCode = `widgets.table({ ${pageRow(`note = "a"`)} }, { columns = { { attribute = "note", editable = true } } })`;

async function tableInArea(tableWidth: number, clientWidth: number) {
  env.setSchema("issue", issueSchema);
  const t = await editTable(
    pageRow(`note = "a"`),
    `{ attribute = "note", editable = true }`,
  );
  const area = document.createElement("div");
  area.className = "content";
  area.appendChild(t.el);
  document.body.appendChild(area);
  attached.push(area);
  fakeWidths(area, tableWidth, clientWidth);
  return { ...t, area };
}

// A plain scroll position for an element (happy-dom doesn't lay out, so it
// would clamp scrollLeft to 0)
function fakeScrollLeft(el: HTMLElement) {
  let value = 0;
  Object.defineProperty(el, "scrollLeft", {
    configurable: true,
    get: () => value,
    set: (v: number) => {
      value = v;
    },
  });
}

test("the sideways scroll position survives a live re-render that rebuilds the widget", async () => {
  const t = await tableInArea(1200, 700);
  fakeScrollLeft(t.area);
  await env.flush();
  await env.flush();
  t.area.scrollLeft = 300;
  t.area.dispatchEvent(new window.Event("scroll"));
  await env.flush();

  // The re-render builds a new table in a new widget (a new `.content`)
  const next = await render(tableCode);
  const area = document.createElement("div");
  area.className = "content";
  fakeScrollLeft(area);
  area.appendChild(next);
  t.area.replaceWith(area);
  attached.push(area);
  await env.flush();
  await env.flush();
  expect(area.scrollLeft).toBe(300);

  // Scrolling the new copy is recorded too
  area.scrollLeft = 120;
  area.dispatchEvent(new window.Event("scroll"));
  await env.flush();
  const third = await render(tableCode);
  const area3 = document.createElement("div");
  area3.className = "content";
  fakeScrollLeft(area3);
  area3.appendChild(third);
  area.replaceWith(area3);
  attached.push(area3);
  await env.flush();
  await env.flush();
  expect(area3.scrollLeft).toBe(120);
});

// The leading row control: menu and drag handle in one

const MOVES = ["Move up", "Move down", "Move to top", "Move to bottom"];
const ranked3 = () => rankedRows(["a", 1000], ["b", 2000], ["c", 3000]);

/** The row's move menu entries as `label: reason` ("" when enabled) */
async function moveStates(el: HTMLElement, name: string) {
  const items = await openRowMenu(rowNamed(el, name));
  const out = items.map(
    (i) =>
      `${i.querySelector(".sb-in-option-label")?.textContent}: ${i.getAttribute("aria-disabled") === "true" ? i.getAttribute("title") : ""}`,
  );
  // Close it again
  moreButton(rowNamed(el, name))!.click();
  await env.flush();
  return out;
}

async function pickMove(el: HTMLElement, name: string, label: string) {
  const items = await openRowMenu(rowNamed(el, name));
  items
    .find((i) => i.querySelector(".sb-in-option-label")?.textContent === label)!
    .click();
  await env.flush();
}

test("a reorderable table without actions leads each row with a draggable ⋯ of move items", async () => {
  const el = await reorderTable(ranked3());
  try {
    expect(el.getAttribute("style")).toMatch(/grid-template-columns: auto /);
    const head = el.querySelector(".sb-table-header")!.firstElementChild!;
    expect(head.getAttribute("role")).toBe("columnheader");
    expect(head.getAttribute("aria-label")).toBe("Row menu");
    expect(controls(el).length).toBe(3);
    for (const name of ["a", "b", "c"]) {
      const control = handleOf(el, name);
      expect(control.getAttribute("draggable")).toBe("true");
      expect(control.getAttribute("title")).toBe(
        "Drag to move, click for actions",
      );
      expect(control.closest(".sb-table-row")?.firstElementChild).toBe(
        control.closest(".sb-table-menu-cell"),
      );
    }
    expect(
      el.querySelector(".sb-table-actions-cell, .sb-table-handle"),
    ).toBeNull();
    expect(await moveStates(el, "a")).toEqual([
      "Move up: Already at the top",
      "Move down: ",
      "Move to top: Already at the top",
      "Move to bottom: ",
    ]);
    expect(await moveStates(el, "b")).toEqual(MOVES.map((m) => `${m}: `));
    expect(await moveStates(el, "c")).toEqual([
      "Move up: ",
      "Move down: Already at the bottom",
      "Move to top: ",
      "Move to bottom: Already at the bottom",
    ]);
  } finally {
    el.remove();
  }
});

test("a move picked from the menu writes the ranks of the equivalent drop and refocuses the control", async () => {
  const down = await dragMove(ranked3(), 1, 2);
  const top = await dragMove(ranked3(), 3, 1);
  const up = await dragMove(ranked3(), 3, 2);
  const bottom = await dragMove(ranked3(), 1, 3);
  const viaMenu = async (name: string, label: string) => {
    env.reset();
    const el = await reorderTable(ranked3());
    try {
      await pickMove(el, name, label);
      expect(document.activeElement).toBe(handleOf(el, name));
      return {
        next: bodyOrder(el),
        updates: env.updatesLog.map((u) => ({
          name: u.target.name,
          rank: u.patch.rank,
        })),
      };
    } finally {
      el.remove();
    }
  };
  expect(await viaMenu("a", "Move down")).toEqual(down);
  expect(await viaMenu("c", "Move to top")).toEqual(top);
  expect(await viaMenu("c", "Move up")).toEqual(up);
  expect(await viaMenu("a", "Move to bottom")).toEqual(bottom);
  expect(top.next).toEqual(["c", "a", "b"]);
});

test("while sorted every move is disabled with a reason and writes nothing", async () => {
  const el = await reorderTable(ranked3());
  try {
    await clickSort(el, "note");
    expect(await moveStates(el, "b")).toEqual(
      MOVES.map((m) => `${m}: Turn off sorting to reorder`),
    );
    await pickMove(el, "b", "Move to top");
    expect(env.updatesLog).toEqual([]);
    expect(env.flashes.map((f) => f.msg)).toEqual([
      "Turn off sorting to reorder",
    ]);
  } finally {
    el.remove();
  }
});

test("with a filter active, moves go by the visible rows", async () => {
  env.setSchema("issue", issueSchema);
  const rows = `{ ${[
    issueRow("a", `rank = 1000, note = "x"`),
    issueRow("b", `rank = 2000, note = "y"`),
    issueRow("c", `rank = 3000, note = "x"`),
  ].join(", ")} }`;
  const el = await render(
    `widgets.table(${rows}, { reorder = true, columns = { { attribute = "name" }, { attribute = "note", filter = true } } })`,
  );
  document.body.appendChild(el);
  try {
    const popover = await openFilter(el, "note");
    const input = popover.querySelector("input[type=text]") as HTMLInputElement;
    input.value = "x";
    await fire(input, "input");
    // b, hidden by the filter, isn't in the DOM
    expect(rowNamed(el, "b")).toBeUndefined();
    // c is the last visible row; a the first
    expect(await moveStates(el, "c")).toEqual([
      "Move up: ",
      "Move down: Already at the bottom",
      "Move to top: ",
      "Move to bottom: Already at the bottom",
    ]);
    await pickMove(el, "c", "Move up");
    expect(env.updatesLog.map((u) => u.target.name)).toEqual(["c"]);
    expect(env.updatesLog[0].patch.rank).toBeLessThan(1000);
    expect(bodyOrder(el)).toEqual(["c", "a"]);
  } finally {
    el.remove();
  }
});

test("reorder with actions: the ⋯ drags and lists only the actions; a row with none says so", async () => {
  await env.lua("calls = {} out = 1");
  const el = await reorderTable(
    ranked3(),
    `reorder = true, actions = {
      { label = "Only b", when = function(o) return o.name == "b" end, run = function() end },
    }`,
  );
  try {
    expect(handleOf(el, "a").getAttribute("draggable")).toBe("true");
    expect(labels(await openRowMenu(rowNamed(el, "b")))).toEqual(["Only b"]);
    const [none] = await openRowMenu(rowNamed(el, "a"));
    expect(labels([none])).toEqual(["No actions for this row"]);
    expect(none.getAttribute("aria-disabled")).toBe("true");
  } finally {
    el.remove();
  }
});

test("read-only: a reorderable table's ⋯ lists only its actions, never move items", async () => {
  env.setMode("ro");
  const el = await reorderTable(
    ranked3(),
    `reorder = true, actions = { { label = "Open", run = function() end } }`,
  );
  try {
    expect(el.querySelector("[draggable]")).toBeNull();
    expect(handleOf(el, "a").getAttribute("title")).toBe("Click for actions");
    expect(labels(await openRowMenu(rowNamed(el, "a")))).toEqual(["Open"]);
  } finally {
    el.remove();
  }
});

test('widgets.menu with trigger = "span" renders a span button that click, Enter and Space open', async () => {
  const root = (await env.luaRaw(
    `out = widgets.menu { trigger = "span", title = "Things", items = { { label = "One", onSelect = function() end }, { label = "Two", onSelect = function() end } } }`,
  )) as HTMLElement;
  document.body.appendChild(root);
  try {
    const trigger = root.querySelector(".sb-in-more") as HTMLElement;
    expect(trigger.tagName).toBe("SPAN");
    expect(trigger.getAttribute("role")).toBe("button");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-label")).toBe("Things");
    expect(trigger.hasAttribute("tabindex")).toBe(true);
    trigger.click();
    await env.flush();
    expect(root.querySelector(".sb-in-menu")).not.toBeNull();
    trigger.click();
    await env.flush();
    expect(root.querySelector(".sb-in-menu")).toBeNull();
    for (const k of ["Enter", " "]) {
      trigger.focus();
      const e = new window.KeyboardEvent("keydown", {
        key: k,
        bubbles: true,
        cancelable: true,
      });
      trigger.dispatchEvent(e);
      await env.flush();
      expect(e.defaultPrevented).toBe(true);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      // Opened as from the keyboard: focus on the first item
      expect(document.activeElement?.textContent).toBe("One");
      document.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      await env.flush();
      expect(root.querySelector(".sb-in-menu")).toBeNull();
    }
  } finally {
    root.remove();
  }
});

test("widgets.menu takes an icon for its trigger, falling back to ⋯", async () => {
  await env.lua(
    `realIcon = widget.icon widget.icon = function(name) if name == "known" then return dom.span { class = "icon-known" } end end`,
  );
  try {
    const known = (await env.luaRaw(
      `out = widgets.menu { icon = "known", items = {} }`,
    )) as HTMLElement;
    expect(known.querySelector(".sb-in-more .icon-known")).not.toBeNull();
    const unknown = (await env.luaRaw(
      `out = widgets.menu { icon = "nope", items = {} }`,
    )) as HTMLElement;
    expect(unknown.querySelector(".sb-in-more")?.textContent).toBe("⋯");
  } finally {
    await env.lua(`widget.icon = realIcon`);
  }
});

const moreRow = (el: HTMLElement) =>
  el.querySelector(".sb-table-more") as HTMLElement | null;
const moreButtons = (el: HTMLElement) =>
  Array.from(
    el.querySelectorAll(".sb-table-more-button:not([hidden])"),
  ) as HTMLElement[];
const fiveRanked = () =>
  rankedRows(["a", 1000], ["b", 2000], ["c", 3000], ["d", 4000], ["e", 5000]);

test("past its limit a table builds no more rows and offers to show more", async () => {
  const el = await reorderTable(fiveRanked(), "reorder = true, limit = 2");
  try {
    expect(bodyRows(el).length).toBe(2);
    expect(bodyOrder(el)).toEqual(["a", "b"]);
    expect(moreRow(el)?.textContent).toContain("Showing 2 of 5");
    expect(moreButtons(el).map((b) => b.textContent)).toEqual([
      "Show 2 more",
      "Show all",
    ]);

    moreButtons(el)[0].click();
    await env.flush();
    expect(bodyOrder(el)).toEqual(["a", "b", "c", "d"]);
    expect(moreButtons(el).map((b) => b.textContent)).toEqual(["Show 1 more"]);

    moreButtons(el)[0].click();
    await env.flush();
    expect(bodyOrder(el)).toEqual(["a", "b", "c", "d", "e"]);
    expect(moreRow(el)).toBeNull();
  } finally {
    el.remove();
  }
});

test("a row moved past the limit stays shown, and limit is checked", async () => {
  const el = await reorderTable(fiveRanked(), "reorder = true, limit = 2");
  try {
    await pickMove(el, "a", "Move to bottom");
    expect(env.updatesLog.map((u) => u.target.name)).toEqual(["a"]);
    expect(bodyOrder(el)).toEqual(["b", "c", "a"]);
    expect(moreRow(el)?.textContent).toContain("Showing 3 of 5");
  } finally {
    el.remove();
  }
  const bad = await reorderTable(fiveRanked(), "limit = 0");
  expect(bad.textContent).toBe(
    "widgets.table: limit takes a positive whole number or false",
  );
});

test("a row with an open editor stays shown when a re-render sorts it past the limit", async () => {
  const el = await reorderTable(fiveRanked(), "reorder = true, limit = 2");
  let next: HTMLElement | undefined;
  try {
    const cell = rowNamed(el, "b").querySelector(
      "[data-attribute=note]",
    ) as HTMLElement;
    cell.click();
    await env.flush();
    const editor = cell.querySelector("textarea") as HTMLTextAreaElement;
    editor.value = "draft";
    await fire(editor, "input");

    // Someone else ranks b last
    next = await reorderTable(
      rankedRows(
        ["a", 1000],
        ["b", 9000],
        ["c", 3000],
        ["d", 4000],
        ["e", 5000],
      ),
      "reorder = true, limit = 2",
    );
    el.replaceWith(next);
    await env.flush();
    expect(bodyOrder(next)).toEqual(["a", "c", "b"]);
    const reopened = rowNamed(next, "b").querySelector(
      "[data-attribute=note] textarea",
    ) as HTMLTextAreaElement;
    expect(reopened.value).toBe("draft");
  } finally {
    el.remove();
    next?.remove();
  }
});

test("onAdd adds a row: the new row opens its first text editor once it shows up, past the limit too", async () => {
  env.setSchema("issue", issueSchema);
  await env.lua(`addCalls = 0 out = 1`);
  const table = (rows: string) =>
    reorderTable(
      rows,
      `reorder = true, limit = 2, onAdd = function() addCalls = addCalls + 1 return "n" end`,
    );
  const el = await table(fiveRanked());
  let next: HTMLElement | undefined;
  try {
    const add = el.querySelector(".sb-table-add-button") as HTMLElement;
    expect(add.getAttribute("aria-label")).toBe("Add a row");
    add.click();
    await env.flush();
    expect(await env.lua(`out = addCalls`)).toBe(1);

    // The re-query has the new row, ranked last: shown anyway, its editor open
    next = await table(
      rankedRows(
        ["a", 1000],
        ["b", 2000],
        ["c", 3000],
        ["d", 4000],
        ["e", 5000],
        ["n", 9000],
      ),
    );
    el.replaceWith(next);
    await env.flush();
    expect(bodyOrder(next)).toEqual(["a", "b", "n"]);
    const editing = rowNamed(next, "n").querySelector(".sb-data-cell-editing");
    expect(editing?.getAttribute("data-attribute")).toBe("note");
  } finally {
    el.remove();
    next?.remove();
  }
});

test("with onAdd an empty table shows its header and Add row; read-only shows neither", async () => {
  env.setSchema("issue", issueSchema);
  const empty = await render(
    `widgets.table({}, { tag = "issue", columns = { { attribute = "note", editable = true } }, empty = "None", onAdd = function() end })`,
  );
  expect(headerLabels(empty).length).toBeGreaterThan(0);
  expect(empty.querySelector(".sb-table-add-button")).not.toBeNull();
  const readOnly = await render(
    `widgets.table({}, { tag = "issue", columns = { { attribute = "note", editable = true } }, empty = "None", readOnly = true, onAdd = function() end })`,
  );
  expect(readOnly.textContent).toBe("None");
  const bad = await reorderTable(fiveRanked(), `onAdd = "no"`);
  expect(bad.textContent).toBe("widgets.table: onAdd must be a function");
});

const eventSchema = {
  type: "object",
  properties: {
    starts: { type: "string", format: "date-time" },
    when: {
      anyOf: [
        { type: "string", format: "date" },
        { type: "string", format: "date-time" },
      ],
    },
  },
};

function formatLocalJs(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

test("datetime cells, with or without allowDate, display local time with raw string in title", async () => {
  env.setSchema("event", eventSchema);
  const ts = "2026-12-02T14:30:00+01:00";
  const el = await render(`widgets.table({
    { tag = "page", tags = { "event" }, name = "a", ref = "a", starts = "${ts}", when = "2026-12-02" },
    { tag = "page", tags = { "event" }, name = "b", ref = "b", starts = "${ts}", when = "${ts}" },
  }, { columns = { { attribute = "name" }, { attribute = "starts" }, { attribute = "when" } } })`);
  const rows = Array.from(
    el.querySelectorAll(".sb-table-row:not(.sb-table-header)"),
  );
  const startsA = rows[0].querySelector(
    ".sb-data-cell[data-attribute=starts]",
  ) as HTMLElement;
  expect(startsA.textContent).toBe(formatLocalJs(ts));
  expect(startsA.querySelector("[title]")?.getAttribute("title")).toBe(ts);

  const whenA = rows[0].querySelector(
    ".sb-data-cell[data-attribute=when]",
  ) as HTMLElement;
  expect(whenA.textContent).toBe("2026-12-02");
  expect(whenA.querySelector("[title]")?.getAttribute("title")).toBe(
    "2026-12-02",
  );

  const whenB = rows[1].querySelector(
    ".sb-data-cell[data-attribute=when]",
  ) as HTMLElement;
  expect(whenB.textContent).toBe(formatLocalJs(ts));
  expect(whenB.querySelector("[title]")?.getAttribute("title")).toBe(ts);

  expect(el.style.getPropertyValue("grid-template-columns")).toBe(
    "minmax(8rem, 1fr) minmax(10rem, auto) minmax(10rem, auto)",
  );
});

test("inline editing a datetime cell opens dateTimeInput and saves RFC 3339", async () => {
  env.setSchema("event", eventSchema);
  const el = await render(`widgets.table({
    { tag = "page", tags = { "event" }, name = "a", ref = "a",
      starts = date.fromParts { year = 2026, month = 12, day = 2, hour = 14, min = 30, sec = 0 },
      when = "2026-12-02" } },
    { columns = {
      { attribute = "starts", editable = true },
      { attribute = "when", editable = true },
    } })`);
  document.body.appendChild(el);
  try {
    const startsCell = el.querySelector(
      ".sb-data-cell[data-attribute=starts]",
    ) as HTMLElement;
    startsCell.click();
    await env.flush();
    const dtField = startsCell.querySelector(
      ".sb-in-datetime-field",
    ) as HTMLElement | null;
    expect(dtField).not.toBeNull();
    const dateInput = dtField!.querySelector(
      "input.sb-in-date",
    ) as HTMLInputElement;
    const timeInput = dtField!.querySelector(
      "input.sb-in-time",
    ) as HTMLInputElement;
    expect(dateInput.value).toBe("2026-12-02");
    expect(timeInput.value).toBe("14:30");

    timeInput.value = "16:45";
    await fire(timeInput, "change");
    expect(env.updatesLog.length).toBe(1);
    expect(env.updatesLog[0].patch.starts).toMatch(
      /^2026-12-02T16:45:00[+-]\d{2}:\d{2}$/,
    );
    expect(startsCell.textContent).toBe("2026-12-02 16:45");

    // allowDate = true carries through so date-only edits work
    const whenCell = el.querySelector(
      ".sb-data-cell[data-attribute=when]",
    ) as HTMLElement;
    whenCell.click();
    await env.flush();
    const whenDate = whenCell.querySelector(
      ".sb-in-datetime-field input.sb-in-date",
    ) as HTMLInputElement;
    expect(whenDate).not.toBeNull();
    whenDate.value = "2026-12-05";
    await fire(whenDate, "change");
    expect(env.updatesLog.length).toBe(2);
    expect(env.updatesLog[1].patch).toEqual({ when: "2026-12-05" });
  } finally {
    el.remove();
  }
});
