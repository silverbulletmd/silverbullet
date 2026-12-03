// @vitest-environment happy-dom
import { type ComponentChild, h, render } from "preact";
import { useState } from "preact/hooks";
import { act } from "preact/test-utils";
// The client loads preact/compat, which turns an `onChange` prop on a text
// input into `input`: load it here too, so a field that saves on every
// keystroke fails these tests
import "preact/compat";
import { afterEach, describe, expect, test, vi } from "vitest";
import { EnumValuePopover } from "./enum_editor.tsx";
import {
  addEnumValues,
  enumChip,
  moveEnumValue,
  removeEnumValue,
  renameEnumValue,
  updateEnumValueMeta,
} from "./enum_values.ts";
import { CHIP_CASES, chipCaseCssSupports } from "./enum_chip_cases.ts";
import type { EnumValues } from "../../../config_management/schema_lua.ts";
import { TypeEditor } from "./type_editor.tsx";

const roots: HTMLElement[] = [];

function mount(vnode: ComponentChild): HTMLElement {
  const root = document.createElement("div");
  document.body.append(root);
  roots.push(root);
  void act(() => {
    render(vnode, root);
  });
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    render(null, root);
    root.remove();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("updateEnumValueMeta", () => {
  test("creates values map and trims presentation fields without mutating input", () => {
    const result = updateEnumValueMeta(undefined, "open", {
      icon: "  circle-dot ",
      color: " #3b82f6 ",
      label: " Open ",
    });
    expect(result).toEqual({
      open: { icon: "circle-dot", color: "#3b82f6", label: "Open" },
    });
  });

  test("preserves unknown custom keys like done: true across presentation edits", () => {
    const initial: EnumValues = {
      done: { icon: "circle-check", color: "#16a34a", done: true, weight: 2 },
      open: { color: "#3b82f6" },
    };
    const snapshot = structuredClone(initial);

    const updated = updateEnumValueMeta(initial, "done", {
      icon: null,
      color: "#1f7a43",
    });
    expect(updated).toEqual({
      done: { color: "#1f7a43", done: true, weight: 2 },
      open: { color: "#3b82f6" },
    });
    expect(initial).toEqual(snapshot);

    // Clearing every presentation key still keeps the entry because custom keys remain
    const onlyCustom = updateEnumValueMeta(updated, "done", { color: "" });
    expect(onlyCustom).toEqual({
      done: { done: true, weight: 2 },
      open: { color: "#3b82f6" },
    });
  });

  test("deletes entry when no keys remain and returns undefined when map becomes empty", () => {
    const initial: EnumValues = {
      open: { icon: "circle-dot" },
      done: { color: "#16a34a" },
    };

    const afterOne = updateEnumValueMeta(initial, "open", { icon: null });
    expect(afterOne).toEqual({ done: { color: "#16a34a" } });

    const afterAll = updateEnumValueMeta(afterOne, "done", { color: "" });
    expect(afterAll).toBeUndefined();

    expect(
      updateEnumValueMeta(undefined, "open", { icon: null }),
    ).toBeUndefined();
  });

  test("leaves omitted patch keys untouched", () => {
    const initial: EnumValues = {
      blocked: { icon: "ban", color: "#ef4444", label: "Blocked" },
    };
    expect(
      updateEnumValueMeta(initial, "blocked", { cssClass: "is-blocked" }),
    ).toEqual({
      blocked: {
        icon: "ban",
        color: "#ef4444",
        label: "Blocked",
        cssClass: "is-blocked",
      },
    });
  });
});

describe("enumChip", () => {
  test.each(CHIP_CASES)("$name", ({ meta, classes, color, label }) => {
    vi.stubGlobal("CSS", { supports: chipCaseCssSupports });
    const chip = enumChip("v", meta);
    expect(chip.label).toBe(label ?? "v");
    expect(chip.className.split(" ")).toEqual(classes);
    expect(chip.style?.["--sb-enum-color"]).toBe(color);
    expect(chip.style?.["--sb-enum-color-soft"]).toBe(
      color ? `color-mix(in srgb, ${color} 16%, transparent)` : undefined,
    );
  });

  test("leaves the color out when CSS.supports is unavailable", () => {
    vi.stubGlobal("CSS", undefined);
    expect(enumChip("v", { color: "#c0603a" })).toEqual({
      label: "v",
      icon: undefined,
      className: "sb-in-enum-chip",
    });
  });
});

describe("EnumValuePopover", () => {
  test("renders value, custom metadata indicator, color picker, inputs, and remove action", async () => {
    const anchor = document.createElement("button");
    document.body.append(anchor);
    const onPatch = vi.fn();
    const onRemove = vi.fn();
    const onClose = vi.fn();

    try {
      const root = mount(
        h(EnumValuePopover, {
          value: "done",
          meta: { icon: "circle-check", color: "#16a34a", done: true },
          anchor: () => anchor,
          index: 1,
          total: 2,
          existingValues: ["open", "done"],
          onPatch,
          onRename: vi.fn(),
          onMove: vi.fn(),
          onRemove,
          onClose,
        }),
      );

      expect(
        (root.querySelector('input[aria-label="Value"]') as HTMLInputElement)
          ?.value,
      ).toBe("done");
      expect(
        root.querySelector(".sb-wbd-enum-custom-meta")?.textContent,
      ).toContain("done: true");

      const picker = root.querySelector(
        'input[type="color"][aria-label="Color picker"]',
      ) as HTMLInputElement;
      expect(picker).not.toBeNull();
      expect(picker.value).toBe("#16a34a");

      await act(async () => {
        picker.value = "#d97706";
        picker.dispatchEvent(new Event("input", { bubbles: true }));
        picker.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(onPatch).toHaveBeenCalledWith({ color: "#d97706" });

      const colorControl = root.querySelector(
        ".sb-wbd-enum-color-control",
      ) as HTMLElement;
      await act(async () => {
        (colorControl.querySelector("button") as HTMLButtonElement).click();
      });
      expect(onPatch).toHaveBeenCalledWith({ color: null });

      const labelInput = root.querySelector(
        'input[aria-label="Label"]',
      ) as HTMLInputElement;
      await act(async () => {
        labelInput.focus();
        labelInput.value = "Completed";
        labelInput.dispatchEvent(new Event("input", { bubbles: true }));
        labelInput.blur();
      });
      expect(onPatch).toHaveBeenCalledWith({ label: "Completed" });

      const removeBtn = root.querySelector(
        ".sb-wbd-enum-remove",
      ) as HTMLButtonElement;
      await act(async () => {
        removeBtn.click();
      });
      expect(onRemove).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      anchor.remove();
    }
  });

  test("dismisses on outside mousedown and Escape, but NOT when nested IconPicker is open", async () => {
    const anchor = document.createElement("button");
    document.body.append(anchor);
    const onClose = vi.fn();

    try {
      const root = mount(
        h(EnumValuePopover, {
          value: "open",
          meta: { icon: "circle-dot" },
          anchor: () => anchor,
          index: 0,
          total: 2,
          existingValues: ["open", "done"],
          onPatch: vi.fn(),
          onRename: vi.fn(),
          onMove: vi.fn(),
          onRemove: vi.fn(),
          onClose,
        }),
      );

      // Clicking inside the popover or on anchor does not close
      await act(async () => {
        root
          .querySelector(".sb-wbd-enum-popover")!
          .dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        anchor.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      });
      expect(onClose).not.toHaveBeenCalled();

      // Open nested IconPicker
      await act(async () => {
        (root.querySelector(".sb-wbd-iconbutton") as HTMLButtonElement).click();
      });
      const iconGrid = root.querySelector(".sb-wbd-icongrid") as HTMLElement;
      expect(iconGrid).not.toBeNull();

      // Mousedown inside .sb-wbd-icongrid must NOT close EnumValuePopover
      await act(async () => {
        iconGrid.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      });
      expect(onClose).not.toHaveBeenCalled();

      // Escape while IconPicker is open must NOT close EnumValuePopover
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      });
      expect(onClose).not.toHaveBeenCalled();

      // Escape inside IconPicker search input closes only IconPicker
      const searchInput = iconGrid.querySelector("input") as HTMLInputElement;
      await act(async () => {
        searchInput.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      });
      expect(root.querySelector(".sb-wbd-icongrid")).toBeNull();
      expect(onClose).not.toHaveBeenCalled();

      // Now Escape closes EnumValuePopover
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      // Outside mousedown flushes pending input and closes EnumValuePopover
      onClose.mockClear();
      const onPatch = vi.fn();
      render(
        h(EnumValuePopover, {
          value: "open",
          meta: { icon: "circle-dot" },
          anchor: () => anchor,
          index: 0,
          total: 2,
          existingValues: ["open", "done"],
          onPatch,
          onRename: vi.fn(),
          onMove: vi.fn(),
          onRemove: vi.fn(),
          onClose,
        }),
        root,
      );
      const colorInput = root.querySelector(
        'input[aria-label="Color"]',
      ) as HTMLInputElement;
      await act(async () => {
        colorInput.focus();
        colorInput.value = "teal";
        colorInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(onPatch).not.toHaveBeenCalled();
      await act(async () => {
        document.body.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true }),
        );
      });
      expect(onPatch).toHaveBeenCalledWith({ color: "teal" });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      anchor.remove();
    }
  });
});

describe("TypeEditor enum chips", () => {
  test("opens EnumValuePopover when editable and preserves custom keys on patch", async () => {
    vi.stubGlobal("CSS", { supports: vi.fn(() => true) });
    const onChange = vi.fn();
    const onValue = vi.fn();
    const root = mount(
      h(TypeEditor, {
        schema: {
          type: "string",
          enum: ["open", "done"],
          values: {
            done: {
              icon: "circle-check",
              color: "#16a34a",
              label: "Completed",
              done: true,
            },
          },
        },
        values: [],
        disabled: false,
        onChange,
        onValue,
        onEditLua: vi.fn(),
      }),
    );

    const doneChip = root.querySelector(
      'button[data-enum-value="done"]',
    ) as HTMLButtonElement;
    expect(doneChip.textContent).toBe("Completed");
    expect(doneChip.style.getPropertyValue("--sb-enum-color")).toBe("#16a34a");

    await act(async () => {
      doneChip.click();
    });
    expect(onValue).not.toHaveBeenCalled();
    expect(root.querySelector(".sb-wbd-enum-popover")).not.toBeNull();

    const picker = root.querySelector(
      'input[type="color"][aria-label="Color picker"]',
    ) as HTMLInputElement;
    await act(async () => {
      picker.value = "#3b82f6";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(onChange).toHaveBeenCalledWith({
      type: "string",
      enum: ["open", "done"],
      values: {
        done: {
          icon: "circle-check",
          color: "#3b82f6",
          label: "Completed",
          done: true,
        },
      },
    });
  });

  test("omits values from schema when the last metadata key is cleared", async () => {
    const onChange = vi.fn();
    const root = mount(
      h(TypeEditor, {
        schema: {
          type: "string",
          enum: ["open", "done"],
          values: { done: { color: "#16a34a" } },
        },
        values: [],
        disabled: false,
        onChange,
        onValue: vi.fn(),
        onEditLua: vi.fn(),
      }),
    );

    const doneChip = root.querySelector(
      'button[data-enum-value="done"]',
    ) as HTMLButtonElement;
    await act(async () => {
      doneChip.click();
    });
    const clearBtn = root.querySelector(
      ".sb-wbd-enum-color-control button",
    ) as HTMLButtonElement;
    await act(async () => {
      clearBtn.click();
    });

    expect(onChange).toHaveBeenCalledWith({
      type: "string",
      enum: ["open", "done"],
    });
  });

  test("calls onValue directly when disabled without opening popover", async () => {
    const onValue = vi.fn();
    const root = mount(
      h(TypeEditor, {
        schema: {
          type: "string",
          enum: ["open", "done"],
          values: { done: { color: "#16a34a" } },
        },
        values: [],
        disabled: true,
        onChange: vi.fn(),
        onValue,
        onEditLua: vi.fn(),
      }),
    );

    const doneChip = root.querySelector(
      'button[data-enum-value="done"]',
    ) as HTMLButtonElement;
    await act(async () => {
      doneChip.click();
    });
    expect(onValue).toHaveBeenCalledWith("done");
    expect(root.querySelector(".sb-wbd-enum-popover")).toBeNull();
  });

  test("adds, renames, reorders, and removes enum values directly via chips without a comma input", async () => {
    // Pure list helpers
    expect(addEnumValues(["open"], " review, done , open, ")).toEqual([
      "open",
      "review",
      "done",
    ]);
    expect(
      renameEnumValue(
        ["open", "done"],
        { done: { icon: "check", done: true } },
        "done",
        " shipped ",
      ),
    ).toEqual({
      enum: ["open", "shipped"],
      values: { shipped: { icon: "check", done: true } },
    });
    expect(
      renameEnumValue(["open", "done"], undefined, "done", "open"),
    ).toBeNull();
    expect(moveEnumValue(["a", "b", "c"], "c", 0)).toEqual(["c", "a", "b"]);
    expect(
      removeEnumValue(["open", "done"], { done: { color: "#16a34a" } }, "done"),
    ).toEqual({ enum: ["open"] });

    // TypeEditor renders two-line chip editor with + button and no comma input
    const onChange = vi.fn();
    const root = mount(
      h(TypeEditor, {
        schema: {
          type: "string",
          enum: ["open", "done"],
          values: {
            done: { color: "#16a34a", done: true },
          },
        },
        values: [],
        disabled: false,
        onChange,
        onValue: vi.fn(),
        onEditLua: vi.fn(),
      }),
    );

    expect(root.querySelector('input[aria-label="Allowed values"]')).toBeNull();
    expect(root.querySelector(".sb-wbd-type-enum")).not.toBeNull();

    // Click + and add comma-separated values via Enter
    await act(async () => {
      (
        root.querySelector(
          'button[aria-label="Add value"]',
        ) as HTMLButtonElement
      ).click();
    });
    const addInput = root.querySelector(
      'input[aria-label="New value"]',
    ) as HTMLInputElement;
    expect(addInput).not.toBeNull();
    await act(async () => {
      addInput.value = "review, blocked";
      addInput.dispatchEvent(new Event("input", { bubbles: true }));
      addInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(onChange).toHaveBeenLastCalledWith({
      type: "string",
      enum: ["open", "done", "review", "blocked"],
      values: { done: { color: "#16a34a", done: true } },
    });

    // Open "done" chip popover, move left, rename, and remove
    const doneChip = root.querySelector(
      'button[data-enum-value="done"]',
    ) as HTMLButtonElement;
    await act(async () => {
      doneChip.click();
    });
    await act(async () => {
      (
        root.querySelector(
          'button[aria-label="Move left"]',
        ) as HTMLButtonElement
      ).click();
    });
    expect(onChange).toHaveBeenLastCalledWith({
      type: "string",
      enum: ["done", "open"],
      values: { done: { color: "#16a34a", done: true } },
    });

    const valueInput = root.querySelector(
      'input[aria-label="Value"]',
    ) as HTMLInputElement;
    await act(async () => {
      valueInput.focus();
      valueInput.value = "shipped";
      valueInput.dispatchEvent(new Event("input", { bubbles: true }));
      valueInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(onChange).toHaveBeenLastCalledWith({
      type: "string",
      enum: ["open", "shipped"],
      values: { shipped: { color: "#16a34a", done: true } },
    });

    // Reopen on "done" (since test uses static prop) and remove it
    await act(async () => {
      doneChip.click();
    });
    await act(async () => {
      (root.querySelector(".sb-wbd-enum-remove") as HTMLButtonElement).click();
    });
    expect(onChange).toHaveBeenLastCalledWith({
      type: "string",
      enum: ["open"],
    });
  });

  test("keeps the popover on a renamed value's chip", async () => {
    function Stateful() {
      const [schema, setSchema] = useState<Record<string, unknown>>({
        type: "string",
        enum: ["open", "done"],
      });
      return h(TypeEditor, {
        schema,
        values: [],
        disabled: false,
        onChange: setSchema,
        onValue: vi.fn(),
        onEditLua: vi.fn(),
      });
    }
    const root = mount(h(Stateful, {}));
    await act(async () => {
      (
        root.querySelector(
          'button[data-enum-value="done"]',
        ) as HTMLButtonElement
      ).click();
    });
    const valueInput = root.querySelector(
      'input[aria-label="Value"]',
    ) as HTMLInputElement;
    await act(async () => {
      valueInput.focus();
      valueInput.value = "shipped";
      valueInput.dispatchEvent(new Event("input", { bubbles: true }));
      valueInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    const shipped = root.querySelector(
      'button[data-enum-value="shipped"]',
    ) as HTMLButtonElement;
    expect(shipped.getAttribute("aria-expanded")).toBe("true");
    expect(
      (root.querySelector('input[aria-label="Value"]') as HTMLInputElement)
        .value,
    ).toBe("shipped");
  });

  test("shows a named color in the color picker", async () => {
    // happy-dom doesn't compute named colors; a browser gives rgb()
    vi.spyOn(window, "getComputedStyle").mockReturnValue({
      color: "rgb(0, 128, 128)",
    } as CSSStyleDeclaration);
    const root = mount(
      h(EnumValuePopover, {
        value: "open",
        meta: { color: "teal" },
        anchor: () => undefined,
        index: 0,
        total: 1,
        existingValues: ["open"],
        onPatch: vi.fn(),
        onRename: vi.fn(),
        onMove: vi.fn(),
        onRemove: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    const picker = root.querySelector(
      'input[type="color"][aria-label="Color picker"]',
    ) as HTMLInputElement;
    expect(picker.value).toBe("#008080");
  });

  test("edits Mention in inbox checkbox on identities rows and indicates custom callbacks", async () => {
    const onChange = vi.fn();
    const identitiesBase = {
      anyOf: [
        { type: "array", items: { type: "string", format: "identity" } },
        { type: "string", format: "identities" },
      ],
    };

    const root = mount(
      h(TypeEditor, {
        schema: identitiesBase,
        values: [],
        disabled: false,
        onChange,
        onValue: vi.fn(),
        onEditLua: vi.fn(),
      }),
    );

    const checkbox = root.querySelector(
      'input[aria-label="Mention in inbox"]',
    ) as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    expect(checkbox.checked).toBe(false);

    // Check Mention in inbox -> mention: true
    await act(async () => {
      checkbox.checked = true;
      checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onChange).toHaveBeenLastCalledWith({
      ...identitiesBase,
      mention: true,
    });

    // Callback-backed mention shows checked + (custom callback), unchecking clears it
    const rootWithCb = mount(
      h(TypeEditor, {
        schema: { ...identitiesBase, mention: () => true },
        values: [],
        disabled: false,
        onChange,
        onValue: vi.fn(),
        onEditLua: vi.fn(),
      }),
    );
    expect(rootWithCb.textContent).toContain("(custom callback)");
    const checkedBox = rootWithCb.querySelector(
      'input[aria-label="Mention in inbox"]',
    ) as HTMLInputElement;
    expect(checkedBox.checked).toBe(true);
    await act(async () => {
      checkedBox.checked = false;
      checkedBox.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onChange).toHaveBeenLastCalledWith(identitiesBase);
  });
});
