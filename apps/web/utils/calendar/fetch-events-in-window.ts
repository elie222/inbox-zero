import {
  type CalendarConnectionForProvider,
  calendarConnectionProviderSelect,
  createCalendarEventProvidersFromConnections,
  getConnectedCalendarConnections,
} from "@/utils/calendar/event-provider";
import type {
  CalendarEvent,
  CalendarEventProvider,
} from "@/utils/calendar/event-types";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";

export interface CalendarEventsInWindow {
  /**
   * False when a provider errored or hit the result cap, so the event list is
   * only part of what is really on the calendar. Callers that infer deletion
   * from absence must not act on an incomplete list.
   */
  complete: boolean;
  events: CalendarEvent[];
}

/**
 * Fetches events from every connected calendar in a time window, merged and
 * sorted by start time. A provider that fails is skipped rather than failing
 * the whole fetch, since most accounts have a single calendar and a partial
 * result still beats none.
 *
 * Pass `connections` when they were already loaded in bulk, so a caller looping
 * over many accounts does not query them once per account.
 */
export async function fetchCalendarEventsInWindow({
  connections,
  emailAccountId,
  timeMin,
  timeMax,
  maxResultsPerProvider,
  logger,
}: {
  connections?: CalendarConnectionForProvider[];
  emailAccountId: string;
  timeMin: Date;
  timeMax: Date;
  maxResultsPerProvider: number;
  logger: Logger;
}): Promise<CalendarEventsInWindow> {
  logger.info("Starting calendar event window fetch");
  const connectedCalendars =
    connections ?? (await getConnectedCalendarConnections(emailAccountId));
  const providers = createCalendarEventProvidersFromConnections({
    connections: connectedCalendars,
    emailAccountId,
    logger,
  });
  logger.info("Created calendar event providers", {
    connectedCalendars: connectedCalendars.length,
    providerCount: providers.length,
  });
  // Zero providers never proves an empty calendar: connections are silently
  // skipped when their refresh token is gone or construction fails, and a sync
  // error may already have flipped them disconnected. Reporting complete here
  // would let callers treat every booked meeting as deleted.
  if (providers.length === 0) {
    logger.info("Completed calendar event window fetch", {
      complete: false,
      eventCount: 0,
      failedProviders: 0,
      providerCount: 0,
    });
    return { events: [], complete: false };
  }

  const results = await Promise.allSettled(
    providers.map(async (provider, providerIndex) => {
      const providerLogger = logger.with({
        calendarProviderIndex: providerIndex,
      });
      providerLogger.info("Starting calendar provider event fetch");

      try {
        const events = await provider.fetchEvents({
          timeMin,
          timeMax,
          maxResults: maxResultsPerProvider,
        });

        providerLogger.info("Completed calendar provider event fetch", {
          eventCount: events.length,
        });
        return events;
      } catch (error) {
        providerLogger.error("Failed calendar provider event fetch", {
          error,
        });
        throw error;
      }
    }),
  );

  const fulfilled = results.filter(
    (result): result is PromiseFulfilledResult<CalendarEvent[]> =>
      result.status === "fulfilled",
  );

  const failedProviders = results.length - fulfilled.length;
  if (failedProviders > 0) {
    logger.warn("Calendar fetch returned partial results", {
      failedProviders,
      totalProviders: results.length,
    });
  }

  // A provider that filled the page may have more beyond it.
  const truncated = fulfilled.some(
    (result) => result.value.length >= maxResultsPerProvider,
  );

  const events = fulfilled
    .flatMap((result) => result.value)
    .sort((a, b) => a.startTime.getTime() - b.startTime.getTime());

  const filteredEvents = events.filter(
    (event) => !isCancelledEventTitle(event.title),
  );
  const skippedCancelledEvents = events.length - filteredEvents.length;

  if (skippedCancelledEvents > 0) {
    logger.info("Skipping cancelled calendar events", {
      count: skippedCancelledEvents,
    });
  }

  // A connection that never became a provider is as much a blind spot as a
  // provider that errored, so any shortfall against the connected calendars
  // marks the fetch incomplete.
  const complete =
    failedProviders === 0 &&
    !truncated &&
    providers.length >= connectedCalendars.length;

  logger.info("Completed calendar event window fetch", {
    complete,
    eventCount: filteredEvents.length,
    failedProviders,
    providerCount: providers.length,
  });

  return { events: filteredEvents, complete };
}

export type CalendarEventWithCalendar = CalendarEvent & {
  /** Inbox Zero's id for the calendar, as list_calendars and the settings use. */
  calendarId: string;
  calendarName: string;
};

export interface EnabledCalendarEventsInWindow {
  /** How many switched-on calendars the fetch tried to read. */
  calendarCount: number;
  /**
   * False when no calendar is switched on in the calendar settings (or no
   * connection has calendars yet), so an empty list says nothing about the
   * user's time.
   */
  calendarsEnabled: boolean;
  /**
   * False only when something was missed: a connection that cannot be read,
   * a calendar fetch that failed, or a calendar that hit the result cap.
   */
  complete: boolean;
  events: CalendarEventWithCalendar[];
  /**
   * Switched-on calendars that could not be read, by Inbox Zero's id.
   * disconnected is true for one whose connection was lost or has no
   * refresh token, which only reconnecting it fixes.
   */
  failedCalendars: {
    calendarId: string;
    name: string;
    disconnected?: true;
  }[];
}

/**
 * Fetches events from every calendar the user switched on in the calendar
 * settings, not only each connection's primary calendar, merged and sorted by
 * start time. Each event names the calendar it came from. A calendar that
 * fails is skipped and marks the result incomplete. A calendar whose
 * connection was lost stays switched on, so it is reported as failed rather
 * than left out without a word.
 */
export async function fetchEnabledCalendarEventsInWindow({
  emailAccountId,
  timeMin,
  timeMax,
  maxResultsPerCalendar,
  logger,
}: {
  emailAccountId: string;
  timeMin: Date;
  timeMax?: Date;
  maxResultsPerCalendar: number;
  logger: Logger;
}): Promise<EnabledCalendarEventsInWindow> {
  const connections = await prisma.calendarConnection.findMany({
    where: { emailAccountId },
    select: {
      ...calendarConnectionProviderSelect,
      isConnected: true,
      calendars: {
        where: { isEnabled: true },
        orderBy: [{ primary: "desc" }, { name: "asc" }],
        select: { id: true, calendarId: true, name: true },
      },
    },
  });

  type Target = {
    provider: CalendarEventProvider | null;
    disconnected: boolean;
    calendar: { id: string; calendarId: string; name: string };
  };
  const targets = connections.flatMap((connection): Target[] => {
    if (connection.calendars.length === 0) return [];
    // A lost connection is never asked for events; its calendars are named.
    const disconnected = !connection.isConnected || !connection.refreshToken;
    const [provider] = disconnected
      ? []
      : createCalendarEventProvidersFromConnections({
          connections: [connection],
          emailAccountId,
          logger,
        });
    // A connection that cannot be read still counts against completeness,
    // and each of its calendars is reported as unread.
    return connection.calendars.map((calendar) => ({
      provider: provider ?? null,
      disconnected,
      calendar,
    }));
  });

  const calendarsEnabled = targets.length > 0;
  let complete = true;
  const failedIds = new Set<string>();
  const markFailed = (calendar: Target["calendar"]) => {
    complete = false;
    failedIds.add(calendar.id);
  };
  // Each calendar is read on its own, so one that fails hides no other.
  const results = await Promise.all(
    targets.map(
      async ({ provider, calendar }): Promise<CalendarEventWithCalendar[]> => {
        if (!provider) {
          markFailed(calendar);
          return [];
        }
        try {
          const events = await provider.fetchEvents({
            calendarId: calendar.calendarId,
            timeMin,
            timeMax,
            maxResults: maxResultsPerCalendar,
          });
          if (events.length >= maxResultsPerCalendar) complete = false;
          return events.map((event) => ({
            ...event,
            calendarId: calendar.id,
            calendarName: calendar.name,
          }));
        } catch (error) {
          markFailed(calendar);
          logger.warn("Failed calendar event fetch", {
            calendarId: calendar.id,
            error,
          });
          return [];
        }
      },
    ),
  );

  // A meeting shared between two of the user's calendars comes back from
  // both; the first calendar (primary first) keeps it.
  const seen = new Set<string>();
  const events = results
    .flat()
    .filter((event) => !isCancelledEventTitle(event.title))
    .filter((event) => {
      const key = `${event.id}:${event.startTime.getTime()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.startTime.getTime() - b.startTime.getTime());

  return {
    events,
    complete,
    calendarsEnabled,
    calendarCount: targets.length,
    failedCalendars: targets
      .filter(({ calendar }) => failedIds.has(calendar.id))
      .map(({ calendar, disconnected }) => ({
        calendarId: calendar.id,
        name: calendar.name,
        ...(disconnected ? { disconnected: true as const } : {}),
      })),
  };
}

// Some clients keep a cancelled event on the calendar with a renamed title
// instead of deleting it.
function isCancelledEventTitle(title: string): boolean {
  return /^\s*(?:cancelled|canceled)(?:\s+event)?\s*:/i.test(title);
}
