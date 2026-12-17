import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger, getEmailAccount } from "@/__tests__/helpers";
import { aiExtractCalendarEvent } from "@/utils/ai/calendar/extract-event";
import { assertHasAiAccess } from "@/utils/premium/limits";
import { getEmailAccountWithAi } from "@/utils/user/get";
import {
  draftCalendarEventFromMessages,
  normalizeExtractedEvent,
  startsInPast,
} from "./event-draft";

const redisMock = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
}));

vi.mock("@/utils/redis", () => ({ redis: redisMock }));
vi.mock("@/utils/ai/calendar/extract-event", () => ({
  aiExtractCalendarEvent: vi.fn(),
}));
vi.mock("@/utils/premium/limits", () => ({ assertHasAiAccess: vi.fn() }));
vi.mock("@/utils/user/get", () => ({ getEmailAccountWithAi: vi.fn() }));

const logger = createTestLogger();
const now = new Date("2026-12-17T09:07:00.000Z");

const extracted = {
  title: "Project review",
  start: "2026-12-18T14:00",
  end: "2026-12-18T15:00",
  timeZone: "Europe/Berlin",
  location: null,
  description: "Review the draft plan.",
  attendees: [
    { email: "guest@example.com", name: "Guest" },
    { email: "user@test.com", name: null },
  ],
  timeFound: true,
};

const provider = {
  getMessagesBatch: vi.fn(async () => [
    message("m2", "1765962000000"),
    message("m1", "1765875600000"),
  ]),
};

describe("draftCalendarEventFromMessages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getEmailAccountWithAi).mockResolvedValue({
      ...getEmailAccount({ email: "user@test.com" }),
      timezone: "Europe/Berlin",
      name: null,
    } as never);
    vi.mocked(aiExtractCalendarEvent).mockResolvedValue(extracted);
    redisMock.get.mockResolvedValue(null);
  });

  it("asks the model once and caches the draft by the messages it read", async () => {
    const draft = await draftCalendarEventFromMessages({
      emailAccountId: "acc-1",
      emailProvider: provider as never,
      messageIds: ["m2", "m1"],
      logger,
      now,
    });

    expect(assertHasAiAccess).toHaveBeenCalled();
    const [{ messages, timezone }] = vi.mocked(aiExtractCalendarEvent).mock
      .calls[0];
    expect(messages.map((message) => message.id)).toEqual(["m1", "m2"]);
    expect(timezone).toBe("Europe/Berlin");
    expect(draft).toEqual({
      title: "Project review",
      start: "2026-12-18T14:00",
      end: "2026-12-18T15:00",
      timeZone: "Europe/Berlin",
      location: null,
      description: "Review the draft plan.",
      attendees: [{ email: "guest@example.com", name: "Guest" }],
      timeFound: true,
      cached: false,
      startsInPast: false,
    });
    const [key, value, options] = redisMock.set.mock.calls[0];
    expect(key).toMatch(/^calendar-event-draft:acc-1:[0-9a-f]{64}$/);
    expect(value).not.toHaveProperty("cached");
    expect(value).not.toHaveProperty("startsInPast");
    expect(options).toEqual({ ex: 604_800 });
  });

  it("returns the cached draft without calling the model", async () => {
    const { cached: _cached, ...stored } = {
      ...extracted,
      attendees: [],
      cached: true,
    };
    redisMock.get.mockResolvedValue(stored);

    const draft = await draftCalendarEventFromMessages({
      emailAccountId: "acc-1",
      emailProvider: provider as never,
      messageIds: ["m1", "m2"],
      logger,
      now,
    });

    expect(draft.cached).toBe(true);
    expect(draft.startsInPast).toBe(false);
    expect(aiExtractCalendarEvent).not.toHaveBeenCalled();
    expect(provider.getMessagesBatch).not.toHaveBeenCalled();
  });

  it("flags a cached draft whose time has passed since it was made", async () => {
    const { cached: _cached, ...stored } = {
      ...extracted,
      attendees: [],
      cached: true,
    };
    redisMock.get.mockResolvedValue(stored);

    const draft = await draftCalendarEventFromMessages({
      emailAccountId: "acc-1",
      emailProvider: provider as never,
      messageIds: ["m1", "m2"],
      logger,
      now: new Date("2026-12-21T09:00:00.000Z"),
    });

    expect(draft).toMatchObject({ cached: true, startsInPast: true });
  });

  it("still drafts when the cache is unavailable", async () => {
    redisMock.get.mockRejectedValue(new Error("no redis"));
    redisMock.set.mockRejectedValue(new Error("no redis"));

    const draft = await draftCalendarEventFromMessages({
      emailAccountId: "acc-1",
      emailProvider: provider as never,
      messageIds: ["m1"],
      logger,
      now,
    });

    expect(draft.title).toBe("Project review");
  });

  it("checks AI access before reading the cache or the model", async () => {
    vi.mocked(assertHasAiAccess).mockRejectedValueOnce(new Error("No AI"));

    await expect(
      draftCalendarEventFromMessages({
        emailAccountId: "acc-1",
        emailProvider: provider as never,
        messageIds: ["m1"],
        logger,
        now,
      }),
    ).rejects.toThrow("No AI");
    expect(redisMock.get).not.toHaveBeenCalled();
    expect(aiExtractCalendarEvent).not.toHaveBeenCalled();
  });
});

describe("startsInPast", () => {
  it("compares the wall-clock start in its own zone with now", () => {
    // 10:00 in Berlin is 09:00 UTC.
    const draft = { start: "2026-12-17T10:00", timeZone: "Europe/Berlin" };
    expect(startsInPast(draft, new Date("2026-12-17T08:59:00.000Z"))).toBe(
      false,
    );
    expect(startsInPast(draft, new Date("2026-12-17T09:01:00.000Z"))).toBe(
      true,
    );
    expect(startsInPast({ start: "soon", timeZone: "UTC" }, now)).toBe(false);
  });
});

describe("normalizeExtractedEvent", () => {
  it("falls back to the account zone, the next hour and a 30 minute event", () => {
    const draft = normalizeExtractedEvent({
      extracted: {
        ...extracted,
        timeZone: "Somewhere/Else",
        start: "soon",
        end: "",
        title: "  ",
        attendees: [],
      },
      fallbackTimeZone: "Europe/Berlin",
      ownEmail: "user@test.com",
      now,
    });

    expect(draft).toMatchObject({
      title: "Meeting",
      timeZone: "Europe/Berlin",
      start: "2026-12-17T11:00",
      end: "2026-12-17T11:30",
      timeFound: false,
    });
  });

  it("moves an end before the start to 30 minutes after it", () => {
    const draft = normalizeExtractedEvent({
      extracted: { ...extracted, end: "2026-12-18T13:00" },
      fallbackTimeZone: "UTC",
      ownEmail: "user@test.com",
      now,
    });

    expect(draft.end).toBe("2026-12-18T14:30");
  });
});

function message(id: string, internalDate: string) {
  return {
    id,
    threadId: "thread-1",
    internalDate,
    snippet: "",
    historyId: "1",
    labelIds: [],
    headers: {
      from: "Guest <guest@example.com>",
      to: "user@test.com",
      subject: "Project review",
      date: "",
    },
    textPlain: "Can we meet tomorrow at 2pm?",
    textHtml: "",
    inline: [],
    attachments: [],
  };
}
