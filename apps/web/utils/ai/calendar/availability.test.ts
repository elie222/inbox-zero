import { beforeEach, describe, expect, it, vi } from "vitest";
import { getEmailAccount, createTestLogger } from "@/__tests__/helpers";
import { aiGetCalendarAvailability } from "@/utils/ai/calendar/availability";
import { getUnifiedCalendarAvailability } from "@/utils/calendar/unified-availability";

const mockFindSchedule = vi.hoisted(() => vi.fn());
const { mockGenerateText, mockCreateGenerateText } = vi.hoisted(() => {
  const mockGenerateText = vi.fn();
  const mockCreateGenerateText = vi.fn(() => mockGenerateText);
  return { mockGenerateText, mockCreateGenerateText };
});

vi.mock("@/utils/llms", () => ({
  createGenerateText: mockCreateGenerateText,
}));

vi.mock("@/utils/llms/model", () => ({
  getModel: vi.fn(() => ({
    provider: "openai",
    modelName: "test-model",
    model: {},
    providerOptions: undefined,
    fallbackModels: [],
  })),
}));

vi.mock("@/utils/prisma", () => ({
  default: {
    calendarConnection: {
      findMany: vi.fn().mockResolvedValue([
        {
          calendars: [
            { calendarId: "primary", timezone: "Europe/London", primary: true },
          ],
        },
      ]),
    },
    availabilitySchedule: {
      findFirst: mockFindSchedule,
    },
  },
}));

vi.mock("@/utils/calendar/unified-availability", () => ({
  getUnifiedCalendarAvailability: vi.fn(),
}));

const mondayRange = {
  timeMin: "2026-05-04T00:00:00Z",
  timeMax: "2026-05-05T00:00:00Z",
};

describe("aiGetCalendarAvailability", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mockGenerateText.mockImplementation(async ({ tools }) => {
      await tools.returnSuggestedTimes.execute({
        suggestedTimes: [
          {
            start: "2026-05-04 10:30",
            end: "2026-05-04 11:00",
          },
        ],
      });
    });

    mockFindSchedule.mockResolvedValue(null);
    vi.mocked(getUnifiedCalendarAvailability).mockResolvedValue([]);
  });

  it("returns the timezone used to generate suggested slots", async () => {
    const result = await aiGetCalendarAvailability({
      emailAccount: {
        ...getEmailAccount(),
        timezone: "America/Los_Angeles",
      },
      messages: [
        {
          id: "msg-1",
          from: "sender@example.com",
          to: "user@example.com",
          subject: "Meeting",
          content: "Can we meet Monday?",
          date: new Date("2026-04-30T08:48:00.000Z"),
        },
      ],
      logger: createTestLogger(),
      currentDate: new Date("2026-04-30T08:48:00.000Z"),
    });

    expect(result).toEqual({
      timezone: "America/Los_Angeles",
      suggestedTimes: [
        {
          start: "2026-05-04 10:30",
          end: "2026-05-04 11:00",
        },
      ],
    });
  });

  it("tells the model to skip manual availability when a booking link can handle scheduling", async () => {
    await aiGetCalendarAvailability({
      emailAccount: {
        ...getEmailAccount(),
        timezone: "America/Los_Angeles",
      },
      messages: [
        {
          id: "msg-1",
          from: "sender@example.com",
          to: "user@example.com",
          subject: "Call",
          content: "What is the easiest way to book a call?",
          date: new Date("2026-04-30T08:48:00.000Z"),
        },
      ],
      logger: createTestLogger(),
      bookingLinkAvailable: true,
      currentDate: new Date("2026-04-30T08:48:00.000Z"),
    });

    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        instructions: expect.stringContaining(
          "The user has a booking link available for scheduling.",
        ),
      }),
    );
    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        instructions: expect.stringContaining(
          "do not call checkCalendarAvailability or returnSuggestedTimes",
        ),
      }),
    );
  });

  it("filters suggested times outside the default availability schedule", async () => {
    setSchedule([1]);
    mockGenerateText.mockImplementation(async ({ tools }) => {
      await tools.checkCalendarAvailability.execute({
        timeMin: "2026-05-04T00:00:00.000Z",
        timeMax: "2026-05-05T00:00:00.000Z",
      });
      await tools.returnSuggestedTimes.execute({
        suggestedTimes: [
          {
            start: "2026-05-04 08:00",
            end: "2026-05-04 08:30",
          },
          {
            start: "2026-05-04 10:30",
            end: "2026-05-04 11:00",
          },
        ],
      });
    });

    const result = await aiGetCalendarAvailability({
      emailAccount: {
        ...getEmailAccount(),
        timezone: "America/Los_Angeles",
      },
      messages: [
        {
          id: "msg-1",
          from: "sender@example.com",
          to: "user@example.com",
          subject: "Meeting",
          content: "Can we meet Monday?",
          date: new Date("2026-04-30T08:48:00.000Z"),
        },
      ],
      logger: createTestLogger(),
      currentDate: new Date("2026-04-30T08:48:00.000Z"),
    });

    expect(result).toEqual({
      timezone: "America/Los_Angeles",
      suggestedTimes: [
        {
          start: "2026-05-04 10:30",
          end: "2026-05-04 11:00",
        },
      ],
    });
  });

  it.each([
    { days: ["04", "05"], weekdays: null },
    { days: ["05", "04"], weekdays: null },
    { days: ["04", "05"], weekdays: [1, 2] },
    { days: ["05", "04"], weekdays: [1, 2] },
    { days: ["04", "05"], weekdays: [1] },
  ])("retains conflicts and windows across checks %j", async ({
    days,
    weekdays,
  }) => {
    if (weekdays) setSchedule(weekdays);

    const busy = {
      start: "2026-05-04T10:00:00.000Z",
      end: "2026-05-04T11:00:00.000Z",
    };
    const conflict = { start: "2026-05-04 10:30", end: "2026-05-04 11:00" };
    const monday = { start: "2026-05-04 11:00", end: "2026-05-04 11:30" };
    const tuesday = { start: "2026-05-05 10:30", end: "2026-05-05 11:00" };
    mockGenerateText.mockImplementation(async ({ tools }) => {
      for (const day of days) {
        const busyPeriods = day === "04" ? [busy] : [];
        vi.mocked(getUnifiedCalendarAvailability).mockResolvedValueOnce(
          busyPeriods,
        );
        const checked = await tools.checkCalendarAvailability.execute({
          timeMin: `2026-05-${day}T00:00:00.000Z`,
          timeMax: `2026-05-${day}T23:59:59.000Z`,
        });
        expect(checked.busyPeriods).toEqual(busyPeriods);
        if (weekdays) {
          const open = weekdays.includes(day === "04" ? 1 : 2);
          expect(checked.availabilityWindows).toEqual(
            open
              ? [
                  {
                    start: `2026-05-${day} 09:00`,
                    end: `2026-05-${day} 17:00`,
                  },
                ]
              : [],
          );
        }
      }
      await tools.returnSuggestedTimes.execute({
        suggestedTimes: [conflict, monday, tuesday],
      });
    });

    const result = await getAvailability();

    expect(result?.suggestedTimes).toEqual(
      weekdays && !weekdays.includes(2) ? [monday] : [monday, tuesday],
    );
  });

  it("retains earlier conflicts when a later check has whitespace around its timestamps", async () => {
    vi.mocked(getUnifiedCalendarAvailability).mockResolvedValueOnce([
      { start: "2026-05-04T10:00:00Z", end: "2026-05-04T11:00:00Z" },
    ]);
    const tuesday = { start: "2026-05-05 10:30", end: "2026-05-05 11:00" };
    mockGenerateText.mockImplementation(async ({ tools }) => {
      await tools.checkCalendarAvailability.execute(mondayRange);
      await tools.checkCalendarAvailability.execute({
        timeMin: " 2026-05-05T00:00:00Z",
        timeMax: "2026-05-06T00:00:00Z\n",
      });
      await tools.returnSuggestedTimes.execute({
        suggestedTimes: [
          { start: "2026-05-04 10:30", end: "2026-05-04 11:00" },
          tuesday,
        ],
      });
    });

    expect((await getAvailability())?.suggestedTimes).toEqual([tuesday]);
    expect(getUnifiedCalendarAvailability).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        startDate: new Date("2026-05-05T00:00:00Z"),
        endDate: new Date("2026-05-06T00:00:00Z"),
      }),
    );
  });

  it("filters suggestions submitted while a calendar check is still pending", async () => {
    setSchedule([1]);
    vi.mocked(getUnifiedCalendarAvailability).mockResolvedValueOnce([
      { start: "2026-05-04T10:00:00Z", end: "2026-05-04T11:00:00Z" },
    ]);
    const adjacent = { start: "2026-05-04 11:00", end: "2026-05-04 11:30" };

    mockGenerateText.mockImplementation(async ({ tools }) => {
      await Promise.all([
        tools.checkCalendarAvailability.execute(mondayRange),
        tools.returnSuggestedTimes.execute({
          suggestedTimes: [
            { start: "2026-05-04 08:00", end: "2026-05-04 08:30" },
            { start: "2026-05-04 10:30", end: "2026-05-04 11:00" },
            adjacent,
          ],
        }),
      ]);
    });

    expect(await getAvailability()).toEqual({
      timezone: "UTC",
      suggestedTimes: [adjacent],
    });
  });

  it.each([
    ["malformed date", mondayRange.timeMin, "not a date"],
    ["impossible start", "2026-02-30T00:00:00Z", "2026-03-03T00:00:00Z"],
    ["impossible end", "2026-02-28T00:00:00Z", "2026-02-30T23:59:59Z"],
    ["padded invalid date", " 2026-02-30T00:00:00Z ", "2026-03-03T00:00:00Z"],
    ["inverted range", mondayRange.timeMin, "2026-05-03T00:00:00Z"],
    ["oversized range", mondayRange.timeMin, "2026-06-06T00:00:00Z"],
  ])("withholds suggestions for %s", async (_, timeMin, timeMax) => {
    mockGenerateText.mockImplementation(async ({ tools }) => {
      const checked = await tools.checkCalendarAvailability.execute({
        timeMin,
        timeMax,
      });
      expect.soft(checked).toMatchObject({ error: expect.any(String) });
      await tools.returnSuggestedTimes.execute({
        suggestedTimes: [
          { start: "2026-05-04 11:00", end: "2026-05-04 11:30" },
        ],
      });
    });

    expect(await getAvailability()).toBeNull();
    expect(getUnifiedCalendarAvailability).not.toHaveBeenCalled();
  });

  it("preserves a leap day range that starts on the previous UTC day", async () => {
    mockGenerateText.mockImplementation(async ({ tools }) => {
      await tools.checkCalendarAvailability.execute({
        timeMin: "2028-02-29T00:30:00+14:00",
        timeMax: "2028-02-29T15:00:00+14:00",
      });
    });

    await getAvailability();

    expect(getUnifiedCalendarAvailability).toHaveBeenCalledWith(
      expect.objectContaining({
        startDate: new Date("2028-02-28T10:30:00Z"),
        endDate: new Date("2028-02-29T01:00:00Z"),
      }),
    );
  });

  it("bounds parallel checks before starting calendar requests", async () => {
    mockGenerateText.mockImplementation(async ({ tools }) => {
      await Promise.all(
        Array.from({ length: 33 }, () =>
          tools.checkCalendarAvailability.execute(mondayRange),
        ),
      );
      await tools.returnSuggestedTimes.execute({
        suggestedTimes: [],
        noAvailability: true,
      });
    });

    expect(await getAvailability()).toBeNull();
    expect(getUnifiedCalendarAvailability).toHaveBeenCalledTimes(32);
  });

  it("withholds suggestions when checks exceed the combined interval budget", async () => {
    const busy = { start: "2026-05-04T10:00:00Z", end: "2026-05-04T11:00:00Z" };
    vi.mocked(getUnifiedCalendarAvailability)
      .mockResolvedValueOnce(Array.from({ length: 4096 }, () => busy))
      .mockResolvedValueOnce([busy]);
    mockGenerateText.mockImplementation(async ({ tools }) => {
      await tools.checkCalendarAvailability.execute(mondayRange);
      await tools.checkCalendarAvailability.execute(mondayRange);
      await tools.returnSuggestedTimes.execute({
        suggestedTimes: [
          { start: "2026-05-04 11:00", end: "2026-05-04 11:30" },
        ],
      });
    });

    expect(await getAvailability()).toBeNull();
  });

  it("filters suggested times inside the minimum-notice window", async () => {
    mockGenerateText.mockImplementation(async ({ tools }) => {
      await tools.returnSuggestedTimes.execute({
        suggestedTimes: [
          {
            start: "2026-05-04 10:30",
            end: "2026-05-04 11:00",
          },
          {
            start: "2026-05-04 11:00",
            end: "2026-05-04 11:30",
          },
        ],
      });
    });

    const result = await aiGetCalendarAvailability({
      emailAccount: {
        ...getEmailAccount(),
        timezone: "UTC",
      },
      messages: [
        {
          id: "msg-1",
          from: "sender@example.com",
          to: "user@example.com",
          subject: "Meeting",
          content: "Can we meet today?",
          date: new Date("2026-05-04T09:00:00.000Z"),
        },
      ],
      logger: createTestLogger(),
      currentDate: new Date("2026-05-04T09:00:00.000Z"),
      minimumNoticeMinutes: 120,
    });

    expect(result).toEqual({
      timezone: "UTC",
      suggestedTimes: [
        {
          start: "2026-05-04 11:00",
          end: "2026-05-04 11:30",
        },
      ],
    });
  });

  it("does not report no availability when every suggestion is inside the notice window", async () => {
    mockGenerateText.mockImplementation(async ({ tools }) => {
      await tools.returnSuggestedTimes.execute({
        suggestedTimes: [
          {
            start: "2026-05-04 10:30",
            end: "2026-05-04 11:00",
          },
        ],
      });
    });

    const result = await aiGetCalendarAvailability({
      emailAccount: {
        ...getEmailAccount(),
        timezone: "UTC",
      },
      messages: [
        {
          id: "msg-1",
          from: "sender@example.com",
          to: "user@example.com",
          subject: "Meeting",
          content: "Can we meet today?",
          date: new Date("2026-05-04T09:00:00.000Z"),
        },
      ],
      logger: createTestLogger(),
      currentDate: new Date("2026-05-04T09:00:00.000Z"),
      minimumNoticeMinutes: 120,
    });

    expect(result).toEqual({
      timezone: "UTC",
      suggestedTimes: [],
    });
  });
});

function setSchedule(weekdays: number[]) {
  mockFindSchedule.mockResolvedValue({
    windows: weekdays.map((weekday) => ({
      weekday,
      startMinutes: 9 * 60,
      endMinutes: 17 * 60,
    })),
  });
}

function getAvailability() {
  return aiGetCalendarAvailability({
    emailAccount: { ...getEmailAccount(), timezone: "UTC" },
    messages: [
      {
        id: "msg-1",
        from: "sender@example.com",
        to: "user@example.com",
        subject: "Meeting",
        content: "Can we meet Monday or Tuesday?",
        date: new Date("2026-04-30T08:48:00.000Z"),
      },
    ],
    logger: createTestLogger(),
    currentDate: new Date("2026-04-30T08:48:00.000Z"),
  });
}
