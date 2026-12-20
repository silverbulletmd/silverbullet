// @vitest-environment happy-dom
import { expect, test, vi } from "vitest";
import { CheckboxWidget } from "./task.ts";

function render() {
  const onClick = vi.fn();
  const wrap = new CheckboxWidget(false, false, 5, onClick, () => null).toDOM();
  const input = wrap.querySelector("input")!;
  return { onClick, wrap, input };
}

function click(target: Element, button = 0) {
  target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button }));
  target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button }));
}

test("clicking the checkbox toggles the task", () => {
  const { onClick, input } = render();
  click(input);
  expect(onClick).toHaveBeenCalledExactlyOnceWith(5);
});

test("clicking next to the checkbox, inside its pointer area, toggles the task", () => {
  const { onClick, wrap } = render();
  click(wrap);
  expect(onClick).toHaveBeenCalledExactlyOnceWith(5);
});

test("releasing a selection drag or a right-click over it does not toggle", () => {
  const { onClick, wrap } = render();
  wrap.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  click(wrap, 2);
  expect(onClick).not.toHaveBeenCalled();
});

test("tapping next to the checkbox toggles the task, swiping does not", () => {
  const { onClick, wrap } = render();
  wrap.dispatchEvent(new Event("touchend", { bubbles: true }));
  expect(onClick).toHaveBeenCalledExactlyOnceWith(5);
  wrap.dispatchEvent(new Event("touchmove", { bubbles: true }));
  wrap.dispatchEvent(new Event("touchend", { bubbles: true }));
  expect(onClick).toHaveBeenCalledOnce();
});
