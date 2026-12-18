import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { createCalendarEvent } from "@/utils/calendar/event-writer";
import {
  createEventForAccount,
  normalizeEventGuests,
  parseEventTime,
} from "./create-event";

vi.mock("@/utils/calendar/event-writer", () => ({
  createCalendarEvent: vi.fn(),
}));

const logger = createTestLogger();

describe("parseEventTime", () => {
  it("reads a time without an offset in the event's time zone", () => {
    expect(
      parseEventTime("2026-12-18T14:00", "Europe/Berlin").toISOString(),
    ).toBe("2026-12-18T13:00:00.000Z");
    expect(
      parseEventTime("2026-07-01T09:30:00", "America/New_York").toISOString(),
    ).toBe("2026-07-01T13:30:00.000Z");
  });

  it("keeps an exact instant as given", () => {
    expect(
      parseEventTime(
        "2026-12-18T14:00:00+05:30",
        "Europe/Berlin",
      ).toISOString(),
    ).toBe("2026-12-18T08:30:00.000Z");
    expect(
      parseEventTime("2026-12-18T14:00:00Z", "Asia/Tokyo").toISOString(),
    ).toBe("2026-12-18T14:00:00.000Z");
  });

  it("rejects dates that do not exist or do not parse", () => {
    expect(() => parseEventTime("2026-02-30T10:00", "UTC")).toThrow();
    expect(() => parseEventTime("next Tuesday", "UTC")).toThrow();
  });
});

describe("normalizeEventGuests", () => {
  it("drops the user, duplicates and invalid addresses", () => {
    expect(
      normalizeEventGuests(
        [
          { email: "Guest@Example.com", name: "Guest" },
          { email: "guest@example.com" },
          { email: "me@example.com" },
          { email: "not an address" },
          { email: "other@example.org", name: " " },
        ],
        "ME@example.com",
      ),
    ).toEqual([
      { email: "guest@example.com", name: "Guest" },
      { email: "other@example.org" },
    ]);
  });
});

describe("createEventForAccount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createCalendarEvent).mockResolvedValue({
      id: "evt-1",
      providerCalendarId: "primary",
      provider: "google",
      providerConnectionId: "conn-1",
      eventUrl: "https://calendar.example.com/evt-1",
      videoConferenceLink: "https://meet.example.com/abc",
    });
  });

  it("writes the confirmed event through the event writer", async () => {
    const result = await createEventForAccount({
      emailAccountId: "acc-1",
      input: {
        title: "Project review",
        start: "2026-12-18T14:00",
        end: "2026-12-18T15:00",
        timeZone: "Europe/Berlin",
        attendees: [{ email: "Guest@Example.com" }],
        location: "Room 4",
        calendarId: "cal-2",
      },
      logger,
    });

    expect(createCalendarEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "acc-1",
        destinationCalendarId: "cal-2",
        title: "Project review",
        startTime: new Date("2026-12-18T13:00:00.000Z"),
        endTime: new Date("2026-12-18T14:00:00.000Z"),
        timezone: "Europe/Berlin",
        attendees: [{ email: "guest@example.com" }],
        locationType: "CUSTOM",
        locationValue: "Room 4",
      }),
    );
    expect(result).toMatchObject({
      id: "evt-1",
      eventUrl: "https://calendar.example.com/evt-1",
      invited: ["guest@example.com"],
    });
  });

  it("asks the provider for a video call when requested", async () => {
    await createEventForAccount({
      emailAccountId: "acc-1",
      input: {
        title: "Call",
        start: "2026-12-18T14:00:00Z",
        end: "2026-12-18T14:30:00Z",
        timeZone: "UTC",
        addVideoCall: true,
      },
      logger,
    });

    expect(createCalendarEvent).toHaveBeenCalledWith(
      expect.objectContaining({ locationType: "GOOGLE_MEET", attendees: [] }),
    );
  });

  it("refuses an end before the start and an unknown time zone", async () => {
    await expect(
      createEventForAccount({
        emailAccountId: "acc-1",
        input: {
          title: "Backwards",
          start: "2026-12-18T15:00",
          end: "2026-12-18T14:00",
          timeZone: "UTC",
        },
        logger,
      }),
    ).rejects.toThrow("end after it starts");
    await expect(
      createEventForAccount({
        emailAccountId: "acc-1",
        input: {
          title: "Nowhere",
          start: "2026-12-18T15:00",
          end: "2026-12-18T16:00",
          timeZone: "Mars/Olympus",
        },
        logger,
      }),
    ).rejects.toThrow();
    expect(createCalendarEvent).not.toHaveBeenCalled();
  });
});
