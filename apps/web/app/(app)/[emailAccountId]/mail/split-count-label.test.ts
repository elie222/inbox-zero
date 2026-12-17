import { describe, expect, it } from "vitest";
import { SPLIT_COUNT_CAP, splitCountLabel } from "./split-count-label";

describe("splitCountLabel", () => {
  it.each([
    [undefined, null],
    [0, null],
    [-3, null],
    [Number.NaN, null],
    [Number.POSITIVE_INFINITY, null],
  ])("shows nothing for %s", (count, expected) => {
    expect(splitCountLabel(count)).toBe(expected);
  });

  it.each([
    [1, "1"],
    [42, "42"],
    [999, "999"],
  ])("shows %s as %s", (count, expected) => {
    expect(splitCountLabel(count)).toBe(expected);
  });

  it.each([1000, 1234, 250_000])("caps %s at 999+", (count) => {
    expect(splitCountLabel(count)).toBe(`${SPLIT_COUNT_CAP}+`);
  });
});
