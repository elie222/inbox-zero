import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import {
  createCalendarEventProvidersFromConnections,
  getConnectedCalendarConnections,
} from "@/utils/calendar/event-provider";
import type { CalendarEvent } from "@/utils/calendar/event-types";
import {
  fetchCalendarEventsInWindow,
  fetchEnabledCalendarEventsInWindow,
} from "@/utils/calendar/fetch-events-in-window";

vi.mock("@/utils/prisma");
vi.mock("@/utils/calendar/event-provider", () => ({
  calendarConnectionProviderSelect: { id: true },
  createCalendarEventProvidersFromConnections: vi.fn(),
  getConnectedCalendarConnections: vi.fn(),
}));

const logger = createTestLogger();

const fetchParams = {
  emailAccountId: "account-1",
  timeMin: new Date("2026-07-29T10:00:00.000Z"),
  timeMax: new Date("2026-07-29T11:00:00.000Z"),
  maxResultsPerProvider: 50,
  logger,
};

describe("fetchCalendarEventsInWindow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getConnectedCalendarConnections).mockResolvedValue(
      connections(1),
    );
  });

  it("reports incomplete when no provider could be created", async () => {
    // Connections with a missing refresh token or a failed construction are
    // silently skipped, so an empty provider list proves nothing about the
    // calendar. Complete here would cancel every booked bot.
    vi.mocked(createCalendarEventProvidersFromConnections).mockReturnValue([]);

    const result = await fetchCalendarEventsInWindow(fetchParams);

    expect(result).toEqual({ events: [], complete: false });
  });

  it("reports incomplete when fewer providers were built than calendars are connected", async () => {
    vi.mocked(getConnectedCalendarConnections).mockResolvedValue(
      connections(2),
    );
    vi.mocked(createCalendarEventProvidersFromConnections).mockReturnValue([
      fakeProvider([makeEvent("event-1")]),
    ]);

    const result = await fetchCalendarEventsInWindow(fetchParams);

    expect(result.complete).toBe(false);
    expect(result.events).toHaveLength(1);
  });

  it("reports incomplete when a provider fetch fails", async () => {
    vi.mocked(getConnectedCalendarConnections).mockResolvedValue(
      connections(2),
    );
    vi.mocked(createCalendarEventProvidersFromConnections).mockReturnValue([
      fakeProvider([makeEvent("event-1")]),
      {
        fetchEvents: vi.fn().mockRejectedValue(new Error("provider down")),
      } as never,
    ]);

    const result = await fetchCalendarEventsInWindow(fetchParams);

    expect(result.complete).toBe(false);
    expect(result.events).toHaveLength(1);
  });

  it("reports complete when every connected calendar was fetched", async () => {
    vi.mocked(createCalendarEventProvidersFromConnections).mockReturnValue([
      fakeProvider([makeEvent("event-1")]),
    ]);

    const result = await fetchCalendarEventsInWindow(fetchParams);

    expect(result.complete).toBe(true);
    expect(result.events.map((event) => event.id)).toEqual(["event-1"]);
  });

  it("uses preloaded connections instead of querying them", async () => {
    const preloaded = connections(2);
    vi.mocked(createCalendarEventProvidersFromConnections).mockReturnValue([
      fakeProvider([makeEvent("event-1")]),
    ]);

    const result = await fetchCalendarEventsInWindow({
      ...fetchParams,
      connections: preloaded,
    });

    expect(getConnectedCalendarConnections).not.toHaveBeenCalled();
    expect(createCalendarEventProvidersFromConnections).toHaveBeenCalledWith(
      expect.objectContaining({ connections: preloaded }),
    );
    // Two connected calendars but one provider is still a blind spot.
    expect(result.complete).toBe(false);
  });
});

describe("fetchEnabledCalendarEventsInWindow", () => {
  const params = {
    emailAccountId: "account-1",
    timeMin: new Date("2026-07-29T00:00:00.000Z"),
    timeMax: new Date("2026-07-30T00:00:00.000Z"),
    maxResultsPerCalendar: 50,
    logger,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reads every enabled calendar of each connection and names it", async () => {
    const provider = {
      fetchEvents: vi.fn(async ({ calendarId }: { calendarId: string }) =>
        calendarId === "primary-ext"
          ? [makeEvent("standup", "2026-07-29T09:00:00.000Z")]
          : [makeEvent("rota", "2026-07-29T08:00:00.000Z")],
      ),
    };
    prisma.calendarConnection.findMany.mockResolvedValue([
      {
        ...connections(1)[0],
        calendars: [
          { id: "cal-1", calendarId: "primary-ext", name: "Work" },
          { id: "cal-2", calendarId: "team-ext", name: "Team" },
        ],
      },
    ] as never);
    vi.mocked(createCalendarEventProvidersFromConnections).mockReturnValue([
      provider as never,
    ]);

    const result = await fetchEnabledCalendarEventsInWindow(params);

    expect(prisma.calendarConnection.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { emailAccountId: "account-1" },
      }),
    );
    expect(provider.fetchEvents).toHaveBeenCalledWith(
      expect.objectContaining({ calendarId: "team-ext", maxResults: 50 }),
    );
    // One provider per connection, so both calendars share its client and an
    // expired Google token is refreshed once.
    expect(createCalendarEventProvidersFromConnections).toHaveBeenCalledTimes(
      1,
    );
    expect(provider.fetchEvents).toHaveBeenCalledTimes(2);
    expect(
      result.events.map((event) => [event.id, event.calendarName]),
    ).toEqual([
      ["rota", "Team"],
      ["standup", "Work"],
    ]);
    expect(result.complete).toBe(true);
    expect(result.calendarsEnabled).toBe(true);
    expect(result.calendarCount).toBe(2);
    expect(result.failedCalendars).toEqual([]);
  });

  it("keeps a meeting on two calendars once and skips renamed cancellations", async () => {
    const provider = {
      fetchEvents: vi.fn(async () => [
        makeEvent("shared", "2026-07-29T09:00:00.000Z"),
        {
          ...makeEvent("gone", "2026-07-29T10:00:00.000Z"),
          title: "Cancelled: Review",
        },
      ]),
    };
    prisma.calendarConnection.findMany.mockResolvedValue([
      {
        ...connections(1)[0],
        calendars: [
          { id: "cal-1", calendarId: "a", name: "A" },
          { id: "cal-2", calendarId: "b", name: "B" },
        ],
      },
    ] as never);
    vi.mocked(createCalendarEventProvidersFromConnections).mockReturnValue([
      provider as never,
    ]);

    const result = await fetchEnabledCalendarEventsInWindow(params);

    expect(result.events.map((event) => event.calendarId)).toEqual(["cal-1"]);
  });

  it("reports incomplete when a calendar fails or its connection cannot be read", async () => {
    prisma.calendarConnection.findMany.mockResolvedValue([
      {
        ...connections(1)[0],
        calendars: [{ id: "cal-1", calendarId: "a", name: "A" }],
      },
      {
        ...connections(2)[1],
        calendars: [{ id: "cal-2", calendarId: "b", name: "B" }],
      },
    ] as never);
    vi.mocked(createCalendarEventProvidersFromConnections)
      .mockReturnValueOnce([
        {
          fetchEvents: vi.fn().mockRejectedValue(new Error("down")),
        } as never,
      ])
      .mockReturnValueOnce([]);

    const result = await fetchEnabledCalendarEventsInWindow(params);

    expect(result).toEqual({
      events: [],
      complete: false,
      calendarsEnabled: true,
      calendarCount: 2,
      failedCalendars: [
        { calendarId: "cal-1", name: "A" },
        { calendarId: "cal-2", name: "B" },
      ],
    });
  });

  it("says no calendar is switched on, without calling the list incomplete", async () => {
    prisma.calendarConnection.findMany.mockResolvedValue([
      { ...connections(1)[0], calendars: [] },
    ] as never);

    const result = await fetchEnabledCalendarEventsInWindow(params);

    expect(result).toEqual({
      events: [],
      complete: true,
      calendarsEnabled: false,
      calendarCount: 0,
      failedCalendars: [],
    });
    expect(createCalendarEventProvidersFromConnections).not.toHaveBeenCalled();
  });

  it("says no calendar is switched on when nothing is connected", async () => {
    prisma.calendarConnection.findMany.mockResolvedValue([] as never);

    const result = await fetchEnabledCalendarEventsInWindow(params);

    expect(result).toEqual({
      events: [],
      complete: true,
      calendarsEnabled: false,
      calendarCount: 0,
      failedCalendars: [],
    });
  });

  it("reports incomplete when a calendar hits the result cap", async () => {
    prisma.calendarConnection.findMany.mockResolvedValue([
      {
        ...connections(1)[0],
        calendars: [{ id: "cal-1", calendarId: "a", name: "A" }],
      },
    ] as never);
    vi.mocked(createCalendarEventProvidersFromConnections).mockReturnValue([
      {
        fetchEvents: vi.fn(async () => [
          makeEvent("one", "2026-07-29T09:00:00.000Z"),
          makeEvent("two", "2026-07-29T10:00:00.000Z"),
        ]),
      } as never,
    ]);

    const result = await fetchEnabledCalendarEventsInWindow({
      ...params,
      maxResultsPerCalendar: 2,
    });

    expect(result.complete).toBe(false);
    expect(result.calendarsEnabled).toBe(true);
    // A full page is a partial read, not a calendar that failed.
    expect(result.failedCalendars).toEqual([]);
  });

  it("names the calendars of a connection that cannot be read, beside readable ones", async () => {
    prisma.calendarConnection.findMany.mockResolvedValue([
      {
        ...connections(1)[0],
        calendars: [{ id: "cal-1", calendarId: "a", name: "Work" }],
      },
      {
        ...connections(2)[1],
        calendars: [
          { id: "cal-2", calendarId: "b", name: "Home" },
          { id: "cal-3", calendarId: "c", name: "Family" },
        ],
      },
    ] as never);
    vi.mocked(createCalendarEventProvidersFromConnections)
      .mockReturnValueOnce([
        {
          fetchEvents: vi.fn(async () => [
            makeEvent("review", "2026-07-29T09:00:00.000Z"),
          ]),
        } as never,
      ])
      .mockReturnValueOnce([]);

    const result = await fetchEnabledCalendarEventsInWindow(params);

    expect(result.events.map((event) => event.id)).toEqual(["review"]);
    expect(result.calendarCount).toBe(3);
    expect(result.failedCalendars).toEqual([
      { calendarId: "cal-2", name: "Home" },
      { calendarId: "cal-3", name: "Family" },
    ]);
  });

  it("names the calendars of a lost connection as disconnected, without reading them", async () => {
    prisma.calendarConnection.findMany.mockResolvedValue([
      {
        ...connections(1)[0],
        calendars: [{ id: "cal-1", calendarId: "a", name: "Work" }],
      },
      {
        ...connections(2)[1],
        isConnected: false,
        calendars: [{ id: "cal-2", calendarId: "b", name: "Home" }],
      },
      {
        ...connections(3)[2],
        refreshToken: null,
        calendars: [{ id: "cal-3", calendarId: "c", name: "Family" }],
      },
    ] as never);
    vi.mocked(createCalendarEventProvidersFromConnections).mockReturnValue([
      {
        fetchEvents: vi.fn(async () => [
          makeEvent("review", "2026-07-29T09:00:00.000Z"),
        ]),
      } as never,
    ]);

    const result = await fetchEnabledCalendarEventsInWindow(params);

    // Only the live connection is asked for events.
    expect(createCalendarEventProvidersFromConnections).toHaveBeenCalledTimes(
      1,
    );
    expect(createCalendarEventProvidersFromConnections).toHaveBeenCalledWith(
      expect.objectContaining({
        connections: [expect.objectContaining({ id: "connection-0" })],
      }),
    );
    expect(result.events.map((event) => event.id)).toEqual(["review"]);
    expect(result.complete).toBe(false);
    expect(result.calendarsEnabled).toBe(true);
    expect(result.calendarCount).toBe(3);
    expect(result.failedCalendars).toEqual([
      { calendarId: "cal-2", name: "Home", disconnected: true },
      { calendarId: "cal-3", name: "Family", disconnected: true },
    ]);
  });
});

function connections(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `connection-${index}`,
    provider: "google",
    accessToken: "access-token",
    refreshToken: "refresh-token",
    expiresAt: null,
    isConnected: true,
  }));
}

function makeEvent(
  id: string,
  start = "2026-07-29T10:30:00.000Z",
): CalendarEvent {
  return {
    id,
    title: `Meeting ${id}`,
    startTime: new Date(start),
    endTime: new Date("2026-07-29T10:55:00.000Z"),
    attendees: [],
  } as unknown as CalendarEvent;
}

function fakeProvider(events: CalendarEvent[]) {
  return {
    fetchEvents: vi.fn().mockResolvedValue(events),
  } as never;
}
