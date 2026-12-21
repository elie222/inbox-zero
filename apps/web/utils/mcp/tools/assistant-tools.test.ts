import { beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { env } from "@/env";
import {
  deleteBookingLink,
  updateBookingAvailability,
  updateDefaultAvailability,
} from "@/utils/booking/manage";
import { fetchEnabledCalendarEventsInWindow } from "@/utils/calendar/fetch-events-in-window";
import { respondToCalendarInvitation } from "@/utils/calendar/invitations/service";
import {
  moveDigestTimeOfDay,
  saveDigestSchedule,
  toggleDigest,
  updateDigestItems,
} from "@/utils/digest/settings";
import { createEmailProvider } from "@/utils/email/provider";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { assertCanUseDigests } from "@/utils/premium/server";
import type { McpToolContext } from "@/utils/mcp/tools/context";
import { registerAssistantTools } from "./assistant-tools";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/booking/manage", () => ({
  createBookingLink: vi.fn(),
  updateBookingLink: vi.fn(),
  deleteBookingLink: vi.fn(),
  updateBookingAvailability: vi.fn(),
  updateDefaultAvailability: vi.fn(),
}));
vi.mock("@/utils/digest/settings", () => ({
  moveDigestTimeOfDay: vi.fn(),
  saveDigestSchedule: vi.fn(),
  toggleDigest: vi.fn(),
  updateDigestItems: vi.fn(),
}));
vi.mock("@/utils/calendar/fetch-events-in-window", () => ({
  fetchEnabledCalendarEventsInWindow: vi.fn(),
}));
vi.mock("@/utils/premium/server", () => ({
  assertCanUseDigests: vi.fn(),
}));
vi.mock("@/env", async (importActual) => {
  const actual = await importActual<typeof import("@/env")>();
  return { env: { ...actual.env, MCP_MAILBOX_TOOLS_ENABLED: true } };
});
vi.mock("@/utils/calendar/invitations/service", () => ({
  respondToCalendarInvitation: vi.fn(),
}));

const emailAccount = {
  id: "acc-1",
  email: "owner@example.com",
  name: null,
  provider: "google",
};

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

function setup() {
  const tools = new Map<string, { scope: string; handler: Handler }>();
  const server = {
    registerTool: vi.fn((name: string, _config: unknown, handler: Handler) => {
      tools.set(name, { ...tools.get(name)!, handler });
    }),
  } as unknown as McpServer;
  const ctx: McpToolContext = {
    server,
    userId: "user-1",
    scopes: ["mcp:read", "mcp:write", "mcp:send"],
    logger: createTestLogger(),
    runTool: ((name: string, required: string, handler: Handler) => {
      tools.set(name, { scope: required, handler });
      return handler;
    }) as McpToolContext["runTool"],
  };
  registerAssistantTools(ctx);
  return {
    tools,
    call: (name: string, args: Record<string, unknown> = {}) => {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Tool not registered: ${name}`);
      return tool.handler(args) as Promise<Record<string, unknown>>;
    },
  };
}

describe("assistant tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setMailboxTools(true);
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount);
    prisma.emailAccount.findUnique.mockResolvedValue({
      timezone: null,
    } as never);
  });

  it("leaves out events, chats and the invitation answer when the mailbox tools are off", () => {
    setMailboxTools(false);
    const names = [...setup().tools.keys()];
    expect(names).not.toContain("respond_to_calendar_invitation");
    expect(names).not.toContain("list_upcoming_events");
    expect(names).not.toContain("list_assistant_chats");
    expect(names).not.toContain("read_assistant_chat");
    expect(names).toContain("list_calendars");
  });

  describe("list_upcoming_events", () => {
    const windowResult = (
      overrides: Partial<
        Awaited<ReturnType<typeof fetchEnabledCalendarEventsInWindow>>
      > = {},
    ) => ({
      complete: true,
      calendarsEnabled: true,
      calendarCount: 1,
      failedCalendars: [],
      events: [],
      ...overrides,
    });

    it("reads every enabled calendar, secondary ones included, over one window", async () => {
      vi.mocked(fetchEnabledCalendarEventsInWindow).mockResolvedValue(
        windowResult({
          calendarCount: 2,
          events: [
            {
              id: "event-1",
              title: "Rota",
              attendees: [],
              startTime: new Date("2026-12-18T09:00:00.000Z"),
              endTime: new Date("2026-12-18T09:30:00.000Z"),
              calendarId: "cal-2",
              calendarName: "Team",
            },
          ],
        }),
      );
      const { call } = setup();

      const result = await call("list_upcoming_events", {
        timeMin: "2026-12-17T00:00:00.000Z",
        maxResults: 5,
      });

      // Without timeMax every calendar gets the same end, 30 days on.
      expect(fetchEnabledCalendarEventsInWindow).toHaveBeenCalledWith(
        expect.objectContaining({
          emailAccountId: "acc-1",
          timeMin: new Date("2026-12-17T00:00:00.000Z"),
          timeMax: new Date("2027-01-16T00:00:00.000Z"),
          maxResultsPerCalendar: 5,
        }),
      );
      expect(result).toMatchObject({
        timeMin: "2026-12-17T00:00:00.000Z",
        timeMax: "2027-01-16T00:00:00.000Z",
        complete: true,
        calendarsEnabled: true,
        events: [
          {
            id: "event-1",
            calendarName: "Team",
            startTime: "2026-12-18T09:00:00.000Z",
          },
        ],
      });
      expect(result.failedCalendars).toBeUndefined();
    });

    it("says when no calendar is switched on", async () => {
      vi.mocked(fetchEnabledCalendarEventsInWindow).mockResolvedValue(
        windowResult({ calendarsEnabled: false, calendarCount: 0 }),
      );
      const { call } = setup();

      const result = await call("list_upcoming_events", {});

      expect(result).toMatchObject({
        complete: true,
        calendarsEnabled: false,
        events: [],
      });
    });

    it("returns the calendars it could read and names the one it could not", async () => {
      vi.mocked(fetchEnabledCalendarEventsInWindow).mockResolvedValue(
        windowResult({
          complete: false,
          calendarCount: 2,
          failedCalendars: [{ calendarId: "cal-home", name: "Home" }],
          events: [
            {
              id: "review",
              title: "Review",
              attendees: [],
              startTime: new Date("2026-12-18T08:00:00.000Z"),
              endTime: new Date("2026-12-18T08:30:00.000Z"),
              calendarId: "cal-work",
              calendarName: "Work",
            },
          ],
        }),
      );
      const { call } = setup();

      const result = await call("list_upcoming_events");

      expect(result.events).toHaveLength(1);
      expect(result.complete).toBe(false);
      expect(result.failedCalendars).toEqual([
        { calendarId: "cal-home", name: "Home" },
      ]);
    });

    it("fails when none of the calendars could be read", async () => {
      vi.mocked(fetchEnabledCalendarEventsInWindow).mockResolvedValue(
        windowResult({
          complete: false,
          calendarCount: 2,
          failedCalendars: [
            { calendarId: "cal-work", name: "Work" },
            { calendarId: "cal-home", name: "Home" },
          ],
        }),
      );
      const { call } = setup();

      await expect(call("list_upcoming_events")).rejects.toThrow(
        "None of the mailbox's calendars could be read.",
      );
    });

    it("passes on calendars whose connection was lost, and fails when only those are enabled", async () => {
      vi.mocked(fetchEnabledCalendarEventsInWindow).mockResolvedValue(
        windowResult({
          complete: false,
          calendarCount: 2,
          failedCalendars: [
            { calendarId: "cal-old", name: "Old", disconnected: true },
          ],
        }),
      );
      const { call } = setup();

      const result = await call("list_upcoming_events");

      // Which connections get a provider is covered by the shared fetch's
      // own tests (fetch-events-in-window.test.ts).
      expect(fetchEnabledCalendarEventsInWindow).toHaveBeenCalledTimes(1);
      expect(result.failedCalendars).toEqual([
        { calendarId: "cal-old", name: "Old", disconnected: true },
      ]);

      // The only enabled calendar has lost its connection: no empty success.
      vi.mocked(fetchEnabledCalendarEventsInWindow).mockResolvedValue(
        windowResult({
          complete: false,
          calendarCount: 1,
          failedCalendars: [
            { calendarId: "cal-old", name: "Old", disconnected: true },
          ],
        }),
      );
      await expect(call("list_upcoming_events")).rejects.toThrow(
        "None of the mailbox's calendars could be read.",
      );
    });

    it("refuses a window that ends before it starts, before reading calendars", async () => {
      const { call } = setup();
      await expect(
        call("list_upcoming_events", {
          timeMin: "2026-12-17T00:00:00.000Z",
          timeMax: "2026-12-10T00:00:00.000Z",
        }),
      ).rejects.toThrow("timeMax must be later than timeMin.");
      // Google drops milliseconds, so this window would start and end at once.
      await expect(
        call("list_upcoming_events", {
          timeMin: "2026-12-17T10:00:00.100Z",
          timeMax: "2026-12-17T10:00:00.200Z",
        }),
      ).rejects.toThrow("timeMax must be later than timeMin.");
      expect(fetchEnabledCalendarEventsInWindow).not.toHaveBeenCalled();
    });
  });

  it("registers reads under mcp:read, changes under mcp:write and the invitation answer under mcp:send", () => {
    const { tools } = setup();
    const scopes = Object.fromEntries(
      [...tools].map(([name, tool]) => [name, tool.scope]),
    );
    expect(scopes).toEqual({
      get_assistant_settings: "mcp:read",
      update_assistant_settings: "mcp:write",
      get_digest_settings: "mcp:read",
      update_digest_settings: "mcp:write",
      list_calendars: "mcp:read",
      toggle_calendar: "mcp:write",
      list_upcoming_events: "mcp:read",
      respond_to_calendar_invitation: "mcp:send",
      list_booking_links: "mcp:read",
      create_booking_link: "mcp:write",
      update_booking_link: "mcp:write",
      delete_booking_link: "mcp:write",
      update_availability: "mcp:write",
      get_meeting_brief_settings: "mcp:read",
      update_meeting_brief_settings: "mcp:write",
      list_assistant_chats: "mcp:read",
      read_assistant_chat: "mcp:read",
    });
  });

  describe("update_assistant_settings", () => {
    it("writes only the fields given, clearing the booking link on empty", async () => {
      const { call } = setup();
      const result = await call("update_assistant_settings", {
        about: "Founder of a holding company",
        calendarBookingLink: "",
      });
      expect(prisma.emailAccount.update).toHaveBeenCalledWith({
        where: { id: "acc-1" },
        data: expect.objectContaining({
          about: "Founder of a holding company",
          calendarBookingLink: null,
          writingStyle: undefined,
          timezone: undefined,
        }),
      });
      expect(result.updated).toEqual(["about", "calendarBookingLink"]);
    });

    it("rejects an unknown timezone without writing", async () => {
      const { call } = setup();
      await expect(
        call("update_assistant_settings", { timezone: "Mars/Olympus" }),
      ).rejects.toThrow();
      expect(prisma.emailAccount.update).not.toHaveBeenCalled();
    });

    it("saves the Instant Intro line, storing null for the default", async () => {
      const { call } = setup();
      const result = await call("update_assistant_settings", {
        instantIntroText: "  Cheers {first_name}, moving you to Bcc  ",
      });
      expect(prisma.emailAccount.update).toHaveBeenCalledWith({
        where: { id: "acc-1" },
        data: expect.objectContaining({
          instantIntroText: "Cheers {first_name}, moving you to Bcc",
        }),
      });
      expect(result.updated).toEqual(["instantIntroText"]);

      await call("update_assistant_settings", { instantIntroText: "" });
      expect(prisma.emailAccount.update).toHaveBeenLastCalledWith({
        where: { id: "acc-1" },
        data: expect.objectContaining({ instantIntroText: null }),
      });
    });

    it("reads the Instant Intro line back with the default filled in", async () => {
      const { call } = setup();
      prisma.emailAccount.findUnique.mockResolvedValue({
        about: null,
        instantIntroText: null,
      } as never);
      const result = await call("get_assistant_settings");
      expect(result.settings).toMatchObject({
        instantIntroText: "Thanks {first_name} (moved to bcc)",
      });
    });

    it("rejects a call with no settings", async () => {
      const { call } = setup();
      await expect(call("update_assistant_settings", {})).rejects.toThrow(
        "Give at least one setting.",
      );
    });
  });

  describe("delete_booking_link", () => {
    it("keeps a link whose guests have bookings still to come", async () => {
      const { call } = setup();
      await call("delete_booking_link", { id: "link-1" });
      expect(deleteBookingLink).toHaveBeenCalledWith({
        emailAccountId: "acc-1",
        id: "link-1",
        keepUpcomingBookings: true,
      });
    });
  });

  describe("update_digest_settings", () => {
    it("checks the plan before the first write, so a refusal changes nothing", async () => {
      prisma.schedule.findUnique.mockResolvedValue({ id: "sched-1" } as never);
      vi.mocked(assertCanUseDigests).mockRejectedValueOnce(
        new Error("Digests are available on the Plus plan."),
      );
      const { call } = setup();
      await expect(
        call("update_digest_settings", {
          intervalDays: 7,
          daysOfWeek: null,
          occurrences: 1,
          timeOfDay: "08:30",
          rules: [{ ruleId: "r1", digest: true }],
        }),
      ).rejects.toThrow("Digests are available on the Plus plan.");
      expect(saveDigestSchedule).not.toHaveBeenCalled();
      expect(updateDigestItems).not.toHaveBeenCalled();
    });

    it("needs no plan to take rules out of the digest", async () => {
      prisma.schedule.findUnique.mockResolvedValue({ id: "sched-1" } as never);
      vi.mocked(updateDigestItems).mockResolvedValue({
        success: true,
        rules: [{ ruleId: "r1", outcome: "removed" }],
      });
      const { call } = setup();
      await call("update_digest_settings", {
        rules: [{ ruleId: "r1", digest: false }],
      });
      expect(assertCanUseDigests).not.toHaveBeenCalled();
      expect(updateDigestItems).toHaveBeenCalledOnce();
    });

    it("turns the digest off alone, refusing other fields with it", async () => {
      const { call } = setup();
      await expect(
        call("update_digest_settings", {
          enabled: false,
          rules: [{ ruleId: "r1", digest: true }],
        }),
      ).rejects.toThrow("Turning the digest off takes no other fields.");
      expect(toggleDigest).not.toHaveBeenCalled();

      await call("update_digest_settings", { enabled: false });
      expect(toggleDigest).toHaveBeenCalledWith(
        expect.objectContaining({ emailAccountId: "acc-1", enabled: false }),
      );
    });

    it("refuses a schedule with no pattern before turning anything on", async () => {
      const { call } = setup();
      await expect(
        call("update_digest_settings", {
          enabled: true,
          intervalDays: null,
          daysOfWeek: null,
          occurrences: 1,
          timeOfDay: "08:30",
        }),
      ).rejects.toThrow("Choose days of the week or an interval in days.");
      expect(toggleDigest).not.toHaveBeenCalled();
      expect(saveDigestSchedule).not.toHaveBeenCalled();
    });

    it("turns the digest on with its schedule in one write, so a refused one changes nothing", async () => {
      prisma.schedule.findUnique.mockResolvedValue(null);
      vi.mocked(toggleDigest).mockRejectedValue(new Error("Upgrade"));
      const { call } = setup();
      await expect(
        call("update_digest_settings", {
          enabled: true,
          intervalDays: 7,
          daysOfWeek: 32,
          occurrences: 1,
          timeOfDay: "08:30",
          rules: [{ ruleId: "r1", digest: true }],
        }),
      ).rejects.toThrow("Upgrade");
      // The schedule goes with the newsletter rule, not in a write before it.
      expect(toggleDigest).toHaveBeenCalledWith(
        expect.objectContaining({
          enabled: true,
          schedule: expect.objectContaining({
            intervalDays: 7,
            daysOfWeek: 32,
            occurrences: 1,
          }),
        }),
      );
      expect(saveDigestSchedule).not.toHaveBeenCalled();
      expect(updateDigestItems).not.toHaveBeenCalled();
    });

    it("turns the digest on at 09:00 in the account's timezone by default", async () => {
      prisma.schedule.findUnique.mockResolvedValue(null);
      prisma.emailAccount.findUnique.mockResolvedValue({
        timezone: "Asia/Kolkata",
      } as never);
      vi.mocked(toggleDigest).mockResolvedValue({
        success: true,
        nextOccurrenceAt: null,
      });
      const { call } = setup();
      await call("update_digest_settings", { enabled: true });
      const options = vi.mocked(toggleDigest).mock.calls[0][0];
      // 09:00 in Kolkata (UTC+5:30), not 09:00 on the server's clock.
      expect(options.timeOfDay?.toISOString()).toBe("1970-01-01T03:30:00.000Z");
      expect(options.schedule).toBeUndefined();
    });

    it("keeps a digest's rules when it is already on", async () => {
      prisma.schedule.findUnique.mockResolvedValue({ id: "sched-1" } as never);
      vi.mocked(saveDigestSchedule).mockResolvedValue({
        success: true,
        nextOccurrenceAt: null,
      });
      const { call } = setup();
      await call("update_digest_settings", {
        enabled: true,
        intervalDays: 7,
        daysOfWeek: 32,
        occurrences: 1,
        timeOfDay: "08:30",
      });
      expect(saveDigestSchedule).toHaveBeenCalledOnce();
      // enabled true may bring back a digest turned off meanwhile.
      expect(
        vi.mocked(saveDigestSchedule).mock.calls[0][0].expectedScheduleId,
      ).toBeUndefined();
      expect(toggleDigest).not.toHaveBeenCalled();
    });

    it("moves an active digest to a new time, keeping its next day", async () => {
      prisma.schedule.findUnique.mockResolvedValue({ id: "sched-1" } as never);
      prisma.emailAccount.findUnique.mockResolvedValue({
        timezone: "Europe/Berlin",
      } as never);
      vi.mocked(moveDigestTimeOfDay).mockResolvedValue({
        success: true,
        nextOccurrenceAt: null,
      });
      const { call } = setup();
      await call("update_digest_settings", { timeOfDay: "09:00" });
      const options = vi.mocked(moveDigestTimeOfDay).mock.calls[0][0];
      // Only the schedule read above may change, so one turned off stays off.
      expect(options.expectedScheduleId).toBe("sched-1");
      // 09:00 in Berlin on the canonical day, as the settings page stores it.
      expect(options.timeOfDay.toISOString()).toBe("1970-01-01T08:00:00.000Z");
      expect(saveDigestSchedule).not.toHaveBeenCalled();
      expect(toggleDigest).not.toHaveBeenCalled();
    });

    it("refuses a time it could not use", async () => {
      prisma.schedule.findUnique.mockResolvedValue(null);
      const { call } = setup();
      await expect(
        call("update_digest_settings", { enabled: false, timeOfDay: "08:30" }),
      ).rejects.toThrow("Turning the digest off takes no other fields.");
      await expect(
        call("update_digest_settings", {
          timeOfDay: "08:30",
          rules: [{ ruleId: "r1", digest: true }],
        }),
      ).rejects.toThrow("The digest is off.");
      expect(updateDigestItems).not.toHaveBeenCalled();
      expect(saveDigestSchedule).not.toHaveBeenCalled();
    });

    it("refuses more occurrences than a schedule can hold", async () => {
      const { call } = setup();
      await expect(
        call("update_digest_settings", {
          enabled: true,
          intervalDays: 1,
          daysOfWeek: null,
          occurrences: 1_000_000_000,
          timeOfDay: "08:30",
        }),
      ).rejects.toThrow();
      expect(saveDigestSchedule).not.toHaveBeenCalled();
    });

    it("refuses a partial schedule", async () => {
      const { call } = setup();
      await expect(
        call("update_digest_settings", { intervalDays: 1, timeOfDay: "08:30" }),
      ).rejects.toThrow("together");
      expect(saveDigestSchedule).not.toHaveBeenCalled();
    });

    it("saves a full schedule and the rules that feed the digest", async () => {
      prisma.schedule.findUnique.mockResolvedValue({ id: "sched-1" } as never);
      vi.mocked(saveDigestSchedule).mockResolvedValue({
        success: true,
        nextOccurrenceAt: "2026-12-18T08:30:00.000Z",
      });
      vi.mocked(updateDigestItems).mockResolvedValue({
        success: true,
        rules: [
          { ruleId: "r1", outcome: "added" },
          { ruleId: "r2", outcome: "skipped" },
        ],
      });
      const { call } = setup();
      const result = await call("update_digest_settings", {
        intervalDays: 7,
        daysOfWeek: 32,
        occurrences: 1,
        timeOfDay: "08:30",
        rules: [
          { ruleId: "r1", digest: true },
          { ruleId: "r2", digest: false },
        ],
      });
      const saved = vi.mocked(saveDigestSchedule).mock.calls[0][0];
      // Without enabled true, a digest turned off meanwhile stays off.
      expect(saved.expectedScheduleId).toBe("sched-1");
      const input = saved.input;
      expect(input).toMatchObject({
        intervalDays: 7,
        daysOfWeek: 32,
        occurrences: 1,
      });
      expect(input.timeOfDay?.getHours()).toBe(8);
      expect(input.timeOfDay?.getMinutes()).toBe(30);
      expect(updateDigestItems).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: "user-1",
          ruleDigestPreferences: { r1: true, r2: false },
        }),
      );
      expect(result.nextOccurrenceAt).toBe("2026-12-18T08:30:00.000Z");
      expect(result.rules).toEqual([
        { ruleId: "r1", outcome: "added" },
        { ruleId: "r2", outcome: "skipped" },
      ]);
    });
  });

  it("toggle_calendar fails by name for a calendar of another mailbox", async () => {
    prisma.calendar.updateMany.mockResolvedValue({ count: 0 });
    const { call } = setup();
    await expect(
      call("toggle_calendar", { calendarId: "cal-x", isEnabled: false }),
    ).rejects.toThrow("Calendar not found.");
    expect(prisma.calendar.updateMany).toHaveBeenCalledWith({
      where: { id: "cal-x", connection: { emailAccountId: "acc-1" } },
      data: { isEnabled: false },
    });
  });

  it("update_availability sets a booking link's hours or the default hours", async () => {
    const { call } = setup();
    const windows = [{ weekday: 1, startMinutes: 540, endMinutes: 1020 }];

    await call("update_availability", { windows });
    expect(updateDefaultAvailability).toHaveBeenCalledWith({
      emailAccountId: "acc-1",
      input: { windows },
    });

    await call("update_availability", {
      windows,
      bookingLinkId: "bl-1",
      minimumNoticeMinutes: 60,
    });
    expect(updateBookingAvailability).toHaveBeenCalledWith({
      emailAccountId: "acc-1",
      input: { bookingLinkId: "bl-1", minimumNoticeMinutes: 60, windows },
    });
  });

  it("update_availability refuses a notice or an empty link without a link to apply them to", async () => {
    const { call } = setup();
    const windows = [{ weekday: 1, startMinutes: 540, endMinutes: 1020 }];
    await expect(
      call("update_availability", { windows, minimumNoticeMinutes: 60 }),
    ).rejects.toThrow("minimumNoticeMinutes applies to a booking link");
    await expect(
      call("update_availability", { windows, bookingLinkId: "  " }),
    ).rejects.toThrow("bookingLinkId is empty.");
    expect(updateDefaultAvailability).not.toHaveBeenCalled();
    expect(updateBookingAvailability).not.toHaveBeenCalled();
  });

  it("update_availability refuses overlapping windows", async () => {
    const { call } = setup();
    await expect(
      call("update_availability", {
        windows: [
          { weekday: 1, startMinutes: 540, endMinutes: 720 },
          { weekday: 1, startMinutes: 600, endMinutes: 900 },
        ],
      }),
    ).rejects.toThrow();
    expect(updateDefaultAvailability).not.toHaveBeenCalled();
  });

  it("respond_to_calendar_invitation answers through the mailbox's provider", async () => {
    const emailProvider = { name: "provider" };
    vi.mocked(createEmailProvider).mockResolvedValue(emailProvider as never);
    vi.mocked(respondToCalendarInvitation).mockResolvedValue({
      response: "declined",
      calendarSynced: false,
    });
    const { call } = setup();
    const result = await call("respond_to_calendar_invitation", {
      messageId: "m-1",
      response: "declined",
    });
    expect(respondToCalendarInvitation).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "acc-1",
        email: "owner@example.com",
        emailProvider,
        messageId: "m-1",
        response: "declined",
        // An organiser other than the sender must be confirmed first.
        confirmOrganizer: { organizer: undefined },
      }),
    );
    expect(result).toMatchObject({
      response: "declined",
      calendarSynced: false,
    });
  });

  it("read_assistant_chat returns text oldest first and tool steps by name", async () => {
    prisma.chat.findFirst.mockResolvedValue({
      id: "chat-1",
      name: "Inbox cleanup",
      messages: [
        {
          role: "assistant",
          createdAt: new Date("2026-12-16T10:01:00Z"),
          parts: [
            { type: "tool-searchInbox", state: "output-available" },
            { type: "text", text: "Archived 12 newsletters." },
          ],
        },
        {
          role: "user",
          createdAt: new Date("2026-12-16T10:00:00Z"),
          parts: [{ type: "text", text: "Clean up newsletters" }],
        },
      ],
    } as never);
    const { call } = setup();
    const result = await call("read_assistant_chat", { chatId: "chat-1" });
    expect(prisma.chat.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "chat-1", emailAccountId: "acc-1", deletedAt: null },
      }),
    );
    expect(result.messages).toEqual([
      {
        role: "user",
        createdAt: "2026-12-16T10:00:00.000Z",
        text: "Clean up newsletters",
      },
      {
        role: "assistant",
        createdAt: "2026-12-16T10:01:00.000Z",
        text: "Archived 12 newsletters.",
        tools: ["searchInbox"],
      },
    ]);
  });
});

function setMailboxTools(enabled: boolean) {
  (env as { MCP_MAILBOX_TOOLS_ENABLED: boolean }).MCP_MAILBOX_TOOLS_ENABLED =
    enabled;
}
