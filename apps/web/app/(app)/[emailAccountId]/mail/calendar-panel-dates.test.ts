import { afterEach, describe, expect, it } from "vitest";
import {
  getAllDayDates,
  getCalendarDays,
  getCalendarWindow,
  layoutDayEvents,
  shiftCalendarDate,
  splitDayEvents,
} from "./calendar-panel-dates";

// Local dates, so the tests hold in any time zone the suite runs in.
const thursday = new Date(2026, 11, 17, 15, 30);

function at(day: number, hour: number, minute = 0) {
  return new Date(2026, 11, day, hour, minute);
}

describe("calendar panel dates", () => {
  it("covers one day or the Monday-to-Sunday week around it", () => {
    expect(getCalendarDays(thursday, "day")).toEqual([at(17, 0)]);
    const week = getCalendarDays(thursday, "week");
    expect(week[0]).toEqual(at(14, 0));
    expect(week.at(-1)).toEqual(at(20, 0));
    expect(getCalendarWindow(thursday, "week")).toEqual({
      start: at(14, 0),
      end: at(21, 0),
    });
    expect(getCalendarWindow(thursday, "day")).toEqual({
      start: at(17, 0),
      end: at(18, 0),
    });
  });

  it("steps a day in the day view and a week in the week view", () => {
    expect(shiftCalendarDate(thursday, "day", 1)).toEqual(at(18, 15, 30));
    expect(shiftCalendarDate(thursday, "day", -1)).toEqual(at(16, 15, 30));
    expect(shiftCalendarDate(thursday, "week", 1)).toEqual(at(24, 15, 30));
  });

  it("separates all-day events and keeps events crossing midnight", () => {
    const events = [
      {
        id: "holiday",
        startTime: utcDate(17),
        endTime: utcDate(18),
        isAllDay: true,
      },
      {
        id: "yesterday",
        startTime: utcDate(16),
        endTime: utcDate(17),
        isAllDay: true,
      },
      { id: "late", startTime: at(16, 23), endTime: at(17, 1) },
      { id: "lunch", startTime: at(17, 12), endTime: at(17, 13) },
      { id: "tomorrow", startTime: at(18, 9), endTime: at(18, 10) },
    ];

    const { allDay, timed } = splitDayEvents(events, thursday);

    expect(allDay.map((event) => event.id)).toEqual(["holiday"]);
    expect(timed.map((event) => event.id)).toEqual(["late", "lunch"]);
  });
});

describe("layoutDayEvents", () => {
  it("puts overlapping events side by side and others full width", () => {
    const layout = layoutDayEvents(
      [
        { id: "a", startTime: at(17, 9), endTime: at(17, 10) },
        { id: "b", startTime: at(17, 9, 30), endTime: at(17, 11) },
        { id: "c", startTime: at(17, 10), endTime: at(17, 10, 30) },
        { id: "d", startTime: at(17, 14), endTime: at(17, 14, 5) },
      ],
      thursday,
    );

    expect(
      layout.map((item) => [
        item.event.id,
        item.startMinutes,
        item.durationMinutes,
        item.column,
        item.columns,
      ]),
    ).toEqual([
      ["a", 540, 60, 0, 2],
      ["b", 570, 90, 1, 2],
      ["c", 600, 30, 0, 2],
      // Short events keep a readable height.
      ["d", 840, 15, 0, 1],
    ]);
  });

  it("clips an event that started the day before", () => {
    const [item] = layoutDayEvents(
      [{ id: "late", startTime: at(16, 23), endTime: at(17, 1) }],
      thursday,
    );

    expect(item.startMinutes).toBe(0);
    expect(item.durationMinutes).toBe(60);
  });
});

// The providers send an all-day date as midnight UTC, as JSON strings.
function utcDate(day: number) {
  return new Date(Date.UTC(2026, 11, day)).toISOString();
}

describe("all-day events in the browser's time zone", () => {
  const originalTz = process.env.TZ;
  afterEach(() => {
    process.env.TZ = originalTz;
  });

  const holiday = {
    id: "holiday",
    startTime: utcDate(15),
    endTime: utcDate(16),
    isAllDay: true,
  };
  const trip = {
    id: "trip",
    startTime: utcDate(15),
    endTime: utcDate(18),
    isAllDay: true,
  };

  it.each([
    "UTC",
    "Europe/Berlin",
    "America/New_York",
    "Pacific/Auckland",
    "Pacific/Honolulu",
  ])("keeps each all-day event on its own dates in %s", (zone) => {
    process.env.TZ = zone;
    const week = getCalendarDays(new Date(2026, 11, 17, 12), "week");
    const daysOf = (id: string) =>
      week
        .filter((day) =>
          splitDayEvents([holiday, trip], day).allDay.some(
            (event) => event.id === id,
          ),
        )
        .map((day) => day.getDate());

    expect(daysOf("holiday")).toEqual([15]);
    expect(daysOf("trip")).toEqual([15, 16, 17]);
    expect(getAllDayDates(holiday)).toEqual({
      start: new Date(2026, 11, 15),
      end: new Date(2026, 11, 16),
    });
  });

  it("gives an all-day event with no length one day", () => {
    process.env.TZ = "America/New_York";
    const { start, end } = getAllDayDates({
      startTime: utcDate(15),
      endTime: utcDate(15),
    });
    expect([start.getDate(), end.getDate()]).toEqual([15, 16]);
  });
});
