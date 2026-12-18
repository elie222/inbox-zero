import { describe, expect, it } from "vitest";
import {
  hiddenEmptySplitIds,
  nextVisibleSplitId,
} from "@/utils/split-inbox/split-visibility";

const splits = [
  { id: "all" },
  { id: "news", hideWhenEmpty: true },
  { id: "vip", hideWhenEmpty: true },
  { id: "team" },
];

describe("hiddenEmptySplitIds", () => {
  it("hides only empty splits that ask for it", () => {
    const counts = new Map([
      ["all", 0],
      ["news", 0],
      ["vip", 3],
      ["team", 0],
    ]);
    expect(
      hiddenEmptySplitIds({ splits, countsById: counts, activeSplitId: "all" }),
    ).toEqual(["news"]);
  });

  it("keeps the open split and splits whose count has not loaded", () => {
    expect(
      hiddenEmptySplitIds({
        splits,
        countsById: new Map([["news", 0]]),
        activeSplitId: "news",
      }),
    ).toEqual([]);
    expect(
      hiddenEmptySplitIds({
        splits,
        countsById: new Map(),
        activeSplitId: "all",
      }),
    ).toEqual([]);
    expect(
      hiddenEmptySplitIds({
        splits,
        countsById: undefined,
        activeSplitId: null,
      }),
    ).toEqual([]);
  });
});

describe("nextVisibleSplitId", () => {
  const splitIds = splits.map((split) => split.id);

  it("passes over hidden splits in both directions", () => {
    const hiddenIds = new Set(["news", "vip"]);
    expect(
      nextVisibleSplitId({
        splitIds,
        activeSplitId: "all",
        step: 1,
        hiddenIds,
      }),
    ).toBe("team");
    expect(
      nextVisibleSplitId({
        splitIds,
        activeSplitId: "team",
        step: -1,
        hiddenIds,
      }),
    ).toBe("all");
    expect(
      nextVisibleSplitId({
        splitIds,
        activeSplitId: "team",
        step: 1,
        hiddenIds,
      }),
    ).toBe("all");
  });

  it("moves through every split when none is hidden", () => {
    expect(
      nextVisibleSplitId({
        splitIds,
        activeSplitId: "all",
        step: 1,
        hiddenIds: new Set(),
      }),
    ).toBe("news");
    expect(
      nextVisibleSplitId({
        splitIds,
        activeSplitId: null,
        step: 1,
        hiddenIds: new Set(),
      }),
    ).toBe("all");
  });
});
