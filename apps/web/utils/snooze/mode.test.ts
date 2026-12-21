import { describe, expect, it } from "vitest";
import { SnoozeMode } from "@/generated/prisma/enums";
import { SNOOZE_MODE_NAMES, toSnoozeMode, toSnoozeModeName } from "./mode";

describe("snooze modes", () => {
  it("treats a missing mode as regardless, how snoozes worked before modes", () => {
    expect(toSnoozeMode()).toBe(SnoozeMode.REGARDLESS);
    expect(toSnoozeMode(null)).toBe(SnoozeMode.REGARDLESS);
  });

  it.each(SNOOZE_MODE_NAMES)("round-trips %s", (name) => {
    expect(toSnoozeModeName(toSnoozeMode(name))).toBe(name);
  });
});
