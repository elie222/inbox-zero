import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import { createCalendarEventProviders } from "@/utils/calendar/event-provider";
import type { CalendarEvent } from "@/utils/calendar/event-types";
import { fetchEnabledCalendarEventsInWindow } from "@/utils/calendar/fetch-events-in-window";
import { SafeError } from "@/utils/error";
import type { Logger } from "@/utils/logger";

// The mail screen's calendar panel asks for one day or one week at a time.
const MAX_WINDOW_MS = 8 * 24 * 60 * 60 * 1000;
const MAX_EVENTS_PER_CALENDAR = 250;

export type CalendarPanelEvent = CalendarEvent & {
  calendarId?: string;
  calendarName?: string;
};

export type GetCalendarUpcomingEventsResponse = {
  events: CalendarPanelEvent[];
  /** Set for a window request: false when a calendar could not be read. */
  complete?: boolean;
  /** Set for a window request: false when no calendar is switched on. */
  calendarsEnabled?: boolean;
};

/**
 * Without parameters: the next few events of each connection's primary
 * calendar (the briefs pages). With `start` and `end` (ISO instants, at most
 * eight days apart): every event in that window on every enabled calendar.
 */
export const GET = withEmailAccount(
  "user/calendar/upcoming-events",
  async (request) => {
    const { emailAccountId } = request.auth;
    const { searchParams } = new URL(request.url);
    const window = parseWindow(
      searchParams.get("start"),
      searchParams.get("end"),
    );

    if (window) {
      const { events, complete, calendarsEnabled } =
        await fetchEnabledCalendarEventsInWindow({
          emailAccountId,
          timeMin: window.start,
          timeMax: window.end,
          maxResultsPerCalendar: MAX_EVENTS_PER_CALENDAR,
          logger: request.logger,
        });
      return NextResponse.json({
        events,
        complete,
        calendarsEnabled,
      } satisfies GetCalendarUpcomingEventsResponse);
    }

    const result = await getData({
      emailAccountId,
      logger: request.logger,
    });
    return NextResponse.json(result);
  },
);

function parseWindow(start: string | null, end: string | null) {
  if (!start && !end) return null;
  const startDate = start ? new Date(start) : null;
  const endDate = end ? new Date(end) : null;
  if (
    !startDate ||
    !endDate ||
    Number.isNaN(startDate.getTime()) ||
    Number.isNaN(endDate.getTime()) ||
    // Google drops milliseconds, so the window must hold a whole second or
    // every calendar would read as failed.
    Math.floor(endDate.getTime() / 1000) <=
      Math.floor(startDate.getTime() / 1000) ||
    endDate.getTime() - startDate.getTime() > MAX_WINDOW_MS
  )
    throw new SafeError("Invalid calendar window", 400);
  return { start: startDate, end: endDate };
}

async function getData({
  emailAccountId,
  logger,
}: {
  emailAccountId: string;
  logger: Logger;
}): Promise<GetCalendarUpcomingEventsResponse> {
  const providers = await createCalendarEventProviders(emailAccountId, logger);

  const providerEvents = await Promise.all(
    providers.map(async (provider) => provider.fetchEvents({ maxResults: 3 })),
  );

  return {
    events: providerEvents
      .flat()
      .sort((a, b) => a.startTime.getTime() - b.startTime.getTime()),
  };
}
