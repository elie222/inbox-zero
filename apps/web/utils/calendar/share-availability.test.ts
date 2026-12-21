import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { hasUsableCalendarConnection } from "@/utils/calendar/event-provider";
import { getUnifiedCalendarAvailability } from "@/utils/calendar/unified-availability";
import {
  computeFreeDays,
  DEFAULT_WORKING_HOURS,
  getShareAvailability,
  resolveAvailabilityTimezone,
} from "./share-availability";

vi.mock("@/utils/prisma");
vi.mock("@/utils/calendar/event-provider", () => ({
  hasUsableCalendarConnection: vi.fn(),
}));
vi.mock("@/utils/calendar/unified-availability", () => ({
  getUnifiedCalendarAvailability: vi.fn(),
}));
vi.mock("@/env", () => ({
  env: { NEXT_PUBLIC_BASE_URL: "https://mail.example.com/" },
}));

const logger = createTestLogger();
// Wednesday 17 December 2026, 10:07 in Berlin (UTC+1).
const now = new Date("2026-12-17T09:07:00.000Z");

describe("computeFreeDays", () => {
  it("lists the next working days, skipping the weekend", () => {
    const days = computeFreeDays({
      now,
      timezone: "Europe/Berlin",
      rules: DEFAULT_WORKING_HOURS,
      busyPeriods: [],
      days: 5,
      minDurationMinutes: 30,
    });

    expect(days.map((day) => day.date)).toEqual([
      "2026-12-17",
      "2026-12-18",
      "2026-12-21",
      "2026-12-22",
      "2026-12-23",
    ]);
    // Today starts an hour from now on the quarter-hour grid.
    expect(days[0].ranges).toEqual([
      { start: "2026-12-17T10:15:00.000Z", end: "2026-12-17T16:00:00.000Z" },
    ]);
    expect(days[1].ranges).toEqual([
      { start: "2026-12-18T08:00:00.000Z", end: "2026-12-18T16:00:00.000Z" },
    ]);
  });

  it("cuts busy time out and drops gaps shorter than the meeting", () => {
    const days = computeFreeDays({
      now,
      timezone: "Europe/Berlin",
      rules: DEFAULT_WORKING_HOURS,
      busyPeriods: [
        // 10:00-11:00 and 11:20-12:00 Berlin leave a 20 minute gap.
        { start: "2026-12-18T09:00:00.000Z", end: "2026-12-18T10:00:00.000Z" },
        {
          start: "2026-12-18T11:20:00+01:00",
          end: "2026-12-18T12:00:00+01:00",
        },
        // Overlapping busy periods merge.
        { start: "2026-12-18T14:00:00.000Z", end: "2026-12-18T15:00:00.000Z" },
        { start: "2026-12-18T14:30:00.000Z", end: "2026-12-18T15:10:00.000Z" },
      ],
      days: 2,
      minDurationMinutes: 30,
    });

    expect(days[1].ranges).toEqual([
      { start: "2026-12-18T08:00:00.000Z", end: "2026-12-18T09:00:00.000Z" },
      { start: "2026-12-18T11:00:00.000Z", end: "2026-12-18T14:00:00.000Z" },
      { start: "2026-12-18T15:15:00.000Z", end: "2026-12-18T16:00:00.000Z" },
    ]);
  });

  it("keeps a fully booked working day with no ranges", () => {
    const days = computeFreeDays({
      now,
      timezone: "Europe/Berlin",
      rules: DEFAULT_WORKING_HOURS,
      busyPeriods: [
        { start: "2026-12-18T00:00:00.000Z", end: "2026-12-19T00:00:00.000Z" },
      ],
      days: 3,
      minDurationMinutes: 30,
    });

    expect(days[1]).toEqual({ date: "2026-12-18", ranges: [] });
    expect(days).toHaveLength(3);
  });

  it("does not count today once its working hours are over", () => {
    const days = computeFreeDays({
      now: new Date("2026-12-17T16:30:00.000Z"),
      timezone: "Europe/Berlin",
      rules: DEFAULT_WORKING_HOURS,
      busyPeriods: [],
      days: 1,
      minDurationMinutes: 30,
    });

    expect(days.map((day) => day.date)).toEqual(["2026-12-18"]);
  });

  it("follows the account's own windows and time zone", () => {
    const days = computeFreeDays({
      now,
      timezone: "America/New_York",
      rules: [{ weekday: 1, startMinutes: 13 * 60, endMinutes: 14 * 60 }],
      busyPeriods: [],
      days: 1,
      minDurationMinutes: 60,
    });

    expect(days).toEqual([
      {
        date: "2026-12-21",
        ranges: [
          {
            start: "2026-12-21T18:00:00.000Z",
            end: "2026-12-21T19:00:00.000Z",
          },
        ],
      },
    ]);
  });
});

describe("getShareAvailability", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findUnique.mockResolvedValue({
      timezone: "Europe/Berlin",
      calendarBookingLink: "https://booking.example.org/me",
      bookingLinks: [{ slug: "intro call", title: "Intro call" }],
    } as never);
    prisma.availabilitySchedule.findFirst.mockResolvedValue(null);
  });

  it("uses default working hours, busy times and booking links", async () => {
    vi.mocked(hasUsableCalendarConnection).mockResolvedValue(true);
    vi.mocked(getUnifiedCalendarAvailability).mockResolvedValue([
      { start: "2026-12-17T10:00:00.000Z", end: "2026-12-17T16:00:00.000Z" },
    ]);

    const result = await getShareAvailability({
      emailAccountId: "acc-1",
      logger,
      now,
      days: 2,
    });

    expect(getUnifiedCalendarAvailability).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "acc-1",
        timezone: "Europe/Berlin",
        exactRange: true,
        failClosed: true,
      }),
    );
    expect(result).toMatchObject({
      timezone: "Europe/Berlin",
      workingHours: "default",
      calendarConnected: true,
      durationMinutes: 30,
      bookingLinks: [
        {
          title: "Intro call",
          url: "https://mail.example.com/book/intro%20call",
        },
        { title: null, url: "https://booking.example.org/me" },
      ],
    });
    expect(result.days[0]).toEqual({ date: "2026-12-17", ranges: [] });
    expect(result.days).toHaveLength(2);
  });

  it("shows working hours alone when no calendar is connected", async () => {
    vi.mocked(hasUsableCalendarConnection).mockResolvedValue(false);
    prisma.availabilitySchedule.findFirst.mockResolvedValue({
      windows: [{ weekday: 4, startMinutes: 600, endMinutes: 720 }],
    } as never);

    const result = await getShareAvailability({
      emailAccountId: "acc-1",
      logger,
      now,
      days: 1,
    });

    expect(getUnifiedCalendarAvailability).not.toHaveBeenCalled();
    expect(result.workingHours).toBe("settings");
    expect(result.calendarConnected).toBe(false);
    expect(result.days).toEqual([
      {
        date: "2026-12-17",
        ranges: [
          {
            start: "2026-12-17T10:15:00.000Z",
            end: "2026-12-17T11:00:00.000Z",
          },
        ],
      },
    ]);
  });

  it("refuses to guess when a calendar cannot be read", async () => {
    vi.mocked(hasUsableCalendarConnection).mockResolvedValue(true);
    vi.mocked(getUnifiedCalendarAvailability).mockRejectedValue(
      new Error("401"),
    );

    await expect(
      getShareAvailability({ emailAccountId: "acc-1", logger, now }),
    ).rejects.toThrow("could not be read");
  });
});

describe("resolveAvailabilityTimezone", () => {
  it("prefers the account's zone, then the browser's, then UTC", () => {
    expect(
      resolveAvailabilityTimezone("Europe/Berlin", "America/New_York"),
    ).toBe("Europe/Berlin");
    expect(resolveAvailabilityTimezone(null, "Europe/Berlin")).toBe(
      "Europe/Berlin",
    );
    expect(resolveAvailabilityTimezone("Not/AZone", "Europe/Berlin")).toBe(
      "Europe/Berlin",
    );
    expect(resolveAvailabilityTimezone(null, "nonsense")).toBe("UTC");
    expect(resolveAvailabilityTimezone(undefined, undefined)).toBe("UTC");
  });
});
