import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { getCalendarClientWithRefresh } from "@/utils/calendar/client";
import { GoogleCalendarEventProvider } from "@/utils/calendar/providers/google-events";

const calendarMocks = vi.hoisted(() => ({
  list: vi.fn(),
}));

vi.mock("@/utils/calendar/client", () => ({
  getCalendarClientWithRefresh: vi.fn(async () => ({
    events: { list: calendarMocks.list },
  })),
}));

describe("GoogleCalendarEventProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("sets up one client for calendars read at the same time", async () => {
    calendarMocks.list.mockResolvedValue({ data: { items: [] } });
    const provider = createProvider();

    await Promise.all([
      provider.fetchEvents({ calendarId: "primary" }),
      provider.fetchEvents({ calendarId: "team@group.calendar.google.com" }),
    ]);

    expect(getCalendarClientWithRefresh).toHaveBeenCalledTimes(1);
    expect(calendarMocks.list).toHaveBeenCalledTimes(2);
  });

  it("sets the client up again after a failed setup", async () => {
    calendarMocks.list.mockResolvedValue({ data: { items: [] } });
    vi.mocked(getCalendarClientWithRefresh).mockRejectedValueOnce(
      new Error("invalid_grant"),
    );
    const provider = createProvider();

    await expect(provider.fetchEvents({})).rejects.toThrow("invalid_grant");
    await expect(provider.fetchEvents({})).resolves.toEqual([]);

    expect(getCalendarClientWithRefresh).toHaveBeenCalledTimes(2);
  });

  it("reads a secondary calendar when given its ID, the primary one otherwise", async () => {
    calendarMocks.list.mockResolvedValue({ data: { items: [] } });
    const provider = createProvider();

    await provider.fetchEvents({
      calendarId: "team@group.calendar.google.com",
    });
    await provider.fetchEvents({});

    expect(
      calendarMocks.list.mock.calls.map(([args]) => args.calendarId),
    ).toEqual(["team@group.calendar.google.com", "primary"]);
  });

  it("parses the organizer and declined attendees when fetching events", async () => {
    calendarMocks.list.mockResolvedValue({
      data: {
        items: [
          {
            id: "event-id",
            summary: "Sync",
            organizer: { email: "Host@Example.com", self: true },
            start: { dateTime: "2026-05-04T09:00:00.000Z" },
            end: { dateTime: "2026-05-04T09:30:00.000Z" },
            attendees: [
              {
                email: "guest@example.com",
                displayName: "Guest",
                responseStatus: "accepted",
              },
              {
                email: "busy@example.com",
                displayName: "Busy",
                responseStatus: "declined",
              },
            ],
          },
        ],
      },
    });

    const provider = createProvider();

    const events = await provider.fetchEvents({
      timeMin: new Date("2026-05-04T00:00:00.000Z"),
      timeMax: new Date("2026-05-05T00:00:00.000Z"),
    });

    expect(events[0]).toEqual(
      expect.objectContaining({
        isOrganizer: true,
        organizerEmail: "Host@Example.com",
        attendees: [
          { email: "guest@example.com", name: "Guest", declined: false },
          { email: "busy@example.com", name: "Busy", declined: true },
        ],
      }),
    );
  });

  it("reads the primary calendar unless a calendar id is given", async () => {
    calendarMocks.list.mockResolvedValue({ data: { items: [] } });
    const provider = createProvider();

    await provider.fetchEvents({ timeMin: new Date("2026-05-04T00:00:00Z") });
    await provider.fetchEvents({
      calendarId: "team@group.calendar.google.com",
      timeMin: new Date("2026-05-04T00:00:00Z"),
    });

    expect(
      calendarMocks.list.mock.calls.map(([args]) => args.calendarId),
    ).toEqual(["primary", "team@group.calendar.google.com"]);
  });

  it("marks all-day events, which Google sends with a date and no time", async () => {
    calendarMocks.list.mockResolvedValue({
      data: {
        items: [
          {
            id: "offsite",
            summary: "Offsite",
            start: { date: "2026-05-04" },
            end: { date: "2026-05-05" },
          },
          {
            id: "sync",
            summary: "Sync",
            start: { dateTime: "2026-05-04T09:00:00.000Z" },
            end: { dateTime: "2026-05-04T09:30:00.000Z" },
          },
        ],
      },
    });

    const events = await createProvider().fetchEvents({
      timeMin: new Date("2026-05-04T00:00:00.000Z"),
      timeMax: new Date("2026-05-05T00:00:00.000Z"),
    });

    expect(events.map((event) => [event.id, event.isAllDay])).toEqual([
      ["offsite", true],
      ["sync", undefined],
    ]);
  });

  it("flags an event the connected calendar declined", async () => {
    calendarMocks.list.mockResolvedValue({
      data: {
        items: [
          {
            id: "declined-event",
            summary: "Sales call",
            start: { dateTime: "2026-05-04T09:00:00.000Z" },
            end: { dateTime: "2026-05-04T09:30:00.000Z" },
            attendees: [
              {
                email: "calendar-alias@example.com",
                self: true,
                responseStatus: "declined",
              },
              { email: "buyer@acme.com", responseStatus: "accepted" },
            ],
          },
        ],
      },
    });

    const events = await createProvider().fetchEvents({
      timeMin: new Date("2026-05-04T00:00:00.000Z"),
      timeMax: new Date("2026-05-05T00:00:00.000Z"),
    });

    expect(events[0]?.userDeclined).toBe(true);
    expect(events[0]?.attendees[0]).toEqual(
      expect.objectContaining({
        email: "calendar-alias@example.com",
        self: true,
      }),
    );
  });

  it("finds the video link for an accepted invitation", async () => {
    calendarMocks.list.mockResolvedValue({
      data: {
        items: [
          {
            id: "invited-event-id",
            summary: "Customer call",
            description:
              "Join Zoom Meeting\nhttps://acme.zoom.us/j/8123456789?pwd=secret",
            organizer: { email: "host@example.com", self: false },
            start: { dateTime: "2026-05-04T09:00:00.000Z" },
            end: { dateTime: "2026-05-04T09:30:00.000Z" },
            attendees: [
              {
                email: "user@example.com",
                self: true,
                responseStatus: "accepted",
              },
            ],
          },
        ],
      },
    });

    const events = await createProvider().fetchEvents({
      timeMin: new Date("2026-05-04T00:00:00.000Z"),
      timeMax: new Date("2026-05-05T00:00:00.000Z"),
    });

    expect(events[0]).toEqual(
      expect.objectContaining({
        isOrganizer: false,
        videoConferenceLink: "https://acme.zoom.us/j/8123456789?pwd=secret",
      }),
    );
  });
});

function createProvider() {
  return new GoogleCalendarEventProvider(
    {
      accessToken: "access-token",
      connectionId: "connection-id",
      emailAccountId: "email-account-id",
      expiresAt: null,
      refreshToken: "refresh-token",
    },
    createTestLogger(),
  );
}
