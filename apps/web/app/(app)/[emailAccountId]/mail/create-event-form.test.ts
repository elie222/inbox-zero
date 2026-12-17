import { describe, expect, it } from "vitest";
import {
  formatGuestList,
  getDefaultEventTimes,
  getTimeZoneOptions,
  parseGuestList,
} from "./create-event-form";

describe("guest list", () => {
  it("round-trips names and addresses one per line", () => {
    const guests = [
      { email: "guest@example.com", name: "Guest Person" },
      { email: "other@example.org" },
    ];

    const text = formatGuestList(guests);

    expect(text).toBe("Guest Person <guest@example.com>\nother@example.org");
    expect(parseGuestList(text)).toEqual({ guests, invalid: [] });
  });

  it("accepts commas and semicolons, drops repeats and reports bad entries", () => {
    expect(
      parseGuestList(
        '"Quoted Name" <A@Example.com>; a@example.com, not-an-address\n\n b@example.com ',
      ),
    ).toEqual({
      guests: [
        { email: "a@example.com", name: "Quoted Name" },
        { email: "b@example.com" },
      ],
      invalid: ["not-an-address"],
    });
  });
});

describe("event defaults", () => {
  it("starts at the next full hour for 30 minutes", () => {
    expect(getDefaultEventTimes(new Date(2026, 11, 17, 10, 7))).toEqual({
      start: "2026-12-17T11:00",
      end: "2026-12-17T11:30",
    });
    expect(getDefaultEventTimes(new Date(2026, 11, 31, 23, 40))).toEqual({
      start: "2027-01-01T00:00",
      end: "2027-01-01T00:30",
    });
  });

  it("offers the current zone and UTC among the time zones", () => {
    const zones = getTimeZoneOptions("Europe/Berlin");
    expect(zones).toContain("Europe/Berlin");
    expect(zones).toContain("UTC");
  });
});
