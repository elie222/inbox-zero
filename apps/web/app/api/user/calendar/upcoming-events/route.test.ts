import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCalendarEventProviders } from "@/utils/calendar/event-provider";
import { fetchEnabledCalendarEventsInWindow } from "@/utils/calendar/fetch-events-in-window";
import { GET } from "./route";

vi.mock("@/utils/middleware", async () => {
  const { createScopedLogger } =
    await vi.importActual<typeof import("@/utils/logger")>("@/utils/logger");
  const logger = createScopedLogger("test/upcoming-events");
  return {
    withEmailAccount:
      (
        _name: string,
        handler: (
          request: NextRequest & Record<string, unknown>,
        ) => Promise<Response>,
      ) =>
      (request: NextRequest) =>
        handler(
          Object.assign(request, {
            auth: { emailAccountId: "acc-1" },
            logger,
          }) as never,
        ),
  };
});
vi.mock("@/utils/calendar/event-provider", () => ({
  createCalendarEventProviders: vi.fn(),
}));
vi.mock("@/utils/calendar/fetch-events-in-window", () => ({
  fetchEnabledCalendarEventsInWindow: vi.fn(),
}));

function get(query = "") {
  return (GET as unknown as (request: NextRequest) => Promise<Response>)(
    new NextRequest(
      `http://localhost/api/user/calendar/upcoming-events${query}`,
    ),
  );
}

describe("GET /api/user/calendar/upcoming-events", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps the next primary-calendar events without a window", async () => {
    vi.mocked(createCalendarEventProviders).mockResolvedValue([
      {
        fetchEvents: vi.fn(async () => [
          {
            id: "e1",
            title: "Sync",
            attendees: [],
            startTime: new Date("2026-12-18T09:00:00.000Z"),
            endTime: new Date("2026-12-18T09:30:00.000Z"),
          },
        ]),
      } as never,
    ]);

    const body = await (await get()).json();

    expect(fetchEnabledCalendarEventsInWindow).not.toHaveBeenCalled();
    expect(body.events.map((event: { id: string }) => event.id)).toEqual([
      "e1",
    ]);
  });

  it("reads every enabled calendar for a day window", async () => {
    vi.mocked(fetchEnabledCalendarEventsInWindow).mockResolvedValue({
      complete: true,
      calendarsEnabled: true,
      events: [],
      calendarCount: 1,
      failedCalendars: [],
    });

    const response = await get(
      "?start=2026-12-17T23:00:00.000Z&end=2026-12-18T23:00:00.000Z",
    );

    // The panel caches per day itself and must see a new event at once.
    expect(response.headers.get("Cache-Control")).toBeNull();
    expect(fetchEnabledCalendarEventsInWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "acc-1",
        timeMin: new Date("2026-12-17T23:00:00.000Z"),
        timeMax: new Date("2026-12-18T23:00:00.000Z"),
      }),
    );
    expect(await response.json()).toEqual({
      complete: true,
      calendarsEnabled: true,
      events: [],
    });
  });

  it("refuses a window longer than a week or one that ends first", async () => {
    await expect(
      get("?start=2026-12-01T00:00:00.000Z&end=2026-12-20T00:00:00.000Z"),
    ).rejects.toThrow("Invalid calendar window");
    await expect(
      get("?start=2026-12-02T00:00:00.000Z&end=2026-12-01T00:00:00.000Z"),
    ).rejects.toThrow("Invalid calendar window");
    await expect(get("?start=2026-12-02T00:00:00.000Z")).rejects.toThrow(
      "Invalid calendar window",
    );
  });

  it("refuses a window shorter than a second, which Google reads as empty", async () => {
    await expect(
      get("?start=2026-12-02T10:00:00.100Z&end=2026-12-02T10:00:00.200Z"),
    ).rejects.toThrow("Invalid calendar window");
    expect(fetchEnabledCalendarEventsInWindow).not.toHaveBeenCalled();
  });
});
