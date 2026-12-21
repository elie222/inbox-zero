import { TZDate } from "@date-fns/tz";
import { isValidTimeZone } from "@inboxzero/scheduling";
import { z } from "zod";
import { BookingLinkLocationType } from "@/generated/prisma/enums";
import { createCalendarEvent } from "@/utils/calendar/event-writer";
import { SafeError } from "@/utils/error";
import type { Logger } from "@/utils/logger";

// Creating a calendar event the user confirmed: the create-event dialog on the
// mail screen (B) and the MCP create_calendar_event tool both end here, and it
// writes through event-writer, which sends the invitations to the guests.

export const MAX_EVENT_GUESTS = 50;
const MAX_EVENT_DAYS = 14;

const LOCAL_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const HAS_OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/i;

export const calendarEventInputSchema = z.object({
  title: z.string().trim().min(1).max(500),
  start: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Start as an ISO 8601 date-time. Without an offset (2026-12-18T14:00) it is read in timeZone.",
    ),
  end: z
    .string()
    .trim()
    .min(1)
    .describe("End, in the same form as start. Must be after start."),
  timeZone: z
    .string()
    .trim()
    .refine(isValidTimeZone, { message: "Use a valid IANA time zone" })
    .describe("IANA time zone of the event, such as Europe/Berlin."),
  attendees: z
    .array(
      z.object({
        email: z.string().trim().email(),
        name: z.string().trim().max(200).optional(),
      }),
    )
    .max(MAX_EVENT_GUESTS)
    .default([])
    .describe("Guests. Each one receives an invitation from the calendar."),
  location: z.string().trim().max(1000).optional(),
  description: z.string().max(8000).optional(),
  calendarId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Calendar id from list_calendars. Defaults to the primary enabled calendar.",
    ),
  addVideoCall: z
    .boolean()
    .optional()
    .describe(
      "Add a Google Meet or Microsoft Teams link, following the calendar's provider.",
    ),
});

export type CalendarEventInput = z.input<typeof calendarEventInputSchema>;

/**
 * Reads an ISO date-time. One with an offset or Z is an exact instant; one
 * without is a wall-clock time in `timeZone`.
 */
export function parseEventTime(value: string, timeZone: string): Date {
  const trimmed = value.trim();
  if (HAS_OFFSET.test(trimmed)) {
    const date = new Date(trimmed);
    if (Number.isNaN(date.getTime()))
      throw new SafeError(`Invalid date and time: ${value}`);
    return date;
  }

  const match = LOCAL_DATE_TIME.exec(trimmed);
  if (!match) throw new SafeError(`Invalid date and time: ${value}`);
  const [, year, month, day, hour, minute, second] = match.map(Number);
  const date = new TZDate(
    year,
    month - 1,
    day,
    hour,
    minute,
    second || 0,
    0,
    timeZone,
  );
  if (
    Number.isNaN(date.getTime()) ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  )
    throw new SafeError(`Invalid date and time: ${value}`);
  return new Date(date.getTime());
}

export function normalizeEventGuests(
  attendees: { email: string; name?: string | null }[],
  ownEmail?: string | null,
) {
  const own = ownEmail?.trim().toLowerCase();
  const seen = new Set<string>();
  const guests: { email: string; name?: string }[] = [];
  for (const attendee of attendees) {
    const email = attendee.email.trim().toLowerCase();
    if (!email || email === own || seen.has(email)) continue;
    if (!z.string().email().safeParse(email).success) continue;
    seen.add(email);
    const name = attendee.name?.trim();
    guests.push(name ? { email, name } : { email });
  }
  return guests.slice(0, MAX_EVENT_GUESTS);
}

export async function createEventForAccount({
  emailAccountId,
  input,
  logger,
}: {
  emailAccountId: string;
  input: CalendarEventInput;
  logger: Logger;
}) {
  const parsed = calendarEventInputSchema.parse(input);
  const startTime = parseEventTime(parsed.start, parsed.timeZone);
  const endTime = parseEventTime(parsed.end, parsed.timeZone);
  if (endTime <= startTime)
    throw new SafeError("The event must end after it starts.");
  if (endTime.getTime() - startTime.getTime() > MAX_EVENT_DAYS * 86_400_000)
    throw new SafeError(`An event can last at most ${MAX_EVENT_DAYS} days.`);

  const attendees = normalizeEventGuests(parsed.attendees);
  const location = parsed.location?.trim() || undefined;
  const created = await createCalendarEvent({
    emailAccountId,
    destinationCalendarId: parsed.calendarId,
    title: parsed.title,
    description: parsed.description?.trim() || undefined,
    startTime,
    endTime,
    timezone: parsed.timeZone,
    attendees,
    // event-writer swaps Google Meet for Teams on Microsoft calendars. The
    // providers drop a typed location when they add a video call.
    locationType: parsed.addVideoCall
      ? BookingLinkLocationType.GOOGLE_MEET
      : BookingLinkLocationType.CUSTOM,
    locationValue: location,
    logger,
  });

  return {
    id: created.id,
    provider: created.provider,
    eventUrl: created.eventUrl ?? null,
    videoConferenceLink: created.videoConferenceLink ?? null,
    start: startTime.toISOString(),
    end: endTime.toISOString(),
    timeZone: parsed.timeZone,
    invited: attendees.map((attendee) => attendee.email),
  };
}
