/**
 * The chip rules both renderers of enum values follow: the Workbench's
 * `enumChip` and `Library/Std/Widgets/Inputs/Scalar`'s `enumChipNode`.
 * Their tests run these same cases, so the two can't drift apart.
 */

/**
 * The `CSS.supports` the cases run against: it accepts anything but "bogus",
 * so unsafe characters are refused by the chip's own check, not the browser
 */
export function chipCaseCssSupports(prop: string, value?: string): boolean {
  return prop === "color" && typeof value === "string" && value !== "bogus";
}

export type ChipCase = {
  name: string;
  meta: Record<string, unknown>;
  /** The chip's classes, in order */
  classes: string[];
  /** `--sb-enum-color`, when the chip gets one */
  color?: string;
  /** The label shown for the value `"v"`, when it isn't `"v"` */
  label?: string;
};

const BASE = "sb-in-enum-chip";

export const CHIP_CASES: ChipCase[] = [
  { name: "no metadata", meta: {}, classes: [BASE] },
  {
    name: "a valid color, trimmed",
    meta: { color: " #c0603a " },
    classes: [BASE],
    color: "#c0603a",
  },
  { name: "a color CSS refuses", meta: { color: "bogus" }, classes: [BASE] },
  ...["red; background: url(evil)", "red}", "<b>", "re\\d", "{red"].map(
    (color) => ({
      name: `an unsafe color ${JSON.stringify(color)}`,
      meta: { color },
      classes: [BASE],
    }),
  ),
  { name: "an empty color", meta: { color: "  " }, classes: [BASE] },
  {
    name: "a class string split on whitespace and commas",
    meta: { cssClass: "a-b, c_d  e!f <script> g.h,i" },
    classes: [BASE, "a-b", "c_d", "i"],
  },
  {
    name: "a class list, each item split too",
    meta: { cssClass: ["ok-1", "two three", "x,y", "bad;tok", 42] },
    classes: [BASE, "ok-1", "two", "three", "x", "y"],
  },
  {
    name: "a class that is no string",
    meta: { cssClass: 42 },
    classes: [BASE],
  },

  { name: "a label", meta: { label: "Done" }, classes: [BASE], label: "Done" },
  { name: "a blank label", meta: { label: "  " }, classes: [BASE] },
];
