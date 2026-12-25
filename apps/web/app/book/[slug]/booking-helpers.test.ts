import { describe, expect, it } from "vitest";
import {
  getInitialVisibleMonthDate,
  normalizeTimezone,
  formatLongDateTime,
  formatSelectedDateHeading,
  formatSlotTime,
} from "./booking-helpers";

describe("booking time labels", () => {
  it.each([
    ["2026-10-25T00:30:00Z", "Europe/London", "UTC+1"],
    ["2026-10-25T01:30:00Z", "Europe/London", "UTC+0"],
    ["2026-11-01T05:30:00Z", "America/New_York", "UTC-4"],
    ["2026-11-01T06:30:00Z", "America/New_York", "UTC-5"],
  ])("distinguishes repeated times at %s in %s", (instant, timezone, offset) => {
    expect(formatSlotTime(instant, timezone, "12h")).toBe(`1:30 AM ${offset}`);
    expect(formatSlotTime(instant, timezone, "24h")).toBe(`01:30 ${offset}`);
    expect(
      formatLongDateTime(instant, timezone).endsWith(`1:30 AM ${offset}`),
    ).toBe(true);
  });

  it("uses the guest's fractional offset in the picker and confirmation", () => {
    const instant = "2026-10-25T10:00:00Z";
    expect(formatSlotTime(instant, "Asia/Kolkata", "24h")).toBe(
      "15:30 UTC+5:30",
    );
    expect(formatLongDateTime(instant, "Asia/Kolkata")).toBe(
      "Sun, Oct 25, 3:30 PM UTC+5:30",
    );
  });
});

describe("formatSelectedDateHeading", () => {
  it("renders the date the guest picked", () => {
    // A previous version took a timezone arg and constructed
    // `${key}T12:00:00Z`, which made far-east zones (UTC+14) roll into the
    // next local day. The key already encodes the chosen calendar date, so
    // the rendering is timezone-independent.
    expect(formatSelectedDateHeading("2026-05-04")).toBe("Mon, May 4");
    expect(formatSelectedDateHeading("2026-12-31")).toBe("Thu, Dec 31");
  });
});

describe("normalizeTimezone", () => {
  it("falls back for invalid timezone query values", () => {
    expect(normalizeTimezone("Not/AZone", "UTC")).toBe("UTC");
    expect(normalizeTimezone("America/New_York", "UTC")).toBe(
      "America/New_York",
    );
  });
});

describe("getInitialVisibleMonthDate", () => {
  it("ignores invalid slot query values", () => {
    expect(
      getInitialVisibleMonthDate(
        "not-a-date",
        new Date("2026-05-15T12:00:00.000Z"),
      ),
    ).toEqual(new Date(2026, 4, 1));
  });

  it("uses the selected slot month when the slot query is valid", () => {
    expect(
      getInitialVisibleMonthDate(
        "2026-07-12T09:00:00.000Z",
        new Date("2026-05-15T12:00:00.000Z"),
      ),
    ).toEqual(new Date(2026, 6, 1));
  });
});
