import {
  addDays,
  addWeeks,
  differenceInCalendarDays,
  startOfDay,
  startOfWeek,
} from "date-fns";

// Date math for the mail screen's calendar panel. Days and weeks follow the
// browser's own time zone, the one the panel shows times in.

export type CalendarView = "day" | "week";

export type CalendarPanelEventTimes = {
  startTime: string | Date;
  endTime: string | Date;
  isAllDay?: boolean;
};

export type PositionedEvent<T> = {
  event: T;
  /** Offset from the top of the day, in minutes. */
  startMinutes: number;
  /** Length shown, in minutes, at least `minMinutes`. */
  durationMinutes: number;
  column: number;
  columns: number;
};

const MINUTES_PER_DAY = 24 * 60;

export function getCalendarDays(date: Date, view: CalendarView): Date[] {
  if (view === "day") return [startOfDay(date)];
  const monday = startOfWeek(date, { weekStartsOn: 1 });
  return Array.from({ length: 7 }, (_, index) => addDays(monday, index));
}

export function getCalendarWindow(date: Date, view: CalendarView) {
  const days = getCalendarDays(date, view);
  return { start: days[0], end: addDays(days.at(-1) ?? days[0], 1) };
}

export function shiftCalendarDate(
  date: Date,
  view: CalendarView,
  step: 1 | -1,
): Date {
  return view === "day" ? addDays(date, step) : addWeeks(date, step);
}

export function isSameCalendarDay(a: Date, b: Date) {
  return differenceInCalendarDays(a, b) === 0;
}

/**
 * The calendar dates an all-day event covers, as local midnights: `start` is
 * its first day and `end` the day after its last. The providers send an
 * all-day date as midnight UTC (Google's "2026-12-15" becomes
 * 2026-12-15T00:00Z), so the date is read from the UTC fields. Read as an
 * instant in a browser east or west of UTC, it would fall on a neighbouring
 * day.
 */
export function getAllDayDates(event: CalendarPanelEventTimes) {
  const start = utcDateToLocalDay(new Date(event.startTime));
  const end = utcDateToLocalDay(new Date(event.endTime));
  return { start, end: end > start ? end : addDays(start, 1) };
}

function utcDateToLocalDay(value: Date) {
  return new Date(
    value.getUTCFullYear(),
    value.getUTCMonth(),
    value.getUTCDate(),
  );
}

/** All-day events and the timed events overlapping one day. */
export function splitDayEvents<T extends CalendarPanelEventTimes>(
  events: T[],
  day: Date,
) {
  const dayStart = startOfDay(day).getTime();
  const dayEnd = addDays(startOfDay(day), 1).getTime();
  const allDay: T[] = [];
  const timed: T[] = [];
  for (const event of events) {
    if (event.isAllDay) {
      // Compared as dates; the end is exclusive (the day after the last).
      const { start, end } = getAllDayDates(event);
      if (start.getTime() < dayEnd && end.getTime() > dayStart)
        allDay.push(event);
      continue;
    }
    const start = new Date(event.startTime).getTime();
    const end = new Date(event.endTime).getTime();
    if (start < dayEnd && (end > dayStart || start >= dayStart))
      timed.push(event);
  }
  return { allDay, timed };
}

/**
 * Places a day's timed events on a 24-hour column. Events that overlap share
 * the width side by side, as calendar apps show them.
 */
export function layoutDayEvents<T extends CalendarPanelEventTimes>(
  events: T[],
  day: Date,
  minMinutes = 15,
): PositionedEvent<T>[] {
  const dayStart = startOfDay(day).getTime();
  const items = events
    .map((event) => {
      const start = (new Date(event.startTime).getTime() - dayStart) / 60_000;
      const end = (new Date(event.endTime).getTime() - dayStart) / 60_000;
      const startMinutes = Math.max(0, Math.min(MINUTES_PER_DAY, start));
      const endMinutes = Math.max(
        startMinutes + minMinutes,
        Math.min(MINUTES_PER_DAY, end),
      );
      return { event, startMinutes, endMinutes };
    })
    .sort(
      (a, b) => a.startMinutes - b.startMinutes || b.endMinutes - a.endMinutes,
    );

  const positioned: PositionedEvent<T>[] = [];
  let cluster: ((typeof items)[number] & { column: number })[] = [];
  let clusterEnd = -1;
  const flush = () => {
    const columns = Math.max(1, ...cluster.map((item) => item.column + 1));
    for (const item of cluster)
      positioned.push({
        event: item.event,
        startMinutes: item.startMinutes,
        durationMinutes: item.endMinutes - item.startMinutes,
        column: item.column,
        columns,
      });
    cluster = [];
  };

  for (const item of items) {
    if (cluster.length && item.startMinutes >= clusterEnd) flush();
    const taken = new Set(
      cluster
        .filter((other) => other.endMinutes > item.startMinutes)
        .map((other) => other.column),
    );
    let column = 0;
    while (taken.has(column)) column++;
    cluster.push({ ...item, column });
    clusterEnd = Math.max(clusterEnd, item.endMinutes);
  }
  if (cluster.length) flush();

  return positioned;
}
