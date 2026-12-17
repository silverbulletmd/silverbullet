// @vitest-environment happy-dom
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, expect, test } from "vitest";
import { wikiLink } from "../lib/wiki_link.ts";
import { evalStatement } from "../space_lua/compiler/compile.ts";
import { parseBlock } from "../space_lua/parse.ts";
import {
  jsToLuaValue,
  LuaEnv,
  LuaStackFrame,
  luaValueToJS,
} from "../space_lua/runtime.ts";
import { luaBuildStandardEnv } from "../space_lua/stdlib.ts";
import { extractSpaceLuaFromPageText } from "../space_lua_blocks_test_util.ts";
import {
  CHIP_CASES,
  chipCaseCssSupports,
} from "../workbench/data/schema/enum_chip_cases.ts";

const env = new LuaEnv(luaBuildStandardEnv());
const iconSvgCalls: string[] = [];
// When set, icon.svg answers with a Promise, as the real syscall does
let asyncIcons = false;
const mockIcons: Record<string, string> = {
  calendar:
    '<svg class="lucide lucide-calendar" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="18" rx="2"/></svg>',
  "chevron-down":
    '<svg class="lucide lucide-chevron-down" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>',
  "circle-check":
    '<svg class="lucide lucide-circle-check" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>',
  clock:
    '<svg class="lucide lucide-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>',
  "circle-dot":
    '<svg class="lucide lucide-circle-dot" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>',
  flame:
    '<svg class="lucide lucide-flame" viewBox="0 0 24 24"><path d="M12 2z"/></svg>',
  lock: '<svg class="lucide lucide-lock" viewBox="0 0 24 24"><rect x="3" y="11" width="18" height="11" rx="2"/></svg>',
  "triangle-alert":
    '<svg class="lucide lucide-triangle-alert" viewBox="0 0 24 24"><path d="M12 2L2 22h20z"/></svg>',
};

async function libraryCode(libPath: string) {
  const source = await readFile(
    path.resolve(`libraries/Library/${libPath}.md`),
    "utf8",
  );
  return extractSpaceLuaFromPageText(source);
}

async function inputLibrary() {
  const names = await readdir(
    path.resolve("libraries/Library/Std/Widgets/Inputs"),
  );
  const scripts = await Promise.all(
    names
      .filter((name) => name.endsWith(".md"))
      .map(async (name) => {
        const code = await libraryCode(
          `Std/Widgets/Inputs/${name.slice(0, -3)}`,
        );
        const priority = Number(code.match(/-- priority: (\d+)/)?.[1] ?? 0);
        return { name, code, priority };
      }),
  );
  return scripts
    .sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name))
    .map(({ code }) => code);
}

async function lua(code: string) {
  const block = parseBlock(code);
  const frame = LuaStackFrame.createWithGlobalEnv(env, block.ctx);
  try {
    await evalStatement(block, new LuaEnv(env), frame);
  } catch (e: any) {
    throw new Error(String(e?.message ?? e));
  }
  return luaValueToJS(env.get("out"), frame);
}

async function luaRaw(code: string) {
  const block = parseBlock(code);
  const frame = LuaStackFrame.createWithGlobalEnv(env, block.ctx);
  try {
    await evalStatement(block, new LuaEnv(env), frame);
  } catch (e: any) {
    throw new Error(String(e?.message ?? e));
  }
  return env.get("out");
}

beforeAll(async () => {
  const validColorRe =
    /^(#[0-9a-fA-F]{3,8}|(rgb|rgba|hsl|hsla|oklch|oklab|lch|lab)\([^;{}]+\)|rebeccapurple|red|blue|green|orange|purple|teal|gray|black|white|transparent|currentColor)$/;
  Object.defineProperty(window, "CSS", {
    configurable: true,
    value: {
      supports: (prop: string, val: string) =>
        prop === "color" &&
        typeof val === "string" &&
        validColorRe.test(val.trim()),
    },
  });
  env.set(
    "jsonschema",
    jsToLuaValue({
      validateObject: () => undefined,
    }),
  );
  env.set(
    "markdown",
    jsToLuaValue({
      link: (target: unknown, alias?: string) =>
        wikiLink(luaValueToJS(target, LuaStackFrame.lostFrame), alias),
    }),
  );
  env.set(
    "icon",
    jsToLuaValue({
      svg: (name: unknown) => {
        const s = String(name ?? "");
        iconSvgCalls.push(s);
        const svg = mockIcons[s] ?? null;
        return asyncIcons ? Promise.resolve(svg) : svg;
      },
    }),
  );
  await lua(await libraryCode("Std/APIs/DOM"));
  await lua(await libraryCode("Std/APIs/Widget"));
  await lua(await libraryCode("Std/APIs/Schema"));
  // Date.md also defines slash commands, which these tests don't need
  await lua("slashCommand = slashCommand or { define = function() end }");
  await lua(await libraryCode("Std/APIs/Date"));
  await lua(`
    store = { tags = {} }
    config = {
      get = function(path, default)
        local v = store
        for _, k in ipairs(path) do
          if type(v) ~= "table" then return default end
          v = v[k]
        end
        if v == nil then return default end
        return v
      end,
    }
    tag = {
      define = function(spec)
        local existing = store.tags[spec.name] or {}
        for k, v in pairs(spec) do existing[k] = v end
        store.tags[spec.name] = existing
      end,
    }
  `);
  await lua(await libraryCode("Std/Infrastructure/Root Tags"));
  await lua("widgets = widgets or {}");
  for (const code of await inputLibrary()) await lua(code);
  await lua(await libraryCode("Std/Widgets/Object Form"));
});

test("schema.enum supports plain, rich, and mixed forms in live Space Lua", async () => {
  expect(
    await lua(`
      out = {
        plain = schema.enum { "open", "done" },
        rich = schema.enum {
          { value = "open", icon = "circle-dot", color = "#3b82f6" },
          { value = "done", icon = "circle-check", color = "#16a34a", done = true },
        },
        mixed = schema.enum {
          "backlog",
          { value = "done", icon = "circle-check", color = "#16a34a" },
        },
      }
    `),
  ).toEqual({
    plain: { type: "string", enum: ["open", "done"] },
    rich: {
      type: "string",
      enum: ["open", "done"],
      values: {
        open: { icon: "circle-dot", color: "#3b82f6" },
        done: { icon: "circle-check", color: "#16a34a", done: true },
      },
    },
    mixed: {
      type: "string",
      enum: ["backlog", "done"],
      values: {
        done: { icon: "circle-check", color: "#16a34a" },
      },
    },
  });
});

test("widgets.enumChip returns an inline widget usable in fragment concatenation", async () => {
  const widget = await luaRaw(`
    out = widgets.enumChip("done", { icon = "circle-check", color = "#16a34a" })
  `);
  expect(widget.rawGet("_isWidget")).toBe(true);
  const el = widget.rawGet("html") as HTMLElement;
  expect(el.tagName).toBe("SPAN");
  expect(el.classList.contains("sb-in-enum-chip")).toBe(true);
  expect(el.style.getPropertyValue("--sb-enum-color")).toBe("#16a34a");
  expect(el.style.getPropertyValue("--sb-enum-color-soft")).toBe(
    "color-mix(in srgb, #16a34a 16%, transparent)",
  );
  expect(el.getAttribute("data-enum-value")).toBe("done");
  expect(el.textContent).toBe("done");

  const iconWrap = el.querySelector(".sb-in-enum-icon");
  expect(iconWrap).not.toBeNull();
  expect(iconWrap?.getAttribute("aria-hidden")).toBe("true");
  expect(iconWrap?.querySelector("svg.lucide-circle-check")).not.toBeNull();

  // Fragment concatenation: "* " .. widgets.enumChip(...)
  const frag = await luaRaw(`
    out = "* " .. widgets.enumChip("done", { color = "#16a34a" })
  `);
  expect(frag.rawGet("_isWidget")).toBe(true);
  const parts = frag.rawGet("parts");
  expect(parts.rawGet(1)).toBe("* ");
  expect(parts.rawGet(2).rawGet("_isWidget")).toBe(true);
});

test("widgets.enumChip validates color via CSS.supports, sanitizes cssClass, escapes label, and supports onClick", async () => {
  const customWidget = await luaRaw(`
    out = widgets.enumChip("urgent", {
      color = "#e11d48",
      cssClass = "pill-urgent good_1 bad!token <script>",
      label = "<b>Urgent</b>",
    })
  `);
  const customEl = customWidget.rawGet("html") as HTMLElement;
  expect(customEl.style.getPropertyValue("--sb-enum-color")).toBe("#e11d48");
  expect(customEl.style.getPropertyValue("--sb-enum-color-soft")).toBe(
    "color-mix(in srgb, #e11d48 16%, transparent)",
  );
  expect(customEl.classList.contains("pill-urgent")).toBe(true);
  expect(customEl.classList.contains("good_1")).toBe(true);
  expect(customEl.classList.contains("bad!token")).toBe(false);
  expect(customEl.classList.contains("<script>")).toBe(false);
  // Hostile label rendered via dom.text, never parsed as HTML
  expect(customEl.querySelector("b")).toBeNull();
  expect(customEl.textContent).toBe("<b>Urgent</b>");

  // Interactive onClick sets role="button", tabindex="0", handles click & Enter/Space
  const interactive = await luaRaw(`
    chipClicks = 0
    out = widgets.enumChip("active", { color = "#3b82f6" }, {
      title = "Filter active",
      onClick = function() chipClicks = chipClicks + 1 end,
    })
  `);
  const btnEl = interactive.rawGet("html") as HTMLElement;
  expect(btnEl.getAttribute("role")).toBe("button");
  expect(btnEl.getAttribute("tabindex")).toBe("0");
  expect(btnEl.getAttribute("title")).toBe("Filter active");
  btnEl.click();
  btnEl.dispatchEvent(
    new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
  );
  btnEl.dispatchEvent(
    new window.KeyboardEvent("keydown", { key: " ", bubbles: true }),
  );
  expect(await lua("out = chipClicks")).toBe(3);

  // nil value renders empty string
  const nilWidget = await luaRaw(`out = widgets.enumChip(nil)`);
  const nilEl = nilWidget.rawGet("html") as HTMLElement;
  expect(nilEl.getAttribute("data-enum-value")).toBe("");
  expect(nilEl.textContent).toBe("");
});

test.each(CHIP_CASES)(
  "widgets.enumChip: $name",
  async ({ meta, classes, color, label }) => {
    const original = Object.getOwnPropertyDescriptor(window, "CSS");
    Object.defineProperty(window, "CSS", {
      configurable: true,
      value: { supports: chipCaseCssSupports },
    });
    try {
      env.set("caseMeta", jsToLuaValue(meta));
      const chip = await luaRaw(`out = widgets.enumChip("v", caseMeta)`);
      const el = chip.rawGet("html") as HTMLElement;
      expect(el.getAttribute("class")?.split(" ")).toEqual(classes);
      expect(el.style.getPropertyValue("--sb-enum-color")).toBe(color ?? "");
      expect(el.querySelector(".sb-in-enum-label")?.textContent).toBe(
        label ?? "v",
      );
    } finally {
      Object.defineProperty(window, "CSS", original!);
    }
  },
);

test("widgets.selectInput keeps native select for unstyled enums and renders styled dropdown when presentation metadata exists", async () => {
  // Unstyled enum (including domain-only metadata without presentation fields) stays native <select>
  const plainSelect = (await luaRaw(`
    out = widgets.selectInput {
      options = { "open", "done" },
      value = "open",
      values = { done = { done = true } },
      onChange = function() end,
    }
  `)) as HTMLElement;
  expect(plainSelect.tagName).toBe("SELECT");
  expect(plainSelect.classList.contains("sb-in-select")).toBe(true);

  const plainReadOnly = (await luaRaw(`
    out = widgets.selectInput {
      options = { "open", "done" },
      value = "open",
      readOnly = true,
    }
  `)) as HTMLElement;
  expect(plainReadOnly.classList.contains("sb-in-plain")).toBe(true);
  expect(plainReadOnly.textContent).toBe("open");

  // A label alone is presentation metadata
  const labelOnly = (await luaRaw(`
    out = widgets.selectInput {
      options = { "open", "done" },
      value = "open",
      values = { done = { label = "Done" } },
      readOnly = true,
    }
  `)) as HTMLElement;
  expect(labelOnly.classList.contains("sb-in-enum-chip")).toBe(true);

  // Styled enum: resolves icons via icon.svg, opens popover, picks & clears
  const flush = () => new Promise((r) => setTimeout(r, 0));
  iconSvgCalls.length = 0;
  const styled = (await luaRaw(`
    pickedValues = {}
    out = widgets.selectInput {
      options = { "todo", "doing", "done" },
      value = "todo",
      values = {
        todo = { icon = "circle-dot", color = "#64748b", label = "To do" },
        doing = { icon = "flame", color = "#d97706" },
        done = { icon = "circle-check", color = "#16a34a" },
      },
      onChange = function(v) table.insert(pickedValues, v == nil and "__nil__" or v) end,
    }
  `)) as HTMLElement;

  document.body.appendChild(styled);
  try {
    expect(styled.classList.contains("sb-in-select-styled")).toBe(true);
    expect(iconSvgCalls).toContain("chevron-down");
    expect(iconSvgCalls).toContain("circle-dot");
    expect(
      styled.querySelector(".sb-in-select-chevron svg.lucide-chevron-down"),
    ).not.toBeNull();

    const trigger = styled.querySelector(
      ".sb-in-select-trigger",
    ) as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(trigger.type).toBe("button");
    expect(trigger.getAttribute("aria-haspopup")).toBe("listbox");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.querySelector(".sb-in-enum-chip")?.textContent).toBe(
      "To do",
    );

    const dropdown = styled.querySelector(".sb-in-dropdown") as HTMLElement;
    expect(dropdown.hidden).toBe(true);

    // Click trigger to open dropdown
    trigger.click();
    await flush();
    expect(dropdown.hidden).toBe(false);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    const options = Array.from(
      dropdown.querySelectorAll(".sb-in-option"),
    ) as HTMLButtonElement[];
    expect(options.length).toBe(4); // "—" clear + 3 options
    expect(options[0].textContent).toBe("—");
    expect(options[1].querySelector(".sb-in-enum-chip")?.textContent).toBe(
      "To do",
    );
    expect(
      (
        options[2].querySelector(".sb-in-enum-chip") as HTMLElement | null
      )?.style.getPropertyValue("--sb-enum-color"),
    ).toBe("#d97706");
    expect(options[2].querySelector("svg.lucide-flame")).not.toBeNull();

    // Pick "doing"
    options[2].click();
    await flush();
    expect(dropdown.hidden).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(
      trigger
        .querySelector(".sb-in-enum-chip")
        ?.getAttribute("data-enum-value"),
    ).toBe("doing");

    // Reopen and pick "—" to clear
    trigger.click();
    await flush();
    expect(dropdown.hidden).toBe(false);
    const clearBtn = dropdown.querySelector(
      ".sb-in-option",
    ) as HTMLButtonElement;
    clearBtn.click();
    await flush();
    expect(dropdown.hidden).toBe(true);
    expect(trigger.querySelector(".sb-in-enum-chip")).toBeNull();
    expect(trigger.textContent).toContain("—");

    // Keyboard open with ArrowDown, move down to "todo" and pick with Enter
    trigger.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    await flush();
    expect(dropdown.hidden).toBe(false);
    trigger.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    await flush();
    trigger.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flush();
    expect(dropdown.hidden).toBe(true);
    expect(
      trigger
        .querySelector(".sb-in-enum-chip")
        ?.getAttribute("data-enum-value"),
    ).toBe("todo");

    expect(await lua("out = pickedValues")).toEqual([
      "doing",
      "__nil__",
      "todo",
    ]);

    // Escape and outside mousedown close an open dropdown
    trigger.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flush();
    expect(dropdown.hidden).toBe(false);
    trigger.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await flush();
    expect(dropdown.hidden).toBe(true);

    trigger.click();
    await flush();
    expect(dropdown.hidden).toBe(false);
    document.body.dispatchEvent(
      new window.MouseEvent("mousedown", { bubbles: true }),
    );
    await flush();
    expect(dropdown.hidden).toBe(true);
  } finally {
    styled.remove();
  }

  // Styled + readOnly returns raw .sb-in-enum-chip element with writable .title
  const roChip = (await luaRaw(`
    out = widgets.selectInput {
      options = { "open", "done" },
      value = "done",
      values = { done = { icon = "circle-check", color = "#16a34a", label = "Done" } },
      readOnly = true,
    }
  `)) as HTMLElement;
  expect(roChip.classList.contains("sb-in-enum-chip")).toBe(true);
  expect(roChip.style.getPropertyValue("--sb-enum-color")).toBe("#16a34a");
  expect(roChip.textContent).toBe("Done");
  roChip.title = "Task status";
  expect(roChip.getAttribute("title")).toBe("Task status");

  // Styled + readOnly with nil value returns plain("")
  const roEmpty = (await luaRaw(`
    out = widgets.selectInput {
      options = { "open", "done" },
      value = nil,
      values = { done = { color = "#16a34a" } },
      readOnly = true,
    }
  `)) as HTMLElement;
  expect(roEmpty.classList.contains("sb-in-plain")).toBe(true);
  expect(roEmpty.textContent).toBe("");
});

test("schemaInput and Object Form unwrap nullable styled enum schemas and preserve description tooltip", async () => {
  // schemaInput with schema.nullable(schema.enum { ... }) and outer values
  const node = (await luaRaw(`
    local s = schema.nullable(schema.enum {
      { value = "draft", icon = "clock", color = "#64748b" },
      { value = "published", icon = "circle-check", color = "#16a34a" },
    })
    s.description = "Publication state"
    out = widgets.schemaInput(s, { value = "published", onChange = function() end })
  `)) as HTMLElement;
  expect(node.classList.contains("sb-in-select-styled")).toBe(true);
  expect(node.title).toBe("Publication state");
  const pubChip = node.querySelector(".sb-in-enum-chip") as HTMLElement | null;
  expect(pubChip?.textContent).toBe("published");
  expect(pubChip?.style.getPropertyValue("--sb-enum-color")).toBe("#16a34a");

  // Outer values on anyOf preserved by unwrap
  const unwrapped = await lua(`
    local s = {
      anyOf = { { type = "string", enum = { "a", "b" } }, { type = "null" } },
      values = { a = { color = "#8b5cf6" } },
    }
    out = widgets.inputSchema.unwrap(s)
  `);
  expect(unwrapped.values).toEqual({ a: { color: "#8b5cf6" } });

  // Full Object Form render with nullable styled enum property
  const formWidget = await luaRaw(`
    tag.define {
      name = "article",
      schema = {
        type = "object",
        properties = {
          state = schema.nullable(schema.enum {
            { value = "draft", icon = "clock", color = "#64748b" },
            { value = "published", icon = "circle-check", color = "#16a34a" },
          }),
        },
      },
    }
    out = objectForm.render(
      { name = "Blog/Post", tags = { "article" }, state = "published" },
      {
        kind = "page",
        values = { tags = { "article" }, state = "published" },
        types = { tags = "array", state = "string" },
        keys = { "tags", "state" },
        readOnly = false,
        set = function() end,
        remove = function() end,
      }
    )
  `);
  const formEl = formWidget.rawGet("html") as HTMLElement;
  const stateRow = formEl.querySelector('[data-key="state"]') as HTMLElement;
  expect(stateRow).not.toBeNull();
  expect(stateRow.querySelector(".sb-in-select-styled")).not.toBeNull();
  const stateChip = stateRow.querySelector(
    ".sb-in-enum-chip",
  ) as HTMLElement | null;
  expect(stateChip?.textContent).toBe("published");
  expect(stateChip?.style.getPropertyValue("--sb-enum-color")).toBe("#16a34a");
});

test("widgets.selectInput preserves legacy unknown values on Enter, clears explicitly, and handles re-open cleanly", async () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));

  // Non-string or empty meta.label falls back to raw value
  const nonStringLabel = await luaRaw(`
    out = widgets.enumChip("open", { label = 123, color = "#3b82f6" })
  `);
  expect((nonStringLabel.rawGet("html") as HTMLElement).textContent).toBe(
    "open",
  );

  const styled = (await luaRaw(`
    legacyChanges = {}
    out = widgets.selectInput {
      options = { "open", "done" },
      value = "archived",
      values = {
        open = { color = "#3b82f6" },
        done = { icon = "circle-check", color = "#16a34a" },
      },
      onChange = function(v) table.insert(legacyChanges, v == nil and "__nil__" or v) end,
    }
  `)) as HTMLElement;

  document.body.appendChild(styled);
  try {
    const trigger = styled.querySelector(
      ".sb-in-select-trigger",
    ) as HTMLButtonElement;
    const dropdown = styled.querySelector(".sb-in-dropdown") as HTMLElement;

    expect(
      trigger
        .querySelector(".sb-in-enum-chip")
        ?.getAttribute("data-enum-value"),
    ).toBe("archived");

    // Open dropdown: unknown legacy value leaves no item preselected
    trigger.click();
    await flush();
    expect(dropdown.hidden).toBe(false);
    expect(dropdown.querySelectorAll(".sb-in-selected").length).toBe(0);

    // Pressing Enter with nothing selected must prevent native button click and NOT clear the legacy value
    const enterEvent = new window.KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    trigger.dispatchEvent(enterEvent);
    await flush();
    expect(enterEvent.defaultPrevented).toBe(true);
    expect(dropdown.hidden).toBe(false);
    expect(await lua("out = #legacyChanges")).toBe(0);
    expect(
      trigger
        .querySelector(".sb-in-enum-chip")
        ?.getAttribute("data-enum-value"),
    ).toBe("archived");

    // ArrowDown moves to "—" (clear) and Enter clears to nil
    trigger.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    await flush();
    trigger.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flush();
    expect(dropdown.hidden).toBe(true);
    expect(trigger.querySelector(".sb-in-enum-chip")).toBeNull();
    expect(await lua("out = legacyChanges")).toEqual(["__nil__"]);

    // Two ArrowDowns, each its own task as a browser delivers them: the
    // first reopens with "—" preselected (the value was cleared), the second
    // moves the selection to the next option. The outside click below checks
    // that reopening left one listener, not two.
    trigger.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    await flush();
    expect(dropdown.hidden).toBe(false);
    const options = Array.from(
      dropdown.querySelectorAll(".sb-in-option"),
    ) as HTMLButtonElement[];
    expect(options[0].classList.contains("sb-in-selected")).toBe(true);
    trigger.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    await flush();
    expect(dropdown.hidden).toBe(false);
    expect(options[0].classList.contains("sb-in-selected")).toBe(false);
    expect(options[1].classList.contains("sb-in-selected")).toBe(true);

    // Outside mousedown dismisses cleanly
    document.body.dispatchEvent(
      new window.MouseEvent("mousedown", { bubbles: true }),
    );
    await flush();
    expect(dropdown.hidden).toBe(true);
  } finally {
    styled.remove();
  }
});

test("widgets.selectInput ignores a second key while opening waits on icon lookups", async () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const styled = (await luaRaw(`
    out = widgets.selectInput {
      options = { "open", "done" },
      value = "open",
      values = {
        open = { icon = "clock", color = "#3b82f6" },
        done = { icon = "lock", color = "#16a34a" },
      },
      onChange = function() end,
    }
  `)) as HTMLElement;
  document.body.appendChild(styled);
  asyncIcons = true;
  try {
    const trigger = styled.querySelector(
      ".sb-in-select-trigger",
    ) as HTMLButtonElement;
    const dropdown = styled.querySelector(".sb-in-dropdown") as HTMLElement;
    // Both keys in one task: rendering the options awaits icon.svg, so the
    // second arrives while open() is still waiting and must be ignored
    // rather than open a second time or move the selection
    trigger.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    trigger.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    await flush();
    expect(dropdown.hidden).toBe(false);
    const options = Array.from(
      dropdown.querySelectorAll(".sb-in-option"),
    ) as HTMLButtonElement[];
    expect(options).toHaveLength(3);
    // "open" (the current value) stays preselected
    expect(options.map((o) => o.classList.contains("sb-in-selected"))).toEqual([
      false,
      true,
      false,
    ]);

    // One outside listener: a single mousedown closes it
    document.body.dispatchEvent(
      new window.MouseEvent("mousedown", { bubbles: true }),
    );
    await flush();
    expect(dropdown.hidden).toBe(true);
  } finally {
    asyncIcons = false;
    styled.remove();
  }
});

test("schema.property reads a tag property schema and unwraps nullable", async () => {
  const result = await lua(`
    tag.define {
      name = "ticket",
      schema = {
        type = "object",
        properties = {
          status = schema.nullable(schema.enum {
            { value = "open", color = "#3b82f6" },
            { value = "done", color = "#16a34a", done = true },
          }),
          title = schema.string(),
        },
      },
    }
    out = {
      status = schema.property("ticket", "status"),
      title = schema.property("ticket", "title"),
      missingProp = schema.property("ticket", "nope"),
      missingTag = schema.property("unknownTag", "status"),
    }
  `);
  expect(result).toEqual({
    status: {
      type: "string",
      enum: ["open", "done"],
      values: {
        open: { color: "#3b82f6" },
        done: { color: "#16a34a", done: true },
      },
    },
    title: { type: "string" },
  });
});
