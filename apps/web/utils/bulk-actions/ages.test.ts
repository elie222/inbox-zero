import { describe, expect, it } from "vitest";
import {
  ageToCutoff,
  BULK_RUN_UNDO_WINDOW_MS,
  GET_ME_TO_ZERO_AGES,
  isWithinUndoWindow,
} from "./ages";

const now = new Date("2026-12-17T12:00:00.000Z");

describe("ageToCutoff", () => {
  it.each([
    ["1d", "2026-12-16T12:00:00.000Z"],
    ["1w", "2026-12-10T12:00:00.000Z"],
    ["2w", "2026-12-03T12:00:00.000Z"],
    ["1m", "2026-11-17T12:00:00.000Z"],
    ["3m", "2026-09-17T12:00:00.000Z"],
    ["6m", "2026-06-17T12:00:00.000Z"],
    ["1y", "2025-12-17T12:00:00.000Z"],
  ] as const)("puts %s back to %s", (age, expected) => {
    expect(ageToCutoff(age, now).toISOString()).toBe(expected);
  });

  it("offers Superhuman's seven ages", () => {
    expect(GET_ME_TO_ZERO_AGES).toEqual([
      "1d",
      "1w",
      "2w",
      "1m",
      "3m",
      "6m",
      "1y",
    ]);
  });
});

describe("isWithinUndoWindow", () => {
  it("allows undo for seven days", () => {
    const created = new Date(now.getTime() - BULK_RUN_UNDO_WINDOW_MS + 1000);
    expect(isWithinUndoWindow(created, now)).toBe(true);
    expect(
      isWithinUndoWindow(
        new Date(now.getTime() - BULK_RUN_UNDO_WINDOW_MS),
        now,
      ),
    ).toBe(false);
  });
});
