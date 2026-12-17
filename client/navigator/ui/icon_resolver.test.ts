// @vitest-environment happy-dom
import { expect, test } from "vitest";
import { useFullIcons } from "../../../plug-api/ui/icons/test_icons.ts";
import { IconResolver } from "./icon_resolver.ts";

test("row icons resolve Feather-era names through Lucide", async () => {
  useFullIcons();
  const resolver = new IconResolver();
  await resolver.resolveIcons(["check-square"]);
  expect(
    resolver
      .iconNode("check-square")
      ?.classList.contains("lucide-square-check-big"),
  ).toBe(true);
});
