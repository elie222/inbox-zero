import { addDays, addMinutes } from "date-fns";
import {
  type AvailabilityRule,
  type BusyPeriod,
  expandWeeklyAvailability,
} from "@inboxzero/scheduling";
import { env } from "@/env";
import { hasUsableCalendarConnection } from "@/utils/calendar/event-provider";
import { getUnifiedCalendarAvailability } from "@/utils/calendar/unified-availability";
import { SafeError } from "@/utils/error";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { getAccountTimezone } from "@/utils/timezone";

// Share Availability: free times in the user's working hours over the next
// working days, plus their booking links. Shared by the composer's picker and
// the MCP get_free_slots tool.

/** Monday to Friday, 9:00 to 17:00, for accounts that never set working hours. */
export const DEFAULT_WORKING_HOURS: AvailabilityRule[] = [1, 2, 3, 4, 5].map(
  (weekday) => ({ weekday, startMinutes: 9 * 60, endMinutes: 17 * 60 }),
);

export const DEFAULT_SHARE_DAYS = 5;
export const MAX_SHARE_DAYS = 10;
export const DEFAULT_SLOT_MINUTES = 30;
const MINIMUM_NOTICE_MINUTES = 60;
const GRID_MINUTES = 15;
// Enough calendar days to find ten working days around holidays and weekends.
const SEARCH_DAYS = 21;

export type FreeTimeRange = { start: string; end: string };
export type FreeDay = { date: string; ranges: FreeTimeRange[] };

export type ShareAvailability = {
  timezone: string;
  /** "default" when the account has no working hours of its own yet. */
  workingHours: "settings" | "default";
  calendarConnected: boolean;
  durationMinutes: number;
  days: FreeDay[];
  bookingLinks: { title: string | null; url: string }[];
};

/**
 * Free ranges inside the working-hour windows, one entry per working day
 * (a day with working hours still ahead), up to `days` of them. Ranges start
 * on a quarter-hour grid, leave at least `minimumNoticeMinutes` from now and
 * are at least `minDurationMinutes` long. A working day with no free range is
 * kept with an empty list, so the picker can say it is fully booked.
 */
export function computeFreeDays({
  now,
  timezone,
  rules,
  busyPeriods,
  days,
  minDurationMinutes,
  minimumNoticeMinutes = MINIMUM_NOTICE_MINUTES,
}: {
  now: Date;
  timezone: string;
  rules: AvailabilityRule[];
  busyPeriods: BusyPeriod[];
  days: number;
  minDurationMinutes: number;
  minimumNoticeMinutes?: number;
}): FreeDay[] {
  const earliest = roundUpToGrid(addMinutes(now, minimumNoticeMinutes));
  const windows = expandWeeklyAvailability({
    start: now,
    end: addDays(now, SEARCH_DAYS),
    timezone,
    rules,
  });
  const busy = mergeBusyPeriods(busyPeriods);
  const minDurationMs = minDurationMinutes * 60_000;

  const result: FreeDay[] = [];
  for (const window of windows) {
    const windowStart = new Date(window.startTime).getTime();
    const windowEnd = new Date(window.endTime).getTime();
    if (windowEnd <= earliest) continue;

    let day = result.at(-1);
    if (day?.date !== window.date) {
      if (result.length === days) break;
      day = { date: window.date, ranges: [] };
      result.push(day);
    }

    for (const [start, end] of subtractBusy(
      Math.max(windowStart, earliest),
      windowEnd,
      busy,
    )) {
      const rangeStart = roundUpToGrid(new Date(start));
      const rangeEnd = roundDownToGrid(new Date(end));
      if (rangeEnd - rangeStart < minDurationMs) continue;
      day.ranges.push({
        start: new Date(rangeStart).toISOString(),
        end: new Date(rangeEnd).toISOString(),
      });
    }
  }

  return result;
}

export async function getShareAvailability({
  emailAccountId,
  logger,
  now = new Date(),
  days = DEFAULT_SHARE_DAYS,
  durationMinutes = DEFAULT_SLOT_MINUTES,
  fallbackTimeZone,
}: {
  emailAccountId: string;
  logger: Logger;
  now?: Date;
  days?: number;
  durationMinutes?: number;
  /** Used when the account has no time zone set, e.g. the browser's own zone. */
  fallbackTimeZone?: string;
}): Promise<ShareAvailability> {
  const [account, schedule, calendarConnected] = await Promise.all([
    prisma.emailAccount.findUnique({
      where: { id: emailAccountId },
      select: {
        timezone: true,
        calendarBookingLink: true,
        bookingLinks: {
          where: { isActive: true },
          orderBy: { createdAt: "asc" },
          select: { slug: true, title: true },
        },
      },
    }),
    prisma.availabilitySchedule.findFirst({
      where: { emailAccountId, isDefault: true },
      orderBy: { createdAt: "asc" },
      select: {
        windows: {
          select: { weekday: true, startMinutes: true, endMinutes: true },
        },
      },
    }),
    hasUsableCalendarConnection(emailAccountId),
  ]);
  if (!account) throw new SafeError("Email account not found");

  const timezone = resolveAvailabilityTimezone(
    account.timezone,
    fallbackTimeZone,
  );
  const ownRules = schedule?.windows ?? [];
  const rules = ownRules.length ? ownRules : DEFAULT_WORKING_HOURS;

  let busyPeriods: BusyPeriod[] = [];
  if (calendarConnected) {
    try {
      busyPeriods = await getUnifiedCalendarAvailability({
        emailAccountId,
        startDate: now,
        endDate: addDays(now, SEARCH_DAYS),
        timezone,
        logger,
        exactRange: true,
        // Times shown as free while a calendar could not be read would be
        // offered to someone else.
        failClosed: true,
      });
    } catch (error) {
      logger.warn("Could not read calendars for share availability", {
        error,
      });
      throw new SafeError(
        "Your calendar could not be read, so free times cannot be shown right now.",
      );
    }
  }

  return {
    timezone,
    workingHours: ownRules.length ? "settings" : "default",
    calendarConnected,
    durationMinutes,
    days: computeFreeDays({
      now,
      timezone,
      rules,
      busyPeriods,
      days,
      minDurationMinutes: durationMinutes,
    }),
    bookingLinks: [
      ...account.bookingLinks.map((link) => ({
        title: link.title,
        url: getBookingPageUrl(link.slug),
      })),
      ...(account.calendarBookingLink
        ? [{ title: null, url: account.calendarBookingLink }]
        : []),
    ],
  };
}

export function getBookingPageUrl(slug: string) {
  return `${env.NEXT_PUBLIC_BASE_URL.replace(/\/+$/, "")}/book/${encodeURIComponent(slug)}`;
}

function mergeBusyPeriods(periods: BusyPeriod[]): [number, number][] {
  const sorted = periods
    .map(
      (period) =>
        [new Date(period.start).getTime(), new Date(period.end).getTime()] as [
          number,
          number,
        ],
    )
    .filter(([start, end]) => end > start)
    .sort((a, b) => a[0] - b[0]);

  const merged: [number, number][] = [];
  for (const period of sorted) {
    const last = merged.at(-1);
    if (last && period[0] <= last[1]) last[1] = Math.max(last[1], period[1]);
    else merged.push([...period]);
  }
  return merged;
}

function subtractBusy(
  start: number,
  end: number,
  busy: [number, number][],
): [number, number][] {
  const free: [number, number][] = [];
  let cursor = start;
  for (const [busyStart, busyEnd] of busy) {
    if (busyEnd <= cursor) continue;
    if (busyStart >= end) break;
    if (busyStart > cursor) free.push([cursor, busyStart]);
    cursor = Math.max(cursor, busyEnd);
    if (cursor >= end) break;
  }
  if (cursor < end) free.push([cursor, end]);
  return free;
}

const GRID_MS = GRID_MINUTES * 60_000;

function roundUpToGrid(date: Date) {
  return Math.ceil(date.getTime() / GRID_MS) * GRID_MS;
}

function roundDownToGrid(date: Date) {
  return Math.floor(date.getTime() / GRID_MS) * GRID_MS;
}

/**
 * The account's own time zone when one is set; otherwise the caller's (the
 * browser's) zone, so an account that never chose one does not offer times in
 * UTC; UTC only when neither is a valid zone.
 */
export function resolveAvailabilityTimezone(
  accountTimezone: string | null | undefined,
  fallbackTimeZone: string | null | undefined,
) {
  const own = getAccountTimezone(accountTimezone);
  if (accountTimezone && own === accountTimezone) return own;
  return getAccountTimezone(fallbackTimeZone);
}
