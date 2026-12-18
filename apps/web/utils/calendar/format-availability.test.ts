import { describe, expect, it } from "vitest";
import {
  formatAvailabilityLines,
  formatTimeZoneLabel,
} from "./format-availability";

describe("formatAvailabilityLines", () => {
  it("writes one line per day in the given time zone, in time order", () => {
    const lines = formatAvailabilityLines({
      ranges: [
        { start: "2026-12-18T13:00:00.000Z", end: "2026-12-18T14:30:00.000Z" },
        { start: "2026-12-18T08:00:00.000Z", end: "2026-12-18T09:00:00.000Z" },
        { start: "2026-12-21T09:15:00.000Z", end: "2026-12-21T10:00:00.000Z" },
      ],
      timeZone: "Europe/Berlin",
      locale: "en-GB",
    });

    expect(lines).toEqual([
      "Fri 18 Dec: 9:00 – 10:00, 14:00 – 15:30",
      "Mon 21 Dec: 10:15 – 11:00",
    ]);
  });

  it("puts a range on the day it falls on in that zone", () => {
    const lines = formatAvailabilityLines({
      ranges: [
        { start: "2026-12-18T23:30:00.000Z", end: "2026-12-19T00:30:00.000Z" },
      ],
      timeZone: "Asia/Tokyo",
      locale: "en-US",
    });

    expect(lines).toEqual(["Sat, Dec 19: 8:30 AM – 9:30 AM"]);
  });
});

describe("formatTimeZoneLabel", () => {
  it("names the zone and keeps its id", () => {
    expect(
      formatTimeZoneLabel({
        timeZone: "Europe/Berlin",
        locale: "en-GB",
        at: new Date("2026-12-18T12:00:00.000Z"),
      }),
    ).toBe("Central European Standard Time (Europe/Berlin)");
  });

  it("falls back to the id for UTC", () => {
    expect(formatTimeZoneLabel({ timeZone: "UTC", locale: "en-GB" })).toMatch(
      /UTC/,
    );
  });
});
