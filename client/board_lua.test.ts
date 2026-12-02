// @vitest-environment happy-dom
import { beforeAll, beforeEach, expect, test } from "vitest";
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
  required: ["status"],
  properties: {
    status: {
      type: "string",
      enum: ["open", "in-progress", "done"],
      title: "Status",
      values: {
        open: { icon: "circle-dot", color: "#64748b" },
        "in-progress": { icon: "clock", color: "#3b82f6" },
        done: { icon: "check-circle", color: "#16a34a" },
      },
    },
    priority: {
      type: "string",
      enum: ["low", "medium", "high"],
      title: "Priority",
    },
    due: { type: "string", format: "date", title: "Due" },
    note: { type: "string", title: "Note" },
    done: { type: "boolean", title: "Done" },
    locked: { type: "string", readOnly: true, title: "Locked" },
    rank: { type: "number", title: "Rank" },
  },
};

const optionalPrioritySchema = {
  type: "object",
  properties: {
    priority: {
      type: "string",
      enum: ["low", "high"],
      title: "Priority",
    },
    note: { type: "string", title: "Note" },
  },
};

async function mountCard(luaBody: string): Promise<{
  cardEl: HTMLElement;
  handle: HTMLElement | null;
  cleanup: () => void;
}> {
  const board = document.createElement("div");
  board.className = "sb-board";
  document.body.appendChild(board);
  const res = await env.luaRaw(`
    ${luaBody}
    out = cardHandle
  `);
  const cardEl = res.rawGet("el") as HTMLElement;
  const handle = (res.rawGet("handle") as HTMLElement | null) ?? null;
  board.appendChild(cardEl);
  return {
    cardEl,
    handle,
    cleanup: () => board.remove(),
  };
}

test("resolveTitle, resolveSubtitle, and resolveFields handle defaults, specs, and validation", async () => {
  env.setSchema("issue", issueSchema);
  const res = await env.lua(`
    local pageItems = {
      { tag = "page", tags = { "issue" }, name = "Issues/One", ref = "Issues/One", displayName = "First Issue", status = "open", priority = "high", rank = 1000 },
      { tag = "page", tags = { "issue" }, name = "Issues/Two", ref = "Issues/Two", status = "done" },
    }
    local tDefault = boardKit.cards.resolveTitle("issue", pageItems, nil)
    local t1 = dataKit.fields.display(tDefault, pageItems[1])
    local t2 = dataKit.fields.display(tDefault, pageItems[2])

    local nonPageItems = {
      { title = "Task Title", ref = "Page@10" },
      { ref = "Page@20" },
      { note = "plain" },
    }
    local npDefault = boardKit.cards.resolveTitle(nil, nonPageItems, nil)
    local np1 = dataKit.fields.display(npDefault, nonPageItems[1])
    local np2 = dataKit.fields.display(npDefault, nonPageItems[2])
    local np3 = dataKit.fields.display(npDefault, nonPageItems[3])

    local _, badTitle = boardKit.cards.resolveTitle("issue", pageItems, 42)
    local _, badSortTitle = boardKit.cards.resolveTitle("issue", pageItems, { attribute = "note", sortable = true })
    local subNil = boardKit.cards.resolveSubtitle("issue", pageItems, nil)
    local subFalse = boardKit.cards.resolveSubtitle("issue", pageItems, false)
    local _, badSub = boardKit.cards.resolveSubtitle("issue", pageItems, 123)

    local fields = boardKit.cards.resolveFields("issue", pageItems, {}, "status", "rank")
    local fieldAttrs = {}
    for i, f in ipairs(fields) do fieldAttrs[i] = f.attribute end

    local explicitFields = boardKit.cards.resolveFields("issue", pageItems, {
      fields = { { attribute = "status", editable = true }, { attribute = "priority" } },
    }, "status", "rank")
    local explicitAttrs = {}
    for i, f in ipairs(explicitFields) do explicitAttrs[i] = f.attribute end

    out = {
      t1Text = t1.textContent,
      t1Ref = t1.querySelector("a") and t1.querySelector("a").getAttribute("data-ref"),
      t2Text = t2.textContent,
      t2Ref = t2.querySelector("a") and t2.querySelector("a").getAttribute("data-ref"),
      np1Text = np1.textContent,
      np1Ref = np1.querySelector("a") and np1.querySelector("a").getAttribute("data-ref"),
      np2Text = np2.textContent,
      np2Ref = np2.querySelector("a") and np2.querySelector("a").getAttribute("data-ref"),
      np3Text = np3.textContent,
      np3Link = np3.querySelector("a") ~= nil,
      badTitle = badTitle,
      badSortTitle = badSortTitle,
      subNilIsNil = subNil == nil,
      subFalseIsNil = subFalse == nil,
      badSub = badSub,
      fieldAttrs = fieldAttrs,
      explicitAttrs = explicitAttrs,
    }
  `);

  expect(res.t1Text).toBe("First Issue");
  expect(res.t1Ref).toBe("Issues/One");
  expect(res.t2Text).toBe("Issues/Two");
  expect(res.t2Ref).toBe("Issues/Two");
  expect(res.np1Text).toBe("Task Title");
  expect(res.np1Ref).toBe("Page@10");
  expect(res.np2Text).toBe("Page@20");
  expect(res.np2Ref).toBe("Page@20");
  expect(res.np3Text).toBe("");
  expect(res.np3Link).toBe(false);
  expect(res.badTitle).toBe(
    "widgets.board: title must be an attribute name, field spec, or function",
  );
  expect(res.badSortTitle).toBe("widgets.board: sortable is not supported");
  expect(res.subNilIsNil).toBe(true);
  expect(res.subFalseIsNil).toBe(true);
  expect(res.badSub).toBe(
    "widgets.board: subtitle must be an attribute name, field spec, or function",
  );
  expect(res.fieldAttrs).toEqual(["priority"]);
  expect(res.explicitAttrs).toEqual(["status", "priority"]);
});

test("default card renders clickable wiki-link title and 2-column kv grid excluding groupBy, name, displayName, and rank", async () => {
  env.setSchema("issue", issueSchema);
  const { cardEl, cleanup } = await mountCard(`
    local item1 = {
      tag = "page",
      tags = { "issue" },
      name = "Issues/Auth",
      ref = "Issues/Auth",
      displayName = "Fix login redirect",
      status = "open",
      priority = "high",
      due = "2026-05-01",
      rank = 1000,
    }
    local item2 = {
      tag = "page",
      tags = { "issue" },
      name = "Issues/Fallback",
      ref = "Issues/Fallback",
      status = "open",
      priority = "low",
      due = "2026-06-01",
      rank = 2000,
    }
    local items = { item1, item2 }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local lanes = boardKit.lanes.model({ groupSpec = groupSpec, columns = cols, items = items, ranked = true })
    local titleSpec = boardKit.cards.resolveTitle("issue", items, nil)
    local fields = boardKit.cards.resolveFields("issue", items, {}, "status", "rank")
    local state = { overlay = lanes.overlay, view = {}, editors = 0, editing = false }
    cardHandle = boardKit.cards.card({
      state = state,
      opts = {},
      titleSpec = titleSpec,
      subtitleSpec = nil,
      fields = fields,
      actions = {},
      lanes = lanes,
      ranked = false,
      dragging = function() return false end,
    }, item1)
  `);
  try {
    expect(cardEl.classList.contains("sb-board-card")).toBe(true);
    expect(cardEl.classList.contains("sb-in-menu-owner")).toBe(true);
    expect(cardEl.getAttribute("data-ref")).toBe("Issues/Auth");
    const link = cardEl.querySelector(
      ".sb-board-card-title a.wiki-link",
    ) as HTMLElement;
    expect(link).not.toBeNull();
    expect(link.getAttribute("data-ref")).toBe("Issues/Auth");
    expect(link.textContent).toBe("Fix login redirect");

    const labels = Array.from(
      cardEl.querySelectorAll(".sb-board-kv > .sb-board-kv-label"),
    ).map((el) => el.textContent);
    const values = Array.from(
      cardEl.querySelectorAll(".sb-board-kv > .sb-board-kv-value"),
    ).map((el) => el.textContent);
    expect(labels).not.toContain("Status");
    expect(labels).not.toContain("name");
    expect(labels).not.toContain("displayName");
    expect(labels).not.toContain("Rank");
    expect(labels).toEqual(expect.arrayContaining(["Priority", "Due"]));
    expect(values).toEqual(expect.arrayContaining(["high", "2026-05-01"]));
  } finally {
    cleanup();
  }

  // Verify fallback to item.name when displayName is missing/empty
  const fallback = await mountCard(`
    local item = {
      tag = "page",
      tags = { "issue" },
      name = "Issues/Fallback",
      ref = "Issues/Fallback",
      displayName = "",
      status = "open",
    }
    local items = { item }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local lanes = boardKit.lanes.model({ groupSpec = groupSpec, columns = cols, items = items })
    local titleSpec = boardKit.cards.resolveTitle("issue", items, nil)
    local state = { overlay = lanes.overlay, view = {}, editors = 0, editing = false }
    cardHandle = boardKit.cards.card({
      state = state,
      opts = {},
      titleSpec = titleSpec,
      subtitleSpec = nil,
      fields = {},
      actions = {},
      lanes = lanes,
      ranked = false,
      dragging = function() return false end,
    }, item)
  `);
  try {
    const link = fallback.cardEl.querySelector(
      ".sb-board-card-title a.wiki-link",
    ) as HTMLElement;
    expect(link.textContent).toBe("Issues/Fallback");
    expect(link.getAttribute("data-ref")).toBe("Issues/Fallback");
  } finally {
    fallback.cleanup();
  }
});

test("subtitle renders in .sb-board-card-subtitle for string attribute, function, and field spec", async () => {
  env.setSchema("issue", issueSchema);
  for (const [label, subExpr] of [
    ["string attribute", `"code"`],
    [
      "function",
      `function(o) return dom.a { class = "wiki-link", ["data-ref"] = o.name, dom.text("ISS-42") } end`,
    ],
    ["field spec", `{ attribute = "note", editable = true }`],
  ] as const) {
    const { cardEl, cleanup } = await mountCard(`
      local item = { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open", code = "ISS-42", note = "Sub" }
      local items = { item }
      local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
      local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
      local lanes = boardKit.lanes.model({ groupSpec = groupSpec, columns = cols, items = items })
      local titleSpec = boardKit.cards.resolveTitle("issue", items, nil)
      local subtitleSpec = boardKit.cards.resolveSubtitle("issue", items, ${subExpr})
      local state = { overlay = lanes.overlay, view = {}, editors = 0, editing = false }
      cardHandle = boardKit.cards.card({
        state = state,
        opts = {},
        titleSpec = titleSpec,
        subtitleSpec = subtitleSpec,
        fields = {},
        actions = {},
        lanes = lanes,
        ranked = false,
        dragging = function() return false end,
      }, item)
    `);
    try {
      const top = cardEl.querySelector(".sb-board-card-top");
      expect(top, label).not.toBeNull();
      const sub = top!.querySelector(".sb-board-card-subtitle") as HTMLElement;
      expect(sub, label).not.toBeNull();
      expect(sub.textContent, label).toMatch(/ISS-42|Sub/);
    } finally {
      cleanup();
    }
  }

  // Without subtitle and without menu/drag handle, .sb-board-card-top is omitted
  const noTop = await mountCard(`
    local item = { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open" }
    local items = { item }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local lanes = boardKit.lanes.model({ groupSpec = groupSpec, columns = cols, items = items })
    local titleSpec = boardKit.cards.resolveTitle("issue", items, nil)
    local state = { overlay = lanes.overlay, view = {}, editors = 0, editing = false }
    cardHandle = boardKit.cards.card({
      state = state,
      opts = { readOnly = true },
      titleSpec = titleSpec,
      subtitleSpec = nil,
      fields = {},
      actions = {},
      lanes = lanes,
      ranked = false,
      dragging = function() return false end,
    }, item)
  `);
  try {
    expect(noTop.cardEl.querySelector(".sb-board-card-top")).toBeNull();
    expect(noTop.handle).toBeNull();
  } finally {
    noTop.cleanup();
  }
});

test("empty read-only fields are omitted, empty editable fields show placeholder and open editor, and boolean false stays visible", async () => {
  env.setSchema("issue", issueSchema);
  const { cardEl, cleanup } = await mountCard(`
    local item = {
      tag = "page",
      tags = { "issue" },
      name = "a",
      ref = "a",
      status = "open",
      done = false,
    }
    local items = { item }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local lanes = boardKit.lanes.model({ groupSpec = groupSpec, columns = cols, items = items })
    local titleSpec = boardKit.cards.resolveTitle("issue", items, nil)
    local fields = boardKit.cards.resolveFields("issue", items, {
      fields = {
        { attribute = "locked" },
        { attribute = "note", editable = true },
        { attribute = "done" },
      },
    }, "status", "rank")
    local state = { overlay = lanes.overlay, view = {}, editors = 0, editing = false }
    cardHandle = boardKit.cards.card({
      state = state,
      opts = {},
      titleSpec = titleSpec,
      subtitleSpec = nil,
      fields = fields,
      actions = {},
      lanes = lanes,
      ranked = false,
      dragging = function() return false end,
    }, item)
  `);
  try {
    const labels = Array.from(
      cardEl.querySelectorAll(".sb-board-kv-label"),
    ).map((el) => el.textContent);
    expect(labels).toEqual(["Note", "Done"]);
    expect(labels).not.toContain("Locked");

    const noteCell = cardEl.querySelector(
      '.sb-board-kv-value [data-attribute="note"]',
    ) as HTMLElement;
    expect(noteCell).not.toBeNull();
    const placeholder = noteCell.querySelector(".sb-data-placeholder");
    expect(placeholder?.textContent).toBe("—");

    const doneCell = cardEl.querySelector(
      '.sb-board-kv-value [data-attribute="done"]',
    ) as HTMLElement;
    const checkbox = doneCell.querySelector(
      'input[type="checkbox"]',
    ) as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    expect(checkbox.checked).toBe(false);

    noteCell.click();
    await env.flush();
    expect(noteCell.querySelector(".sb-data-editor")).not.toBeNull();
  } finally {
    cleanup();
  }

  // When all fields are read-only and empty, .sb-board-kv is omitted
  const emptyKv = await mountCard(`
    local item = { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open" }
    local items = { item }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local lanes = boardKit.lanes.model({ groupSpec = groupSpec, columns = cols, items = items })
    local titleSpec = boardKit.cards.resolveTitle("issue", items, nil)
    local fields = boardKit.cards.resolveFields("issue", items, {
      fields = { { attribute = "locked" }, { attribute = "note" } },
    }, "status", "rank")
    local state = { overlay = lanes.overlay, view = {}, editors = 0, editing = false }
    cardHandle = boardKit.cards.card({
      state = state,
      opts = {},
      titleSpec = titleSpec,
      subtitleSpec = nil,
      fields = fields,
      actions = {},
      lanes = lanes,
      ranked = false,
      dragging = function() return false end,
    }, item)
  `);
  try {
    expect(emptyKv.cardEl.querySelector(".sb-board-kv")).toBeNull();
  } finally {
    emptyKv.cleanup();
  }
});

test("enum field renders as interactive widgets.selectInput and updates object.update on change", async () => {
  env.setSchema("issue", issueSchema);
  const { cardEl, cleanup } = await mountCard(`
    local item = {
      tag = "page",
      tags = { "issue" },
      name = "a",
      ref = "a",
      status = "open",
      priority = "low",
    }
    local items = { item }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local lanes = boardKit.lanes.model({ groupSpec = groupSpec, columns = cols, items = items })
    local titleSpec = boardKit.cards.resolveTitle("issue", items, nil)
    local fields = boardKit.cards.resolveFields("issue", items, {
      fields = { { attribute = "priority", editable = true } },
    }, "status", "rank")
    local state = { overlay = lanes.overlay, view = {}, editors = 0, editing = false }
    cardHandle = boardKit.cards.card({
      state = state,
      opts = {},
      titleSpec = titleSpec,
      subtitleSpec = nil,
      fields = fields,
      actions = {},
      lanes = lanes,
      ranked = false,
      dragging = function() return false end,
    }, item)
  `);
  try {
    const prioCell = cardEl.querySelector(
      '.sb-board-kv-value [data-attribute="priority"]',
    ) as HTMLElement;
    const select = prioCell.querySelector(
      "select.sb-in-select",
    ) as HTMLSelectElement;
    expect(select).not.toBeNull();
    expect(select.value).toBe("low");

    select.value = "high";
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
    await env.flush();

    expect(env.updatesLog).toEqual([
      {
        target: {
          tag: "page",
          tags: ["issue"],
          name: "a",
          ref: "a",
          status: "open",
          priority: "low",
        },
        patch: { priority: "high" },
      },
    ]);
    expect(prioCell.querySelector("option[selected]")?.textContent).toBe(
      "high",
    );
  } finally {
    cleanup();
  }
});

test("inline editing groupBy attribute updates overlay, fires state.onSaved, and moves lanes.laneOf", async () => {
  env.setSchema("issue", issueSchema);
  const { cardEl, cleanup } = await mountCard(`
    savedItems = {}
    local item = {
      tag = "page",
      tags = { "issue" },
      name = "a",
      ref = "a",
      status = "open",
    }
    local items = { item }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    lanesRef = boardKit.lanes.model({ groupSpec = groupSpec, columns = cols, items = items })
    itemRef = item
    local titleSpec = boardKit.cards.resolveTitle("issue", items, nil)
    local fields = boardKit.cards.resolveFields("issue", items, {
      fields = { { attribute = "status", editable = true } },
    }, "status", "rank")
    local state = {
      overlay = lanesRef.overlay,
      view = {},
      editors = 0,
      editing = false,
      onSaved = function(saved)
        table.insert(savedItems, saved)
        cardHandle.refresh()
      end,
    }
    cardHandle = boardKit.cards.card({
      state = state,
      opts = {},
      titleSpec = titleSpec,
      subtitleSpec = nil,
      fields = fields,
      actions = {},
      lanes = lanesRef,
      ranked = false,
      dragging = function() return false end,
    }, item)
  `);
  try {
    const beforeLane = await env.lua(`out = lanesRef.laneOf(itemRef)`);
    expect(beforeLane).toBe("string:open");

    const statusCell = cardEl.querySelector(
      '.sb-board-kv-value [data-attribute="status"]',
    ) as HTMLElement;
    const trigger = statusCell.querySelector(
      ".sb-in-select-trigger",
    ) as HTMLButtonElement;
    trigger.click();
    await env.flush();
    const inProgressOpt = Array.from(
      statusCell.querySelectorAll(".sb-in-option"),
    ).find((o) => o.textContent?.includes("in-progress")) as HTMLButtonElement;
    inProgressOpt.click();
    await env.flush();

    const afterState = await env.lua(`
      out = {
        lane = lanesRef.laneOf(itemRef),
        savedCount = #savedItems,
        savedRef = savedItems[1] and savedItems[1].ref,
      }
    `);
    expect(afterState).toEqual({
      lane: "string:in-progress",
      savedCount: 1,
      savedRef: "a",
    });
    expect(env.updatesLog[0].patch).toEqual({ status: "in-progress" });
  } finally {
    cleanup();
  }
});

test("card menu includes actions, Move to <label> (omitting No status when required), and rank moves", async () => {
  env.setSchema("issue", issueSchema);
  const { cardEl, handle, cleanup } = await mountCard(`
    moveCalls = {}
    actionCalls = {}
    local item1 = { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open", rank = 1000 }
    local item2 = { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "open", rank = 2000 }
    local item3 = { tag = "page", tags = { "issue" }, name = "c", ref = "c", status = "legacy" }
    local item4 = { tag = "page", tags = { "issue" }, name = "d", ref = "d" }
    local items = { item1, item2, item3, item4 }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local lanes = boardKit.lanes.model({ groupSpec = groupSpec, columns = cols, items = items, ranked = true })
    local titleSpec = boardKit.cards.resolveTitle("issue", items, nil)
    local actions = dataKit.actions.validate({
      { label = "Ping", icon = "bell", run = function(obj) table.insert(actionCalls, obj.ref) end },
      { label = "Hidden", when = function() return false end, run = function() end },
    }, "widgets.board")
    local state = { overlay = lanes.overlay, view = {}, editors = 0, editing = false }
    cardHandle = boardKit.cards.card({
      state = state,
      opts = {},
      titleSpec = titleSpec,
      subtitleSpec = nil,
      fields = {},
      actions = actions,
      lanes = lanes,
      ranked = true,
      onMove = function(item, col, position)
        table.insert(moveCalls, {
          ref = item.ref, colKey = col.key, mode = position.mode,
          target = position.targetItem and position.targetItem.ref,
        })
      end,
      dragging = function() return false end,
    }, item1)
  `);
  try {
    expect(handle).not.toBeNull();
    expect(handle!.getAttribute("aria-label")).toBe("Card actions");
    expect(handle!.getAttribute("title")).toBe("Click for actions");

    // Toggle draggable state
    await env.lua(`cardHandle.setDraggable(true)`);
    expect(handle!.getAttribute("title")).toBe(
      "Drag to move, click for actions",
    );
    await env.lua(`cardHandle.setDraggable(false)`);
    expect(handle!.getAttribute("title")).toBe("Click for actions");

    handle!.click();
    await env.flush();

    const menuItems = Array.from(
      cardEl.querySelectorAll('.sb-in-menu [role="menuitem"]'),
    ) as HTMLButtonElement[];
    const labels = menuItems.map((m) => m.textContent);
    expect(labels).toEqual([
      "Ping",
      "Move to in-progress",
      "Move to done",
      "Move up",
      "Move down",
      "Move to top",
      "Move to bottom",
    ]);
    // Required status omits "Move to No Status"; Other is always omitted
    expect(labels).not.toContain("Move to No Status");
    expect(labels).not.toContain("Move to Other");
    expect(labels).not.toContain("Hidden");

    const byLabel = (l: string) =>
      menuItems.find((m) => m.textContent === l) as HTMLButtonElement;

    // Boundary checks for top item
    expect(byLabel("Move up").getAttribute("aria-disabled")).toBe("true");
    expect(byLabel("Move up").getAttribute("title")).toBe("Already at the top");
    expect(byLabel("Move to top").getAttribute("aria-disabled")).toBe("true");
    expect(byLabel("Move down").getAttribute("aria-disabled")).toBeNull();
    expect(byLabel("Move to bottom").getAttribute("aria-disabled")).toBeNull();

    // Invoke Move down
    byLabel("Move down").click();
    await env.flush();
    expect(await env.lua("out = moveCalls")).toEqual([
      { ref: "a", colKey: "string:open", mode: "after", target: "b" },
    ]);

    // Re-open and invoke Move to in-progress
    handle!.click();
    await env.flush();
    const moveInProgress = Array.from(
      cardEl.querySelectorAll('.sb-in-menu [role="menuitem"]'),
    ).find((m) => m.textContent === "Move to in-progress") as HTMLButtonElement;
    moveInProgress.click();
    await env.flush();
    expect(await env.lua("out = moveCalls")).toEqual([
      { ref: "a", colKey: "string:open", mode: "after", target: "b" },
      { ref: "a", colKey: "string:in-progress", mode: "prepend" },
    ]);
  } finally {
    cleanup();
  }

  // When groupBy is optional (not required), "Move to No Priority" IS included
  env.setSchema("opt", optionalPrioritySchema);
  const optMenu = await mountCard(`
    local item1 = { tag = "page", tags = { "opt" }, name = "a", ref = "a", priority = "low" }
    local item2 = { tag = "page", tags = { "opt" }, name = "b", ref = "b" }
    local items = { item1, item2 }
    local groupSpec = boardKit.lanes.resolveGroupBy("opt", items, { groupBy = "priority" })
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local lanes = boardKit.lanes.model({ groupSpec = groupSpec, columns = cols, items = items })
    local titleSpec = boardKit.cards.resolveTitle("opt", items, nil)
    local state = { overlay = lanes.overlay, view = {}, editors = 0, editing = false }
    cardHandle = boardKit.cards.card({
      state = state,
      opts = {},
      titleSpec = titleSpec,
      subtitleSpec = nil,
      fields = {},
      actions = {},
      lanes = lanes,
      ranked = false,
      dragging = function() return false end,
    }, item1)
  `);
  try {
    optMenu.handle!.click();
    await env.flush();
    const labels = Array.from(
      optMenu.cardEl.querySelectorAll('.sb-in-menu [role="menuitem"]'),
    ).map((m) => m.textContent);
    expect(labels).toEqual(["Move to high", "Move to No Priority"]);
  } finally {
    optMenu.cleanup();
  }
});

test("Shift+F10 and ContextMenu open the card menu, and are ignored inside a[data-ref], a[href], .sb-data-editor, or while dragging", async () => {
  env.setSchema("issue", issueSchema);
  const { cardEl, cleanup } = await mountCard(`
    isDragging = false
    local item = { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open", note = "hello" }
    local items = { item }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local lanes = boardKit.lanes.model({ groupSpec = groupSpec, columns = cols, items = items })
    local titleSpec = boardKit.cards.resolveTitle("issue", items, nil)
    local fields = boardKit.cards.resolveFields("issue", items, {
      fields = { { attribute = "note", editable = true } },
    }, "status", "rank")
    local state = { overlay = lanes.overlay, view = {}, editors = 0, editing = false }
    cardHandle = boardKit.cards.card({
      state = state,
      opts = {},
      titleSpec = titleSpec,
      subtitleSpec = nil,
      fields = fields,
      actions = { { label = "Inspect", run = function() end } },
      lanes = lanes,
      ranked = false,
      dragging = function() return isDragging end,
    }, item)
  `);
  const press = (target: Element, init: KeyboardEventInit) => {
    const e = new window.KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    target.dispatchEvent(e);
    return e;
  };
  try {
    // Link with data-ref (without synthetic href) and link with href ignore Shift+F10
    const link = cardEl.querySelector(
      ".sb-board-card-title a.wiki-link",
    ) as HTMLAnchorElement;
    expect(link.getAttribute("data-ref")).toBe("a");
    expect(link.hasAttribute("href")).toBe(false);
    const dataRefEvent = press(link, { key: "F10", shiftKey: true });
    await env.flush();
    expect(dataRefEvent.defaultPrevented).toBe(false);
    expect(cardEl.querySelector(".sb-in-menu")).toBeNull();

    const hrefLink = document.createElement("a");
    hrefLink.setAttribute("href", "#a");
    cardEl.appendChild(hrefLink);
    const linkEvent = press(hrefLink, { key: "F10", shiftKey: true });
    await env.flush();
    expect(linkEvent.defaultPrevented).toBe(false);
    expect(cardEl.querySelector(".sb-in-menu")).toBeNull();
    hrefLink.remove();

    // Open inline editor ignores Shift+F10
    const noteCell = cardEl.querySelector(
      '[data-attribute="note"]',
    ) as HTMLElement;
    noteCell.click();
    await env.flush();
    const editorEl = noteCell.querySelector(".sb-data-editor") as HTMLElement;
    expect(editorEl).not.toBeNull();
    const editorEvent = press(editorEl, { key: "F10", shiftKey: true });
    await env.flush();
    expect(editorEvent.defaultPrevented).toBe(false);
    expect(cardEl.querySelector(".sb-in-menu")).toBeNull();

    // Close editor with Escape
    press(editorEl, { key: "Escape" });
    await env.flush();

    // Dragging ignores Shift+F10
    await env.lua(`isDragging = true`);
    const dragEvent = press(cardEl, { key: "F10", shiftKey: true });
    await env.flush();
    expect(dragEvent.defaultPrevented).toBe(false);
    expect(cardEl.querySelector(".sb-in-menu")).toBeNull();

    // Shift+F10 on card opens menu
    await env.lua(`isDragging = false`);
    const cardEvent = press(cardEl, { key: "F10", shiftKey: true });
    await env.flush();
    expect(cardEvent.defaultPrevented).toBe(true);
    expect(cardEl.querySelector(".sb-in-menu")).not.toBeNull();

    // Close menu with Escape, then open with ContextMenu
    press(cardEl, { key: "Escape" });
    await env.flush();
    expect(cardEl.querySelector(".sb-in-menu")).toBeNull();

    const ctxEvent = press(cardEl, { key: "ContextMenu" });
    await env.flush();
    expect(ctxEvent.defaultPrevented).toBe(true);
    expect(cardEl.querySelector(".sb-in-menu")).not.toBeNull();
  } finally {
    cleanup();
  }
});

test("refresh() updates empty-field visibility and menu availability while preserving an open inline editor", async () => {
  env.setSchema("issue", issueSchema);
  const { cardEl, cleanup } = await mountCard(`
    local item = {
      tag = "page",
      tags = { "issue" },
      name = "a",
      ref = "a",
      status = "open",
      note = "draft",
      done = false,
    }
    local items = { item }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, { "open" })
    lanesRef = boardKit.lanes.model({ groupSpec = groupSpec, columns = cols, items = items })
    itemRef = item
    local titleSpec = boardKit.cards.resolveTitle("issue", items, nil)
    local fields = boardKit.cards.resolveFields("issue", items, {
      fields = {
        { attribute = "note", editable = true },
        { attribute = "due", editable = function(o) return not o.done end },
        { attribute = "locked" },
      },
    }, "status", "rank")
    local actions = dataKit.actions.validate({
      { label = "Reopen", when = function(o) return o.done end, run = function() end },
    }, "widgets.board")
    local state = { overlay = lanesRef.overlay, view = {}, editors = 0, editing = false }
    cardHandle = boardKit.cards.card({
      state = state,
      opts = {},
      titleSpec = titleSpec,
      subtitleSpec = nil,
      fields = fields,
      actions = actions,
      lanes = lanesRef,
      ranked = false,
      dragging = function() return false end,
    }, item)
  `);
  try {
    // Initially: note (editable, non-empty) + due (editable, empty) shown; locked (read-only, empty) omitted; no menu (Reopen when=false, single column)
    expect(
      Array.from(cardEl.querySelectorAll(".sb-board-kv-label")).map(
        (e) => e.textContent,
      ),
    ).toEqual(["Note", "Due"]);
    expect(cardEl.querySelector(".sb-in-more")).toBeNull();

    // Open editor on note
    const noteCell = cardEl.querySelector(
      '[data-attribute="note"]',
    ) as HTMLElement;
    noteCell.click();
    await env.flush();
    const editorEl = noteCell.querySelector(".sb-data-editor") as HTMLElement;
    expect(editorEl).not.toBeNull();

    // Update overlay: done = true (hides due because editable(o) becomes false and due is empty, enables Reopen menu), locked = "RO" (now shown!)
    await env.lua(`
      lanesRef.overlay.set(itemRef, "done", true)
      lanesRef.overlay.set(itemRef, "locked", "RO")
      cardHandle.refresh()
    `);
    await env.flush();

    // Editor on note must still be the exact same open node!
    expect(noteCell.querySelector(".sb-data-editor")).toBe(editorEl);
    expect(
      Array.from(cardEl.querySelectorAll(".sb-board-kv-label")).map(
        (e) => e.textContent,
      ),
    ).toEqual(["Note", "Locked"]);
    expect(cardEl.querySelector(".sb-in-more")).not.toBeNull();
  } finally {
    cleanup();
  }
});

test("editable title/subtitle, editorReopened, focusWhenShown, readOnly filtering, and contenteditable ancestor work", async () => {
  env.setSchema("issue", issueSchema);
  const { cardEl, handle, cleanup } = await mountCard(`
    local item = {
      tag = "page",
      tags = { "issue" },
      name = "a",
      ref = "a",
      status = "open",
      note = "Edit me",
      priority = "low",
    }
    local items = { item }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local lanes = boardKit.lanes.model({ groupSpec = groupSpec, columns = cols, items = items })
    local titleSpec = boardKit.cards.resolveTitle("issue", items, { attribute = "note", editable = true })
    local subtitleSpec = boardKit.cards.resolveSubtitle("issue", items, { attribute = "priority", editable = true })
    local view = { editor = { key = "a", attribute = "note" } }
    local state = { overlay = lanes.overlay, view = view, editors = 0, editing = false }
    local actions = dataKit.actions.validate({
      { label = "ReadOnlyAction", run = function() end },
      { label = "WriteAction", requireMode = "rw", run = function() end },
    }, "widgets.board")
    cardHandle = boardKit.cards.card({
      state = state,
      opts = { readOnly = true },
      titleSpec = titleSpec,
      subtitleSpec = subtitleSpec,
      fields = {},
      actions = actions,
      lanes = lanes,
      ranked = true,
      dragging = function() return false end,
    }, item)
  `);
  const host = document.createElement("div");
  host.setAttribute("contenteditable", "true");
  cardEl.parentElement!.appendChild(host);
  host.appendChild(cardEl);
  try {
    // readOnly suppresses editorReopened and rw actions/moves
    const reopened = await env.lua(`out = cardHandle.editorReopened`);
    expect(reopened).toBe(false);
    expect(cardEl.querySelector(".sb-board-card-subtitle select")).toBeNull();

    handle!.click();
    await env.flush();
    const menuLabels = Array.from(
      cardEl.querySelectorAll('.sb-in-menu [role="menuitem"]'),
    ).map((m) => m.textContent);
    expect(menuLabels).toEqual(["ReadOnlyAction"]);

    // Close menu, test Shift+F10 inside contenteditable ancestor (like page editor)
    cardEl.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    await env.flush();
    const k = new window.KeyboardEvent("keydown", {
      key: "F10",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    cardEl.querySelector(".sb-board-card-title")!.dispatchEvent(k);
    await env.flush();
    expect(k.defaultPrevented).toBe(true);
    expect(cardEl.querySelector(".sb-in-menu")).not.toBeNull();

    // focusWhenShown focuses handle when body is activeElement
    (document.activeElement as HTMLElement | null)?.blur?.();
    await env.lua(`cardHandle.focusWhenShown()`);
    await env.flush();
    expect(document.activeElement).toBe(handle);
  } finally {
    cleanup();
  }

  // Writable editable title reopens editor when view.editor matches
  const reopenedCard = await mountCard(`
    local item = { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open", note = "Title" }
    local items = { item }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    local lanes = boardKit.lanes.model({ groupSpec = groupSpec, columns = cols, items = items })
    local titleSpec = boardKit.cards.resolveTitle("issue", items, { attribute = "note", editable = true })
    local state = { overlay = lanes.overlay, view = { editor = { key = "a", attribute = "note" } }, editors = 0, editing = false }
    cardHandle = boardKit.cards.card({
      state = state,
      opts = {},
      titleSpec = titleSpec,
      subtitleSpec = nil,
      fields = {},
      actions = {},
      lanes = lanes,
      ranked = false,
      dragging = function() return false end,
    }, item)
  `);
  try {
    expect(await env.lua(`out = cardHandle.editorReopened`)).toBe(true);
    expect(
      reopenedCard.cardEl.querySelector(".sb-board-card-title .sb-data-editor"),
    ).not.toBeNull();
  } finally {
    reopenedCard.cleanup();
  }
});

test("refresh() updates editable title and subtitle cells on overlay change while preserving an actively editing cell", async () => {
  env.setSchema("issue", issueSchema);
  const { cardEl, cleanup } = await mountCard(`
    local item = {
      tag = "page",
      tags = { "issue" },
      name = "a",
      ref = "a",
      status = "open",
      note = "Initial title",
    }
    local items = { item }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    lanesRef = boardKit.lanes.model({ groupSpec = groupSpec, columns = cols, items = items })
    itemRef = item
    local titleSpec = boardKit.cards.resolveTitle("issue", items, { attribute = "note", editable = true })
    local subtitleSpec = boardKit.cards.resolveSubtitle("issue", items, { attribute = "status", editable = true })
    local state = { overlay = lanesRef.overlay, view = {}, editors = 0, editing = false }
    cardHandle = boardKit.cards.card({
      state = state,
      opts = {},
      titleSpec = titleSpec,
      subtitleSpec = subtitleSpec,
      fields = {},
      actions = {},
      lanes = lanesRef,
      ranked = false,
      dragging = function() return false end,
    }, item)
  `);
  try {
    const titleCell = () =>
      cardEl.querySelector(
        '.sb-board-card-title [data-attribute="note"]',
      ) as HTMLElement;
    const subTrigger = () =>
      cardEl.querySelector(
        ".sb-board-card-subtitle .sb-in-select-trigger",
      ) as HTMLElement;

    expect(titleCell().textContent).toBe("Initial title");
    expect(subTrigger().textContent).toContain("open");

    // Overlay updates both editable title and editable subtitle; refresh() updates both
    await env.lua(`
      lanesRef.overlay.set(itemRef, "note", "Updated title")
      lanesRef.overlay.set(itemRef, "status", "done")
      cardHandle.refresh()
    `);
    await env.flush();

    expect(titleCell().textContent).toBe("Updated title");
    expect(subTrigger().textContent).toContain("done");

    // Open inline editor on title, then update overlay + refresh(): editor stays intact while subtitle updates
    titleCell().click();
    await env.flush();
    const editorEl = titleCell().querySelector(
      ".sb-data-editor",
    ) as HTMLElement;
    expect(editorEl).not.toBeNull();

    await env.lua(`
      lanesRef.overlay.set(itemRef, "note", "External overwrite")
      lanesRef.overlay.set(itemRef, "status", "in-progress")
      cardHandle.refresh()
    `);
    await env.flush();

    expect(titleCell().querySelector(".sb-data-editor")).toBe(editorEl);
    expect(subTrigger().textContent).toContain("in-progress");
  } finally {
    cleanup();
  }
});

// Full widgets.board integration tests

const fiveStatusSchema = {
  type: "object",
  required: ["status"],
  properties: {
    status: {
      type: "string",
      title: "Status",
      enum: ["open", "in-progress", "blocked", "done", "canceled"],
      values: {
        open: { icon: "circle-dot", color: "#64748b", tone: "neutral" },
        "in-progress": { icon: "clock", color: "#3b82f6", tone: "info" },
        blocked: { icon: "alert-circle", color: "#ef4444", tone: "danger" },
        done: { icon: "check-circle", color: "#16a34a", tone: "success" },
        canceled: { icon: "x-circle", color: "#94a3b8", tone: "neutral" },
      },
    },
    priority: {
      type: "string",
      title: "Priority",
      enum: ["low", "medium", "high"],
    },
    assignee: {
      type: "array",
      title: "Assignee",
      items: { type: "string", format: "identity" },
    },
    due: { type: "string", format: "date", title: "Due" },
    note: { type: "string", title: "Note" },
    done: { type: "boolean", title: "Done" },
    rank: { type: "number", title: "Rank" },
  },
};

async function renderBoard(code: string): Promise<HTMLElement> {
  const widget = await env.luaRaw(`out = ${code}`);
  return widget.rawGet("html") as HTMLElement;
}

function laneNamed(board: HTMLElement, key: string): HTMLElement {
  return board.querySelector(`[data-column="${key}"]`) as HTMLElement;
}

function laneCount(board: HTMLElement, key: string): number {
  return Number(
    laneNamed(board, key).querySelector(".sb-board-count")?.textContent ?? "-1",
  );
}

function cardRefsInLane(board: HTMLElement, key: string): string[] {
  return Array.from(
    laneNamed(board, key).querySelectorAll(
      ".sb-board-lane-body > .sb-board-card",
    ),
  ).map((c) => c.getAttribute("data-ref") ?? "");
}

function cardByRef(board: HTMLElement, ref: string): HTMLElement {
  return board.querySelector(
    `.sb-board-card[data-ref="${ref}"]`,
  ) as HTMLElement;
}

function setRect(el: Element, top = 0, height = 40) {
  el.getBoundingClientRect = () =>
    ({
      top,
      bottom: top + height,
      height,
      left: 0,
      right: 240,
      width: 240,
    }) as DOMRect;
}

function dragEv(
  target: Element,
  type: string,
  opts: { clientY?: number; relatedTarget?: EventTarget | null } = {},
) {
  const ev = new window.MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientY: opts.clientY ?? 0,
    relatedTarget: opts.relatedTarget ?? null,
  });
  target.dispatchEvent(ev);
  return ev;
}

test("bare widgets.board(items) auto-picks status, renders all 5 lanes including empty ones, and buckets cards", async () => {
  env.setSchema("issue", fiveStatusSchema);
  const el = await renderBoard(`widgets.board({
    { tag = "page", tags = { "issue" }, name = "Issues/One", ref = "Issues/One", displayName = "First", status = "open", priority = "high", rank = 1000 },
    { tag = "page", tags = { "issue" }, name = "Issues/Two", ref = "Issues/Two", displayName = "Second", status = "in-progress", rank = 2000 },
    { tag = "page", tags = { "issue" }, name = "Issues/Three", ref = "Issues/Three", status = "open", rank = 3000 },
  })`);

  expect(el.classList.contains("sb-board")).toBe(true);
  expect(el.getAttribute("role")).toBe("region");

  const lanes = Array.from(el.querySelectorAll(".sb-board-lane"));
  expect(lanes.map((l) => l.getAttribute("data-column"))).toEqual([
    "string:open",
    "string:in-progress",
    "string:blocked",
    "string:done",
    "string:canceled",
  ]);
  expect(lanes.map((l) => l.getAttribute("aria-label"))).toEqual([
    "open",
    "in-progress",
    "blocked",
    "done",
    "canceled",
  ]);
  expect(laneCount(el, "string:open")).toBe(2);
  expect(laneCount(el, "string:in-progress")).toBe(1);
  expect(laneCount(el, "string:blocked")).toBe(0);
  expect(laneCount(el, "string:done")).toBe(0);
  expect(laneCount(el, "string:canceled")).toBe(0);

  expect(cardRefsInLane(el, "string:open")).toEqual([
    "Issues/One",
    "Issues/Three",
  ]);
  expect(cardRefsInLane(el, "string:in-progress")).toEqual(["Issues/Two"]);
  expect(cardRefsInLane(el, "string:blocked")).toEqual([]);

  // Color dot/icon rendered from enum metadata
  const openDot = laneNamed(el, "string:open").querySelector(
    ".sb-board-lane-dot, .sb-board-lane-icon",
  ) as HTMLElement | null;
  expect(openDot).not.toBeNull();
});

test("widgets.board renders clear error messages for invalid tag, reorder, groupBy, fields, actions, and onAdd", async () => {
  env.setSchema("issue", fiveStatusSchema);
  env.setSchema("plain", {
    type: "object",
    properties: { title: { type: "string" } },
  });

  const sample = `{ { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open", assignee = { "@bob" } } }`;

  const badTag = await renderBoard(
    `widgets.board(${sample}, { tag = "nope" })`,
  );
  expect(badTag.classList.contains("sb-board-error")).toBe(true);
  expect(badTag.textContent).toBe("widgets.board: the tag nope has no schema");

  const badReorder = await renderBoard(
    `widgets.board(${sample}, { reorder = { foo = "rank" } })`,
  );
  expect(badReorder.classList.contains("sb-board-error")).toBe(true);
  expect(badReorder.textContent).toBe(
    'widgets.board: reorder takes true or { attribute = "…" }',
  );

  const multiVal = await renderBoard(
    `widgets.board(${sample}, { groupBy = "assignee" })`,
  );
  expect(multiVal.classList.contains("sb-board-error")).toBe(true);
  expect(multiVal.textContent).toBe(
    'widgets.board: groupBy attribute "assignee" must be single-valued',
  );

  const noEnum = await renderBoard(
    `widgets.board({ { tag = "page", tags = { "plain" }, name = "a", ref = "a", title = "Hi" } })`,
  );
  expect(noEnum.classList.contains("sb-board-error")).toBe(true);
  expect(noEnum.textContent).toBe(
    "widgets.board: specify groupBy (tag plain has no enum property)",
  );

  const badField = await renderBoard(
    `widgets.board(${sample}, { fields = { { attribute = "nope" } } })`,
  );
  expect(badField.classList.contains("sb-board-error")).toBe(true);
  expect(badField.textContent).toBe(
    "widgets.board: the issue schema has no property nope",
  );

  const badOnAdd = await renderBoard(
    `widgets.board(${sample}, { onAdd = "not-fn" })`,
  );
  expect(badOnAdd.classList.contains("sb-board-error")).toBe(true);
  expect(badOnAdd.textContent).toBe("widgets.board: onAdd must be a function");

  const badActions = await renderBoard(
    `widgets.board(${sample}, { actions = "nope" })`,
  );
  expect(badActions.classList.contains("sb-board-error")).toBe(true);
  expect(badActions.textContent).toBe("widgets.board: actions must be a list");
});

test("empty items with tag + onAdd renders empty lanes and invokes onAdd; empty without onAdd renders opts.empty without error", async () => {
  env.setSchema("issue", fiveStatusSchema);
  await env.lua(`addedStatuses = {} out = 1`);

  const withAdd = await renderBoard(`widgets.board({}, {
    tag = "issue",
    onAdd = function(status) table.insert(addedStatuses, status) end,
  })`);
  expect(withAdd.classList.contains("sb-board")).toBe(true);
  expect(withAdd.classList.contains("sb-board-error")).toBe(false);
  const lanes = Array.from(withAdd.querySelectorAll(".sb-board-lane"));
  expect(lanes).toHaveLength(5);
  for (const lane of lanes) {
    expect(lane.querySelector(".sb-board-count")?.textContent).toBe("0");
    expect(lane.querySelector(".sb-board-add-btn")).not.toBeNull();
    expect(lane.querySelector(".sb-board-add")).not.toBeNull();
  }

  (
    laneNamed(withAdd, "string:open").querySelector(
      ".sb-board-add-btn",
    ) as HTMLButtonElement
  ).click();
  await env.flush();
  (
    laneNamed(withAdd, "string:in-progress").querySelector(
      ".sb-board-add",
    ) as HTMLButtonElement
  ).click();
  await env.flush();
  expect(await env.lua(`out = addedStatuses`)).toEqual(["open", "in-progress"]);

  // Throwing onAdd flashes error
  const failAdd = await renderBoard(`widgets.board({}, {
    tag = "issue",
    onAdd = function() error("cannot create") end,
  })`);
  (
    laneNamed(failAdd, "string:open").querySelector(
      ".sb-board-add-btn",
    ) as HTMLButtonElement
  ).click();
  await env.flush();
  expect(env.flashes).toEqual([
    { msg: expect.stringMatching(/cannot create/), kind: "error" },
  ]);

  // Empty items without onAdd renders opts.empty without error (even with no schema/groupBy)
  const emptyMsg = await renderBoard(
    `widgets.board({}, { empty = "No open issues" })`,
  );
  expect(emptyMsg.classList.contains("sb-board-empty")).toBe(true);
  expect(emptyMsg.textContent).toBe("No open issues");

  const emptyPlain = await renderBoard(`widgets.board({})`);
  expect(emptyPlain.classList.contains("sb-board")).toBe(true);
  expect(emptyPlain.classList.contains("sb-board-error")).toBe(false);

  // Empty items with onAdd in readOnly mode falls back to opts.empty and hides add buttons
  const emptyRo = await renderBoard(`widgets.board({}, {
    tag = "issue",
    readOnly = true,
    empty = "Read-only empty",
    onAdd = function() end,
  })`);
  expect(emptyRo.classList.contains("sb-board-empty")).toBe(true);
  expect(emptyRo.textContent).toBe("Read-only empty");
});

test("collapsed lanes outlive a reload on this device", async () => {
  env.setSchema("issue", fiveStatusSchema);
  const code = `widgets.board({
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open" },
  }, { columns = { "open", { value = "done", collapsed = true } } })`;
  const b1 = await renderBoard(code);
  document.body.appendChild(b1);
  let b2: HTMLElement | undefined;
  try {
    (
      laneNamed(b1, "string:open").querySelector(
        ".sb-board-collapse-btn",
      ) as HTMLButtonElement
    ).click();
    await env.flush();
    laneNamed(b1, "string:done").click();
    await env.flush();
    env.reload();
    b2 = await renderBoard(code);
    b1.replaceWith(b2);
    const collapsed = (key: string) =>
      laneNamed(b2!, key).classList.contains("sb-board-lane-collapsed");
    expect(collapsed("string:open")).toBe(true);
    // Expanded by hand, a lane collapsed by default stays expanded
    expect(collapsed("string:done")).toBe(false);
  } finally {
    b1.remove();
    b2?.remove();
  }
});

test("collapse toggle collapses lane to vertical rail, persists across stateKey re-render, and expands back", async () => {
  env.setSchema("issue", fiveStatusSchema);
  const spec = `{
    stateKey = "collapse-test",
    columns = {
      "open",
      "in-progress",
      { value = "done", collapsed = true },
    },
  }`;
  const items = `{
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open" },
    { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "done" },
  }`;

  const b1 = await renderBoard(`widgets.board(${items}, ${spec})`);
  document.body.appendChild(b1);
  try {
    // done starts collapsed
    const doneRail = laneNamed(b1, "string:done");
    expect(doneRail.classList.contains("sb-board-lane-collapsed")).toBe(true);
    expect(doneRail.getAttribute("role")).toBe("button");
    expect(doneRail.getAttribute("tabindex")).toBe("0");
    expect(doneRail.getAttribute("aria-expanded")).toBe("false");
    expect(doneRail.getAttribute("aria-label")).toBe("Expand done");
    expect(doneRail.querySelector(".sb-board-count")?.textContent).toBe("1");
    expect(doneRail.querySelector(".sb-board-vert-label")?.textContent).toBe(
      "done",
    );

    // Collapse open via header toggle
    const openCollapse = laneNamed(b1, "string:open").querySelector(
      ".sb-board-collapse-btn",
    ) as HTMLButtonElement;
    expect(openCollapse.getAttribute("aria-expanded")).toBe("true");
    openCollapse.click();
    await env.flush();

    const openRail = laneNamed(b1, "string:open");
    expect(openRail.classList.contains("sb-board-lane-collapsed")).toBe(true);
    expect(openRail.querySelector(".sb-board-count")?.textContent).toBe("1");

    // Re-render with same stateKey: open remains collapsed, done remains collapsed
    const b2 = await renderBoard(`widgets.board(${items}, ${spec})`);
    b1.replaceWith(b2);
    try {
      expect(
        laneNamed(b2, "string:open").classList.contains(
          "sb-board-lane-collapsed",
        ),
      ).toBe(true);
      expect(
        laneNamed(b2, "string:done").classList.contains(
          "sb-board-lane-collapsed",
        ),
      ).toBe(true);

      // Click collapsed open rail to expand back
      laneNamed(b2, "string:open").click();
      await env.flush();
      const openLane = laneNamed(b2, "string:open");
      expect(openLane.classList.contains("sb-board-lane")).toBe(true);
      expect(cardRefsInLane(b2, "string:open")).toEqual(["a"]);

      // Enter key on collapsed done rail expands it
      const doneCollapsed = laneNamed(b2, "string:done");
      doneCollapsed.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
      await env.flush();
      expect(
        laneNamed(b2, "string:done").classList.contains("sb-board-lane"),
      ).toBe(true);
      expect(cardRefsInLane(b2, "string:done")).toEqual(["b"]);
    } finally {
      b2.remove();
    }
  } finally {
    b1.remove();
  }
});

test("drag initiation ignores interactive descendants inside cards while allowing card body and handle (and outer contenteditable)", async () => {
  env.setSchema("issue", fiveStatusSchema);
  const el = await renderBoard(`widgets.board({
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open", priority = "low", note = "hi", rank = 1000 },
    { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "in-progress", rank = 1000 },
  }, {
    reorder = true,
    columns = { "open", "in-progress" },
    fields = {
      { attribute = "priority", editable = true },
      { attribute = "note", editable = true },
    },
    actions = { { label = "Ping", run = function() end } },
  })`);

  // Wrap board inside a [contenteditable="true"] host like CodeMirror's editor
  const host = document.createElement("div");
  host.setAttribute("contenteditable", "true");
  host.appendChild(el);
  document.body.appendChild(host);

  try {
    const card = cardByRef(el, "a");
    expect(card.getAttribute("draggable")).toBe("true");
    const handle = card.querySelector(".sb-in-more") as HTMLElement;
    expect(handle).not.toBeNull();

    // Link with data-ref (without synthetic href) and link with href prevent drag
    const link = card.querySelector(
      ".sb-board-card-title a.wiki-link",
    ) as HTMLAnchorElement;
    expect(link.getAttribute("data-ref")).toBe("a");
    expect(link.hasAttribute("href")).toBe(false);
    link.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true }));
    const dataRefDragOnCard = dragEv(card, "dragstart");
    expect(dataRefDragOnCard.defaultPrevented).toBe(true);
    expect(card.classList.contains("sb-board-dragging")).toBe(false);

    const syntheticDataRefDrag = dragEv(link, "dragstart");
    expect(syntheticDataRefDrag.defaultPrevented).toBe(true);
    expect(card.classList.contains("sb-board-dragging")).toBe(false);

    const hrefLink = document.createElement("a");
    hrefLink.setAttribute("href", "#a");
    card.appendChild(hrefLink);
    hrefLink.dispatchEvent(
      new window.MouseEvent("pointerdown", { bubbles: true }),
    );
    const linkDragOnCard = dragEv(card, "dragstart");
    expect(linkDragOnCard.defaultPrevented).toBe(true);
    expect(card.classList.contains("sb-board-dragging")).toBe(false);

    const syntheticLinkDrag = dragEv(hrefLink, "dragstart");
    expect(syntheticLinkDrag.defaultPrevented).toBe(true);
    expect(card.classList.contains("sb-board-dragging")).toBe(false);
    hrefLink.remove();

    // .sb-in-select inside card prevents drag
    const select = card.querySelector("select.sb-in-select") as HTMLElement;
    expect(select).not.toBeNull();
    select.dispatchEvent(
      new window.MouseEvent("pointerdown", { bubbles: true }),
    );
    const selectDrag = dragEv(card, "dragstart");
    expect(selectDrag.defaultPrevented).toBe(true);
    expect(card.classList.contains("sb-board-dragging")).toBe(false);

    const syntheticSelectDrag = dragEv(select, "dragstart");
    expect(syntheticSelectDrag.defaultPrevented).toBe(true);

    // Card body (non-interactive child) starts drag cleanly even inside outer contenteditable
    const titleBox = card.querySelector(".sb-board-card-title") as HTMLElement;
    titleBox.dispatchEvent(
      new window.MouseEvent("pointerdown", { bubbles: true }),
    );
    const bodyDrag = dragEv(card, "dragstart");
    expect(bodyDrag.defaultPrevented).toBe(false);
    expect(card.classList.contains("sb-board-dragging")).toBe(true);
    dragEv(card, "dragend");
    expect(card.classList.contains("sb-board-dragging")).toBe(false);

    // Handle starts drag cleanly and suppresses immediate follow-up click
    handle.dispatchEvent(
      new window.MouseEvent("pointerdown", { bubbles: true }),
    );
    const handleDrag = dragEv(card, "dragstart");
    expect(handleDrag.defaultPrevented).toBe(false);
    expect(card.classList.contains("sb-board-dragging")).toBe(true);
    dragEv(card, "dragend");
    handle.dispatchEvent(
      new window.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 1,
      }),
    );
    await env.flush();
    expect(card.querySelector(".sb-in-menu")).toBeNull();

    // Fresh mousedown + click on handle opens menu
    handle.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true }));
    handle.dispatchEvent(
      new window.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 1,
      }),
    );
    await env.flush();
    expect(card.querySelector(".sb-in-menu")).not.toBeNull();
  } finally {
    host.remove();
  }
});

test("cross-column ranked drop onto card upper half updates status + rank in 1 object.update, moves DOM node, and updates counts", async () => {
  env.setSchema("issue", fiveStatusSchema);
  const el = await renderBoard(`widgets.board({
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open", rank = 1000 },
    { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "in-progress", rank = 1000 },
    { tag = "page", tags = { "issue" }, name = "c", ref = "c", status = "in-progress", rank = 2000 },
  }, {
    reorder = true,
    columns = { "open", "in-progress" },
  })`);
  document.body.appendChild(el);

  try {
    const cardA = cardByRef(el, "a");
    const cardC = cardByRef(el, "c");
    setRect(cardC, 100, 40);

    dragEv(cardA, "dragstart");
    const overUpper = dragEv(cardC, "dragover", { clientY: 110 });
    expect(overUpper.defaultPrevented).toBe(true);
    expect(cardC.classList.contains("sb-board-drop-before")).toBe(true);
    expect(cardC.classList.contains("sb-board-drop-after")).toBe(false);

    const dropEv = dragEv(cardC, "drop", { clientY: 110 });
    expect(dropEv.defaultPrevented).toBe(true);
    await env.flush();

    expect(env.updatesLog).toEqual([
      {
        target: {
          tag: "page",
          tags: ["issue"],
          name: "a",
          ref: "a",
          status: "open",
          rank: 1000,
        },
        patch: { status: "in-progress", rank: 1500 },
      },
    ]);
    expect(cardRefsInLane(el, "string:open")).toEqual([]);
    expect(cardRefsInLane(el, "string:in-progress")).toEqual(["b", "a", "c"]);
    expect(laneCount(el, "string:open")).toBe(0);
    expect(laneCount(el, "string:in-progress")).toBe(3);
    expect(el.querySelector(".sb-board-drop-before")).toBeNull();
    expect(el.querySelector(".sb-board-dragging")).toBeNull();
  } finally {
    el.remove();
  }
});

test("dropping onto collapsed rail prepends in 1 object.update, and dropping onto unranked lane body appends with rank removal", async () => {
  env.setSchema("issue", fiveStatusSchema);
  const el = await renderBoard(`widgets.board({
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open", rank = 500 },
    { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "open", rank = 600 },
    { tag = "page", tags = { "issue" }, name = "d1", ref = "d1", status = "done" },
    { tag = "page", tags = { "issue" }, name = "d2", ref = "d2", status = "done" },
    { tag = "page", tags = { "issue" }, name = "u1", ref = "u1", status = "in-progress" },
  }, {
    reorder = true,
    columns = {
      "open",
      "in-progress",
      { value = "done", collapsed = true },
    },
  })`);
  document.body.appendChild(el);

  try {
    // Drop 'a' onto collapsed done rail -> prepends ahead of unranked d1, d2 in 1 write
    const doneRail = laneNamed(el, "string:done");
    expect(doneRail.classList.contains("sb-board-lane-collapsed")).toBe(true);

    dragEv(cardByRef(el, "a"), "dragstart");
    const overRail = dragEv(doneRail, "dragover");
    expect(overRail.defaultPrevented).toBe(true);
    expect(doneRail.classList.contains("sb-board-rail-drop")).toBe(true);

    dragEv(doneRail, "drop");
    await env.flush();

    expect(env.updatesLog).toEqual([
      {
        target: {
          tag: "page",
          tags: ["issue"],
          name: "a",
          ref: "a",
          status: "open",
          rank: 500,
        },
        patch: { status: "done", rank: 1000 },
      },
    ]);
    expect(laneCount(el, "string:open")).toBe(1);
    expect(laneCount(el, "string:done")).toBe(3);
    expect(doneRail.classList.contains("sb-board-rail-drop")).toBe(false);

    // Expanding done shows 'a' prepended first
    doneRail.click();
    await env.flush();
    expect(cardRefsInLane(el, "string:done")).toEqual(["a", "d1", "d2"]);

    // Drop 'b' onto empty space of unranked in-progress lane body -> appends with remove = { "rank" }
    env.updatesLog.length = 0;
    const inProgressLane = laneNamed(el, "string:in-progress");
    const inProgressBody = inProgressLane.querySelector(
      ".sb-board-lane-body",
    ) as HTMLElement;

    dragEv(cardByRef(el, "b"), "dragstart");
    const overBody = dragEv(inProgressBody, "dragover");
    expect(overBody.defaultPrevented).toBe(true);
    expect(inProgressLane.classList.contains("sb-board-lane-drop")).toBe(true);

    dragEv(inProgressBody, "drop");
    await env.flush();

    expect(env.updatesLog).toEqual([
      {
        target: {
          tag: "page",
          tags: ["issue"],
          name: "b",
          ref: "b",
          status: "open",
          rank: 600,
        },
        patch: { status: "in-progress" },
        options: { remove: ["rank"] },
      },
    ]);
    expect(cardRefsInLane(el, "string:open")).toEqual([]);
    // Both u1 and b are unranked, so sortByRank orders them in query order (b before u1)
    expect(cardRefsInLane(el, "string:in-progress")).toEqual(["b", "u1"]);
    expect(laneCount(el, "string:in-progress")).toBe(2);
    expect(inProgressLane.classList.contains("sb-board-lane-drop")).toBe(false);
  } finally {
    el.remove();
  }
});

test("drop failure rolls back card DOM lane, order, and counts, and flashes error", async () => {
  env.setSchema("issue", fiveStatusSchema);
  const items = `{
    { tag = "page", tags = { "issue" }, name = "card", ref = "card", status = "open", rank = 500 },
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "in-progress", rank = 10 },
    { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "in-progress", rank = 11 },
  }`;
  const el = await renderBoard(`widgets.board(${items}, {
    reorder = true,
    columns = { "open", "in-progress" },
  })`);
  document.body.appendChild(el);

  try {
    // Failure on write #1 (failNextUpdates(0)): nothing persisted, exact original DOM order & counts restored
    env.failNextUpdates(0);
    const cardB = cardByRef(el, "b");
    setRect(cardB, 100, 40);

    dragEv(cardByRef(el, "card"), "dragstart");
    dragEv(cardB, "dragover", { clientY: 110 });
    dragEv(cardB, "drop", { clientY: 110 });
    await env.flush();

    expect(env.flashes).toHaveLength(1);
    expect(env.flashes[0].kind).toBe("error");
    expect(env.flashes[0].msg).toMatch(/disk full/);
    expect(env.updatesLog).toEqual([]);
    expect(cardRefsInLane(el, "string:open")).toEqual(["card"]);
    expect(cardRefsInLane(el, "string:in-progress")).toEqual(["a", "b"]);
    expect(laneCount(el, "string:open")).toBe(1);
    expect(laneCount(el, "string:in-progress")).toBe(2);

    // Failure on write #2 (after neighbor 'a' spreads to rank 1000, 'card' update fails):
    // 'card' rolls back to open, persisted 'a' rank 1000 survives (> b's 11), unpersisted 'b' & 'card' roll back
    env.flashes.length = 0;
    env.failNextUpdates(1);
    dragEv(cardByRef(el, "card"), "dragstart");
    dragEv(cardB, "dragover", { clientY: 110 });
    dragEv(cardB, "drop", { clientY: 110 });
    await env.flush();

    expect(env.flashes).toHaveLength(1);
    expect(env.flashes[0].kind).toBe("error");
    expect(env.flashes[0].msg).toMatch(/disk full/);
    expect(env.updatesLog).toHaveLength(1);
    expect(cardRefsInLane(el, "string:open")).toEqual(["card"]);
    expect(cardRefsInLane(el, "string:in-progress")).toEqual(["b", "a"]);
    expect(laneCount(el, "string:open")).toBe(1);
    expect(laneCount(el, "string:in-progress")).toBe(2);
  } finally {
    el.remove();
  }
});

test("dragging pauses while inline editor is open and is disabled in readOnly or ro mode", async () => {
  env.setSchema("issue", fiveStatusSchema);
  const el = await renderBoard(`widgets.board({
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open", note = "edit me", rank = 1000 },
    { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "in-progress", rank = 1000 },
  }, {
    reorder = true,
    columns = { "open", "in-progress" },
    fields = { { attribute = "note", editable = true } },
  })`);
  document.body.appendChild(el);

  try {
    const cardA = cardByRef(el, "a");
    const cardB = cardByRef(el, "b");
    expect(cardA.getAttribute("draggable")).toBe("true");

    const noteCell = cardA.querySelector(
      '[data-attribute="note"]',
    ) as HTMLElement;
    noteCell.click();
    await env.flush();

    expect(noteCell.querySelector(".sb-data-editor")).not.toBeNull();
    expect(cardA.hasAttribute("draggable")).toBe(false);
    expect(cardB.hasAttribute("draggable")).toBe(false);

    const startWhileEditing = dragEv(cardB, "dragstart");
    expect(startWhileEditing.defaultPrevented).toBe(true);
    expect(cardB.classList.contains("sb-board-dragging")).toBe(false);

    // Close editor -> dragging resumes
    const ta = noteCell.querySelector("textarea") as HTMLTextAreaElement;
    ta.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await env.flush();
    expect(cardA.getAttribute("draggable")).toBe("true");
    expect(cardB.getAttribute("draggable")).toBe("true");
  } finally {
    el.remove();
  }

  // readOnly option disables dragging
  const roBoard = await renderBoard(`widgets.board({
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open", rank = 1000 },
    { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "in-progress", rank = 1000 },
  }, { reorder = true, readOnly = true, columns = { "open", "in-progress" } })`);
  expect(roBoard.querySelector("[draggable]")).toBeNull();
  const roStart = dragEv(cardByRef(roBoard, "a"), "dragstart");
  expect(roStart.defaultPrevented).toBe(true);

  // ro mode disables dragging
  env.setMode("ro");
  const modeRoBoard = await renderBoard(`widgets.board({
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open", rank = 1000 },
    { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "in-progress", rank = 1000 },
  }, { reorder = true, columns = { "open", "in-progress" } })`);
  expect(modeRoBoard.querySelector("[draggable]")).toBeNull();
});

test("inline editing status on a card immediately moves its DOM node to the new lane and updates both lane counts", async () => {
  env.setSchema("issue", fiveStatusSchema);
  const el = await renderBoard(`widgets.board({
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open" },
    { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "open" },
    { tag = "page", tags = { "issue" }, name = "c", ref = "c", status = "in-progress" },
  }, {
    columns = { "open", "in-progress" },
    fields = { { attribute = "status", editable = true } },
  })`);
  document.body.appendChild(el);

  try {
    expect(cardRefsInLane(el, "string:open")).toEqual(["a", "b"]);
    expect(cardRefsInLane(el, "string:in-progress")).toEqual(["c"]);
    expect(laneCount(el, "string:open")).toBe(2);
    expect(laneCount(el, "string:in-progress")).toBe(1);

    const cardA = cardByRef(el, "a");
    const statusTrigger = cardA.querySelector(
      '[data-attribute="status"] .sb-in-select-trigger',
    ) as HTMLButtonElement;
    statusTrigger.click();
    await env.flush();

    const opt = Array.from(cardA.querySelectorAll(".sb-in-option")).find((o) =>
      o.textContent?.includes("in-progress"),
    ) as HTMLButtonElement;
    opt.click();
    await env.flush();

    expect(env.updatesLog).toEqual([
      {
        target: {
          tag: "page",
          tags: ["issue"],
          name: "a",
          ref: "a",
          status: "open",
        },
        patch: { status: "in-progress" },
      },
    ]);
    expect(cardRefsInLane(el, "string:open")).toEqual(["b"]);
    expect(cardRefsInLane(el, "string:in-progress")).toEqual(["a", "c"]);
    expect(laneCount(el, "string:open")).toBe(1);
    expect(laneCount(el, "string:in-progress")).toBe(2);
  } finally {
    el.remove();
  }
});

test("board card actions run, lock while running, flash on error, and respect when and requireMode", async () => {
  env.setSchema("issue", fiveStatusSchema);
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  (window as any).boardActionGate = () => gate;

  await env.lua(`boardActionCalls = {} out = 1`);
  const boardCode = `widgets.board({
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open", done = false },
    { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "open", done = true },
  }, {
    columns = { "open", "done" },
    actions = {
      { label = "Slow", run = function(o) table.insert(boardActionCalls, o.ref); js.window.boardActionGate() end },
      { label = "Fail", run = function() error("kaboom") end },
      { label = "OnlyDone", when = function(o) return o.done end, run = function() end },
      { label = "WriteOnly", requireMode = "rw", run = function() end },
    },
  })`;

  const el = await renderBoard(boardCode);
  document.body.appendChild(el);
  try {
    const openMenu = async (ref: string) => {
      const card = cardByRef(el, ref);
      (card.querySelector(".sb-in-more") as HTMLElement).click();
      await env.flush();
      return Array.from(
        card.querySelectorAll('.sb-in-menu [role="menuitem"]'),
      ) as HTMLButtonElement[];
    };

    const aItems = await openMenu("a");
    expect(aItems.map((m) => m.textContent)).toEqual([
      "Slow",
      "Fail",
      "WriteOnly",
      "Move to done",
    ]);

    const bItems = await openMenu("b");
    expect(bItems.map((m) => m.textContent)).toEqual([
      "Slow",
      "Fail",
      "OnlyDone",
      "WriteOnly",
      "Move to done",
    ]);

    // Running lock on Slow
    const slowBtn = aItems.find((m) => m.textContent === "Slow")!;
    slowBtn.click();
    await env.flush();

    const whileRunning = await openMenu("a");
    const lockedSlow = whileRunning.find((m) => m.textContent === "Slow")!;
    expect(lockedSlow.getAttribute("aria-disabled")).toBe("true");
    expect(lockedSlow.getAttribute("title")).toBe("Running…");
    lockedSlow.click();
    await env.flush();
    expect(env.flashes.map((f) => f.msg)).toEqual(["Running…"]);

    release();
    await env.flush();
    expect(await env.lua(`out = boardActionCalls`)).toEqual(["a"]);

    // Fail flashes error
    env.flashes.length = 0;
    const afterDone = await openMenu("a");
    afterDone.find((m) => m.textContent === "Fail")!.click();
    await env.flush();
    expect(env.flashes).toEqual([
      {
        msg: expect.stringMatching(/^Action "Fail" failed: .*kaboom/),
        kind: "error",
      },
    ]);
  } finally {
    el.remove();
    delete (window as any).boardActionGate;
  }

  // readOnly hides requireMode = "rw" and Move to items
  const roEl = await renderBoard(`widgets.board({
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open" },
  }, {
    readOnly = true,
    columns = { "open", "done" },
    actions = {
      { label = "Safe", run = function() end },
      { label = "WriteOnly", requireMode = "rw", run = function() end },
    },
  })`);
  const card = cardByRef(roEl, "a");
  (card.querySelector(".sb-in-more") as HTMLElement).click();
  await env.flush();
  const roLabels = Array.from(
    card.querySelectorAll('.sb-in-menu [role="menuitem"]'),
  ).map((m) => m.textContent);
  expect(roLabels).toEqual(["Safe"]);
});

test("unranked cross-column card drop, disallowed Other/required-unset drops, and menu move refocus work", async () => {
  env.setSchema("issue", fiveStatusSchema);
  const el = await renderBoard(`widgets.board({
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open" },
    { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "in-progress" },
    { tag = "page", tags = { "issue" }, name = "c", ref = "c", status = "legacy" },
    { tag = "page", tags = { "issue" }, name = "d", ref = "d" },
  })`);
  document.body.appendChild(el);

  try {
    // Unset and Other lanes appear dynamically
    expect(laneNamed(el, "__unset__")).not.toBeNull();
    expect(laneNamed(el, "__other__")).not.toBeNull();

    // Dragging 'a' onto card 'b' in unranked mode moves 'a' to in-progress
    dragEv(cardByRef(el, "a"), "dragstart");
    const overB = dragEv(cardByRef(el, "b"), "dragover");
    expect(overB.defaultPrevented).toBe(true);
    expect(
      laneNamed(el, "string:in-progress").classList.contains(
        "sb-board-lane-drop",
      ),
    ).toBe(true);
    // Leaving card 'b' to the lane header (outside bodyEl) clears the drop highlight
    const inProgressHead = laneNamed(el, "string:in-progress").querySelector(
      ".sb-board-lane-head",
    ) as HTMLElement;
    dragEv(cardByRef(el, "b"), "dragleave", { relatedTarget: inProgressHead });
    expect(
      laneNamed(el, "string:in-progress").classList.contains(
        "sb-board-lane-drop",
      ),
    ).toBe(false);
    dragEv(cardByRef(el, "b"), "dragover");
    dragEv(cardByRef(el, "b"), "drop");
    await env.flush();

    expect(env.updatesLog).toEqual([
      {
        target: {
          tag: "page",
          tags: ["issue"],
          name: "a",
          ref: "a",
          status: "open",
        },
        patch: { status: "in-progress" },
      },
    ]);
    expect(cardRefsInLane(el, "string:in-progress")).toEqual(["a", "b"]);

    // Same-lane drop without reorder is disallowed (no preventDefault, no write)
    env.updatesLog.length = 0;
    dragEv(cardByRef(el, "a"), "dragstart");
    expect(dragEv(cardByRef(el, "b"), "dragover").defaultPrevented).toBe(false);
    expect(dragEv(cardByRef(el, "b"), "drop").defaultPrevented).toBe(false);
    dragEv(cardByRef(el, "a"), "dragend");
    expect(env.updatesLog).toEqual([]);

    // Dragging onto Other or required No Status is disallowed (no preventDefault, no write)
    env.updatesLog.length = 0;
    const otherBody = laneNamed(el, "__other__").querySelector(
      ".sb-board-lane-body",
    ) as HTMLElement;
    const unsetBody = laneNamed(el, "__unset__").querySelector(
      ".sb-board-lane-body",
    ) as HTMLElement;

    dragEv(cardByRef(el, "a"), "dragstart");
    expect(dragEv(otherBody, "dragover").defaultPrevented).toBe(false);
    expect(dragEv(unsetBody, "dragover").defaultPrevented).toBe(false);
    expect(dragEv(otherBody, "drop").defaultPrevented).toBe(false);
    expect(dragEv(unsetBody, "drop").defaultPrevented).toBe(false);
    dragEv(cardByRef(el, "a"), "dragend");
    expect(env.updatesLog).toEqual([]);

    // Dragging 'd' out of No Status into open removes the empty No Status lane dynamically!
    dragEv(cardByRef(el, "d"), "dragstart");
    dragEv(
      laneNamed(el, "string:open").querySelector(
        ".sb-board-lane-body",
      ) as HTMLElement,
      "drop",
    );
    await env.flush();
    expect(laneNamed(el, "__unset__")).toBeNull();
    expect(cardRefsInLane(el, "string:open")).toEqual(["d"]);

    // Menu Move to done moves 'd' and refocuses its handle
    const handleD = cardByRef(el, "d").querySelector(
      ".sb-in-more",
    ) as HTMLElement;
    handleD.click();
    await env.flush();
    const moveDone = Array.from(
      cardByRef(el, "d").querySelectorAll('.sb-in-menu [role="menuitem"]'),
    ).find((m) => m.textContent === "Move to done") as HTMLButtonElement;
    moveDone.click();
    await env.flush();
    await env.flush();
    expect(cardRefsInLane(el, "string:done")).toEqual(["d"]);
    expect(document.activeElement).toBe(handleD);
  } finally {
    el.remove();
  }
});

test("within-column ranked drag with custom reorder attribute, dragleave relatedTarget guard, and stateKey editor draft + refocus", async () => {
  env.setSchema("issue", fiveStatusSchema);
  const items = `{
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open", note = "draft0", order = 1000 },
    { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "open", order = 2000 },
    { tag = "page", tags = { "issue" }, name = "c", ref = "c", status = "open", order = 3000 },
  }`;
  const spec = `{
    stateKey = "within-and-draft",
    columns = { "open", "done" },
    reorder = { attribute = "order" },
    fields = { { attribute = "note", editable = true } },
  }`;

  const b1 = await renderBoard(`widgets.board(${items}, ${spec})`);
  document.body.appendChild(b1);
  try {
    expect(cardRefsInLane(b1, "string:open")).toEqual(["a", "b", "c"]);

    // Drag c onto lower half of a -> between a and b (order 1500)
    const cardA = cardByRef(b1, "a");
    setRect(cardA, 100, 40);
    dragEv(cardByRef(b1, "c"), "dragstart");
    dragEv(cardA, "dragover", { clientY: 130 });
    expect(cardA.classList.contains("sb-board-drop-after")).toBe(true);

    // Moving to a child inside cardA must NOT clear the drop indicator
    const childInsideA = cardA.querySelector(".sb-board-card-title")!;
    dragEv(cardA, "dragleave", { relatedTarget: childInsideA });
    expect(cardA.classList.contains("sb-board-drop-after")).toBe(true);

    // Leaving cardA clears it, and re-entering + dropping commits
    dragEv(cardA, "dragleave", { relatedTarget: b1 });
    expect(cardA.classList.contains("sb-board-drop-after")).toBe(false);
    dragEv(cardA, "dragover", { clientY: 130 });
    dragEv(cardA, "drop", { clientY: 130 });
    await env.flush();

    expect(env.updatesLog).toEqual([
      {
        target: {
          tag: "page",
          tags: ["issue"],
          name: "c",
          ref: "c",
          status: "open",
          order: 3000,
        },
        patch: { order: 1500 },
      },
    ]);
    expect(cardRefsInLane(b1, "string:open")).toEqual(["a", "c", "b"]);

    // Open editor on 'a', type draft, and live re-render -> draft + caret preserved
    const noteCell = cardByRef(b1, "a").querySelector(
      '[data-attribute="note"]',
    ) as HTMLElement;
    noteCell.click();
    await env.flush();
    const ta = noteCell.querySelector("textarea") as HTMLTextAreaElement;
    ta.value = "unsaved draft";
    ta.setSelectionRange(4, 4);
    ta.dispatchEvent(new window.Event("input", { bubbles: true }));

    const b2 = await renderBoard(`widgets.board(${items}, ${spec})`);
    b1.replaceWith(b2);
    await env.flush();
    try {
      const reopenedTa = cardByRef(b2, "a").querySelector(
        '[data-attribute="note"] textarea',
      ) as HTMLTextAreaElement;
      expect(reopenedTa).not.toBeNull();
      expect(reopenedTa.value).toBe("unsaved draft");
      expect(reopenedTa.selectionStart).toBe(4);
    } finally {
      b2.remove();
    }
  } finally {
    b1.remove();
  }
});

test("explicit columns subsetting excludes unmentioned items and No <label> hides add buttons", async () => {
  env.setSchema("issue", {
    type: "object",
    properties: {
      status: { type: "string", enum: ["open", "done"], title: "Status" },
    },
  });
  const el = await renderBoard(`widgets.board({
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open" },
    { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "archived" },
    { tag = "page", tags = { "issue" }, name = "c", ref = "c" },
  }, {
    columns = { { value = "open", label = "Active", tone = "info" } },
    onAdd = function() end,
  })`);

  const lanes = Array.from(el.querySelectorAll(".sb-board-lane"));
  expect(lanes.map((l) => l.getAttribute("data-column"))).toEqual([
    "string:open",
    "__unset__",
  ]);
  expect(cardByRef(el, "b")).toBeNull();
  expect(
    laneNamed(el, "string:open").querySelector(".sb-board-lane-title")
      ?.textContent,
  ).toBe("Active");
  expect(
    laneNamed(el, "string:open").querySelector(".sb-board-tone-info"),
  ).not.toBeNull();
  expect(
    laneNamed(el, "string:open").querySelector(".sb-board-add-btn"),
  ).not.toBeNull();
  // Fallback No Status lane never gets add buttons
  expect(
    laneNamed(el, "__unset__").querySelector(".sb-board-add-btn"),
  ).toBeNull();
  expect(laneNamed(el, "__unset__").querySelector(".sb-board-add")).toBeNull();
});

test("refresh() preserves focused non-editing cell and updates DOM after blur without further value change", async () => {
  env.setSchema("issue", issueSchema);
  const { cardEl, cleanup } = await mountCard(`
    local item = {
      tag = "page",
      tags = { "issue" },
      name = "a",
      ref = "a",
      status = "open",
      note = "v1",
    }
    local items = { item }
    local groupSpec = boardKit.lanes.resolveGroupBy("issue", items, {})
    local cols = boardKit.lanes.buildColumns(groupSpec, items, nil)
    lanesRef = boardKit.lanes.model({ groupSpec = groupSpec, columns = cols, items = items })
    itemRef = item
    local titleSpec = boardKit.cards.resolveTitle("issue", items, nil)
    local fields = boardKit.cards.resolveFields("issue", items, {
      fields = { { attribute = "note", editable = true } },
    }, "status", "rank")
    local state = { overlay = lanesRef.overlay, view = {}, editors = 0, editing = false }
    cardHandle = boardKit.cards.card({
      state = state,
      opts = {},
      titleSpec = titleSpec,
      subtitleSpec = nil,
      fields = fields,
      actions = {},
      lanes = lanesRef,
      ranked = false,
      dragging = function() return false end,
    }, item)
  `);
  try {
    const noteCell = cardEl.querySelector(
      '[data-attribute="note"]',
    ) as HTMLElement;
    expect(noteCell.textContent).toBe("v1");
    noteCell.focus();
    expect(document.activeElement).toBe(noteCell);
    expect(noteCell.classList.contains("sb-data-cell-editing")).toBe(false);

    // Value changes while focused -> DOM stays intact so focus is not disrupted
    await env.lua(`
      lanesRef.overlay.set(itemRef, "note", "v2")
      cardHandle.refresh()
    `);
    await env.flush();
    expect(cardEl.querySelector('[data-attribute="note"]')).toBe(noteCell);
    expect(document.activeElement).toBe(noteCell);
    expect(noteCell.textContent).toBe("v1");

    // After blur, another refresh() with no further value change updates the stale DOM
    noteCell.blur();
    expect(document.activeElement).not.toBe(noteCell);
    await env.lua(`cardHandle.refresh()`);
    await env.flush();
    expect(cardEl.querySelector('[data-attribute="note"]')?.textContent).toBe(
      "v2",
    );
  } finally {
    cleanup();
  }
});

test("empty-string col.icon and col.color omit indicator and stateKey is scoped to current page", async () => {
  env.setSchema("issue", {
    type: "object",
    properties: {
      status: { type: "string", enum: ["open", "done"], title: "Status" },
    },
  });

  const emptyMetaBoard = await renderBoard(`widgets.board({
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open" },
    { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "done" },
  }, {
    columns = {
      { value = "open", icon = "", color = "" },
      { value = "done", color = "#16a34a" },
    },
  })`);
  expect(
    laneNamed(emptyMetaBoard, "string:open").querySelector(
      ".sb-board-lane-dot, .sb-board-lane-icon",
    ),
  ).toBeNull();
  expect(
    laneNamed(emptyMetaBoard, "string:done").querySelector(
      ".sb-board-lane-dot",
    ),
  ).not.toBeNull();

  // stateKey scopes view state per page
  await env.lua(`
    origGetCurrentPage = editor.getCurrentPage
    currentPageName = "PageA"
    editor.getCurrentPage = function() return currentPageName end
    out = true
  `);
  try {
    const items = `{
      { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open" },
      { tag = "page", tags = { "issue" }, name = "b", ref = "b", status = "done" },
    }`;
    const opts = `{ stateKey = "shared-key", columns = { "open", "done" } }`;

    const pageA = await renderBoard(`widgets.board(${items}, ${opts})`);
    (
      laneNamed(pageA, "string:open").querySelector(
        ".sb-board-collapse-btn",
      ) as HTMLButtonElement
    ).click();
    await env.flush();
    expect(
      laneNamed(pageA, "string:open").classList.contains(
        "sb-board-lane-collapsed",
      ),
    ).toBe(true);

    await env.lua(`currentPageName = "PageB" out = true`);
    const pageB = await renderBoard(`widgets.board(${items}, ${opts})`);
    expect(
      laneNamed(pageB, "string:open").classList.contains("sb-board-lane"),
    ).toBe(true);

    await env.lua(`currentPageName = "PageA" out = true`);
    const pageA2 = await renderBoard(`widgets.board(${items}, ${opts})`);
    expect(
      laneNamed(pageA2, "string:open").classList.contains(
        "sb-board-lane-collapsed",
      ),
    ).toBe(true);
  } finally {
    await env.lua(`
      editor.getCurrentPage = origGetCurrentPage
      origGetCurrentPage = nil
      currentPageName = nil
      out = true
    `);
  }
});

const cappedBoard = () => {
  const card = (ref: string, status: string, rank: number) =>
    `{ tag = "page", tags = { "issue" }, name = "${ref}", ref = "${ref}", status = "${status}", rank = ${rank} }`;
  return `widgets.board({
    ${card("o1", "open", 1000)}, ${card("o2", "open", 2000)}, ${card(
      "o3",
      "open",
      3000,
    )},
    ${card("o4", "open", 4000)}, ${card("o5", "open", 5000)},
    ${card("p1", "in-progress", 1000)},
    ${card("d1", "done", 1000)}, ${card("d2", "done", 2000)},
  }, { reorder = true, laneLimit = 2, columns = { "open", "in-progress", { value = "done", collapsed = true } } })`;
};
const moreIn = (board: HTMLElement, key: string) =>
  laneNamed(board, key).querySelector(".sb-board-more") as HTMLElement | null;

test("a lane shows its first laneLimit cards, and a collapsed lane builds none until expanded", async () => {
  env.setSchema("issue", fiveStatusSchema);
  const el = await renderBoard(cappedBoard());
  document.body.appendChild(el);
  try {
    expect(cardRefsInLane(el, "string:open")).toEqual(["o1", "o2"]);
    expect(laneCount(el, "string:open")).toBe(5);
    expect(moreIn(el, "string:open")?.textContent).toBe("Show 2 more");
    expect(moreIn(el, "string:in-progress")).toBeNull();
    expect(el.querySelector('.sb-board-card[data-ref="d1"]')).toBeNull();

    moreIn(el, "string:open")!.click();
    await env.flush();
    expect(cardRefsInLane(el, "string:open")).toEqual(["o1", "o2", "o3", "o4"]);
    expect(moreIn(el, "string:open")?.textContent).toBe("Show 1 more");

    (
      el.querySelector(
        '.sb-board-lane-collapsed[data-column="string:done"]',
      ) as HTMLElement
    ).click();
    await env.flush();
    expect(cardRefsInLane(el, "string:done")).toEqual(["d1", "d2"]);
  } finally {
    el.remove();
  }
});

test("dropping on a capped ranked lane's body puts the card at its end, shown above Show more", async () => {
  env.setSchema("issue", fiveStatusSchema);
  const el = await renderBoard(cappedBoard());
  document.body.appendChild(el);
  try {
    const body = laneNamed(el, "string:open").querySelector(
      ".sb-board-lane-body",
    ) as HTMLElement;
    dragEv(cardByRef(el, "p1"), "dragstart");
    dragEv(body, "dragover");
    dragEv(body, "drop");
    await env.flush();
    expect(env.updatesLog.length).toBe(1);
    expect(env.updatesLog[0].patch).toEqual({ status: "open", rank: 6000 });
    // Pinned: it shows past the cap, before the button
    expect(cardRefsInLane(el, "string:open")).toEqual(["o1", "o2", "p1"]);
    const body2 = laneNamed(el, "string:open").querySelector(
      ".sb-board-lane-body",
    ) as HTMLElement;
    expect(body2.lastElementChild?.classList.contains("sb-board-more")).toBe(
      true,
    );
  } finally {
    el.remove();
  }
});

test("a card added with onAdd opens its title editor once it shows up, past the lane limit too", async () => {
  env.setSchema("issue", fiveStatusSchema);
  const card = (ref: string, rank: number) =>
    `{ tag = "page", tags = { "issue" }, name = "${ref}", ref = "${ref}", status = "open", rank = ${rank} }`;
  const board = (cards: string[]) =>
    `widgets.board({ ${cards.join(", ")} }, { reorder = true, laneLimit = 2, columns = { "open" },
      title = { attribute = "note", editable = true },
      onAdd = function(status) return "n1" end })`;
  const before = [card("o1", 1000), card("o2", 2000), card("o3", 3000)];
  const el = await renderBoard(board(before));
  document.body.appendChild(el);
  const rendered: HTMLElement[] = [el];
  try {
    (
      laneNamed(el, "string:open").querySelector(
        ".sb-board-add-btn",
      ) as HTMLButtonElement
    ).click();
    await env.flush();

    // A render before the new item is indexed keeps waiting for it
    const early = await renderBoard(board(before));
    rendered.push(early);
    el.replaceWith(early);
    await env.flush();
    expect(early.querySelector(".sb-data-cell-editing")).toBeNull();

    // It sorts past the limit, and shows anyway with its title being edited
    const next = await renderBoard(board([...before, card("n1", 9000)]));
    rendered.push(next);
    early.replaceWith(next);
    await env.flush();
    expect(cardRefsInLane(next, "string:open")).toEqual(["o1", "o2", "n1"]);
    const editing = cardByRef(next, "n1").querySelector(
      ".sb-board-card-title .sb-data-cell-editing",
    );
    expect(editing).not.toBeNull();
    expect(editing!.contains(document.activeElement)).toBe(true);

    // Only once: after the editor closes, a later render doesn't reopen it
    (document.activeElement as HTMLElement).blur();
    await env.flush();
    const later = await renderBoard(board([...before, card("n1", 9000)]));
    rendered.push(later);
    next.replaceWith(later);
    await env.flush();
    expect(later.querySelector(".sb-data-cell-editing")).toBeNull();
  } finally {
    for (const r of rendered) r.remove();
  }
});

test("destructive actions come last in a card's menu, after the moves", async () => {
  env.setSchema("issue", fiveStatusSchema);
  const card = (ref: string, rank: number) =>
    `{ tag = "page", tags = { "issue" }, name = "${ref}", ref = "${ref}", status = "open", rank = ${rank} }`;
  const el =
    await renderBoard(`widgets.board({ ${card("a", 1000)}, ${card("b", 2000)} }, {
    reorder = true, columns = { "open", "done" },
    actions = {
      { label = "Delete", destructive = true, run = function() end },
      { label = "Ping", run = function() end },
    } })`);
  document.body.appendChild(el);
  try {
    (
      cardByRef(el, "a").querySelector(
        ".sb-board-card-menu .sb-in-more",
      ) as HTMLElement
    ).click();
    await env.flush();
    const labels = Array.from(
      cardByRef(el, "a").querySelectorAll('.sb-in-menu [role="menuitem"]'),
    ).map((m) => m.textContent);
    expect(labels).toEqual([
      "Ping",
      "Move to done",
      "Move up",
      "Move down",
      "Move to top",
      "Move to bottom",
      "Delete",
    ]);
  } finally {
    el.remove();
  }
  const bad = await renderBoard(
    `widgets.board({ ${card("a", 1000)} }, { actions = { { label = "X", run = function() end, destructive = "yes" } } })`,
  );
  expect(bad.textContent).toBe(
    "widgets.board: an action's destructive must be true or false",
  );
});

test("a card's fields are named for screen readers", async () => {
  env.setSchema("issue", fiveStatusSchema);
  const el = await renderBoard(`widgets.board({
    { tag = "page", tags = { "issue" }, name = "a", ref = "a", status = "open", priority = "low", done = false, note = "hi" } },
    { columns = { "open" }, fields = {
      { attribute = "priority", editable = true, label = "Priority" },
      { attribute = "done", editable = true, label = "Done" },
      { attribute = "note", editable = true, label = "Note" },
    } })`);
  document.body.appendChild(el);
  try {
    const cell = (a: string) =>
      el.querySelector(`.sb-data-cell[data-attribute=${a}]`) as HTMLElement;
    // A plain dropdown is called by its field (a styled one adds its value,
    // checked in the browser)
    expect(
      cell("priority").querySelector("select")!.getAttribute("aria-label"),
    ).toBe("Priority");
    expect(
      cell("done").querySelector("input")!.getAttribute("aria-label"),
    ).toBe("Done");
    // A value that opens an editor says what it is and how
    expect(cell("note").getAttribute("role")).toBe("button");
    expect(cell("note").getAttribute("aria-label")).toBe("Note: hi");
    expect(cell("note").getAttribute("aria-description")).toBe(
      "Press Enter to edit",
    );
    cell("note").click();
    await env.flush();
    expect(
      cell("note").querySelector("textarea")!.getAttribute("aria-label"),
    ).toBe("Note");
    // Not a button while it holds the text field
    expect(cell("note").hasAttribute("role")).toBe(false);
  } finally {
    el.remove();
  }
});
