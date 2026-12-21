import { expect, test } from "vitest";
import {
  chromeSandboxLabel,
  runtimeApiUnavailableReason,
} from "./runtime_availability.ts";

test("an available runtime has nothing to explain", () => {
  expect(runtimeApiUnavailableReason({ status: "available" })).toBeNull();
});

test("an unknown availability leaves the checkbox usable", () => {
  // `null` is what a failed fetch leaves behind. Locking the setting because
  // one request blipped would be worse than letting the admin try.
  expect(runtimeApiUnavailableReason(null)).toBeNull();
});

test("a pool failure surfaces the server's own message", () => {
  expect(
    runtimeApiUnavailableReason({ status: "failed", message: "boom" }),
  ).toBe("Unavailable: boom");
});

test("the Chrome sandbox line names why Chrome runs without it", () => {
  expect(chromeSandboxLabel({ status: "sandboxed" })).toBe("Chrome: sandboxed");
  expect(
    chromeSandboxLabel({
      status: "unsandboxed",
      reason: "Chrome runs as root",
    }),
  ).toBe("Chrome: not sandboxed: Chrome runs as root");
  // Not known yet, or no Chrome runtime: no line.
  expect(chromeSandboxLabel(null)).toBeNull();
  expect(chromeSandboxLabel(undefined)).toBeNull();
});
