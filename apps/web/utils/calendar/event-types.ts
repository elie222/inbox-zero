import type { BookingLinkLocationType } from "@/generated/prisma/enums";

export interface CalendarEventAttendee {
  declined?: boolean;
  email: string;
  name?: string;
  // The connected calendar's own entry, whose address can differ from the
  // EmailAccount's.
  self?: boolean;
}

export interface CalendarEvent {
  attendees: CalendarEventAttendee[];
  description?: string;
  endTime: Date;
  eventUrl?: string;
  id: string;
  // Set for all-day events (holidays, offsites, OOO). Their start and end are
  // date boundaries rather than a meeting time.
  isAllDay?: boolean;
  // True when the connected calendar's own account organizes the event. This is
  // relative to the calendar connection, which is not always the EmailAccount.
  isOrganizer?: boolean;
  location?: string;
  organizerEmail?: string;
  startTime: Date;
  title: string;
  // True when the connected calendar's own account declined the event. Like
  // isOrganizer, this follows the calendar connection, whose address can
  // differ from the EmailAccount's.
  userDeclined?: boolean;
  videoConferenceLink?: string;
}

export interface CalendarEventWriteInput {
  attendees: CalendarEventAttendee[];
  calendarId: string;
  description?: string;
  endTime: Date;
  locationType: BookingLinkLocationType;
  locationValue?: string | null;
  startTime: Date;
  timezone: string;
  title: string;
}

export interface CalendarEventWriteResult {
  eventUrl?: string;
  id: string;
  providerCalendarId: string;
  videoConferenceLink?: string;
}

export interface CalendarEventCancelInput {
  calendarId: string;
  eventId: string;
}

export interface CalendarEventUpdateInput {
  calendarId: string;
  endTime: Date;
  eventId: string;
  startTime: Date;
  timezone: string;
}

export interface CalendarEventProvider {
  fetchEvents(options: {
    /** The provider's calendar id; the connection's primary calendar when unset. */
    calendarId?: string;
    timeMin?: Date;
    timeMax?: Date;
    maxResults?: number;
  }): Promise<CalendarEvent[]>;
  fetchEventsWithAttendee(options: {
    attendeeEmail: string;
    timeMin: Date;
    timeMax: Date;
    maxResults: number;
  }): Promise<CalendarEvent[]>;
}
