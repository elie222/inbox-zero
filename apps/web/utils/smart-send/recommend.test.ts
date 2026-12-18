import { describe, expect, it } from "vitest";
import {
  buildReplyHourHistogram,
  getSafeTimeZone,
  nextWeekdayAtHour,
  recommendSendTime,
} from "./recommend";

// Wednesday 16 Dec 2026, 07:00 in Berlin (06:00 UTC).
const WEDNESDAY_MORNING = new Date("2026-12-16T06:00:00Z");

function berlin(iso: string) {
  // Berlin is UTC+1 in December.
  return new Date(`${iso}+01:00`).getTime();
}

describe("buildReplyHourHistogram", () => {
  it("counts weekday replies in working hours in the user's time zone", () => {
    const histogram = buildReplyHourHistogram(
      [
        berlin("2026-12-14T10:15:00"), // Monday 10h
        berlin("2026-12-15T10:59:00"), // Tuesday 10h
        berlin("2026-12-12T10:00:00"), // Saturday: ignored
        berlin("2026-12-14T07:30:00"), // before work: ignored
        berlin("2026-12-14T18:00:00"), // after work: ignored
        0,
      ],
      "Europe/Berlin",
    );
    expect(histogram[10]).toBe(2);
    expect(histogram.reduce((a, b) => a + b, 0)).toBe(2);
  });
});

describe("nextWeekdayAtHour", () => {
  it("picks today when the hour is still ahead", () => {
    expect(
      nextWeekdayAtHour({
        hour: 10,
        now: WEDNESDAY_MORNING,
        timeZone: "Europe/Berlin",
      }).toISOString(),
    ).toBe("2026-12-16T09:00:00.000Z");
  });

  it("skips the weekend from a Friday afternoon", () => {
    expect(
      nextWeekdayAtHour({
        hour: 9,
        now: new Date("2026-12-18T15:00:00Z"),
        timeZone: "UTC",
      }).toISOString(),
    ).toBe("2026-12-21T09:00:00.000Z");
  });

  it("moves to the next day inside the minimum lead time", () => {
    expect(
      nextWeekdayAtHour({
        hour: 9,
        now: new Date("2026-12-16T08:50:00Z"),
        timeZone: "UTC",
      }).toISOString(),
    ).toBe("2026-12-17T09:00:00.000Z");
  });
});

describe("recommendSendTime", () => {
  it("falls back to the next weekday at 09:00 with too little history", () => {
    const suggestion = recommendSendTime({
      timestamps: [berlin("2026-12-14T15:00:00")],
      recipientCount: 1,
      now: WEDNESDAY_MORNING,
      timeZone: "Europe/Berlin",
    });
    expect(suggestion).toMatchObject({
      source: "default",
      hour: 9,
      samples: 1,
      timeZone: "Europe/Berlin",
    });
    expect(suggestion.sendAt.toISOString()).toBe("2026-12-16T08:00:00.000Z");
    expect(suggestion.reason).toContain("Too few replies");
  });

  it("suggests the hour they reply most, with a reason", () => {
    const timestamps = [
      berlin("2026-12-07T14:05:00"),
      berlin("2026-12-08T14:40:00"),
      berlin("2026-12-09T14:10:00"),
      berlin("2026-12-10T09:30:00"),
      berlin("2026-12-11T14:55:00"),
      berlin("2026-12-14T11:00:00"),
    ];
    const suggestion = recommendSendTime({
      timestamps,
      recipientCount: 2,
      now: WEDNESDAY_MORNING,
      timeZone: "Europe/Berlin",
    });
    expect(suggestion).toMatchObject({
      source: "history",
      hour: 14,
      samples: 6,
      peakSamples: 4,
    });
    expect(suggestion.sendAt.toISOString()).toBe("2026-12-16T13:00:00.000Z");
    expect(suggestion.reason).toBe(
      "These recipients usually reply to you between 14:00 and 15:00 on weekdays (4 of 6 replies).",
    );
  });

  it("breaks ties towards the earlier hour", () => {
    const timestamps = [
      ...[7, 8, 9].map((day) => berlin(`2026-12-0${day}T11:00:00`)),
      ...[7, 8, 9].map((day) => berlin(`2026-12-0${day}T16:00:00`)),
    ];
    expect(
      recommendSendTime({
        timestamps,
        recipientCount: 1,
        now: WEDNESDAY_MORNING,
        timeZone: "Europe/Berlin",
      }).hour,
    ).toBe(11);
  });

  it("uses UTC for a missing or unknown time zone", () => {
    expect(getSafeTimeZone(undefined)).toBe("UTC");
    expect(getSafeTimeZone("Not/AZone")).toBe("UTC");
    expect(getSafeTimeZone("Europe/Berlin")).toBe("Europe/Berlin");
  });
});
