// @vitest-environment happy-dom
import { expect, test } from "vitest";
import { hideBootIndicator } from "./boot_indicator.ts";

test("hiding the boot indicator also drops its stylesheet", () => {
  document.head.innerHTML = '<style id="sb-boot-indicator-style"></style>';
  document.body.innerHTML = '<div id="sb-boot-indicator"></div>';
  hideBootIndicator();
  expect(document.getElementById("sb-boot-indicator")).toBeNull();
  expect(document.getElementById("sb-boot-indicator-style")).toBeNull();
});
