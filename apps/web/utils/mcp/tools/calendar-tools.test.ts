import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { createEventForAccount } from "@/utils/calendar/create-event";
import { getShareAvailability } from "@/utils/calendar/share-availability";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import type { McpToolContext } from "@/utils/mcp/tools/context";
import { registerCalendarTools } from "./calendar-tools";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/calendar/create-event", async (importActual) => ({
  ...(await importActual<typeof import("@/utils/calendar/create-event")>()),
  createEventForAccount: vi.fn(),
}));
vi.mock("@/utils/calendar/share-availability", async (importActual) => ({
  ...(await importActual<
    typeof import("@/utils/calendar/share-availability")
  >()),
  getShareAvailability: vi.fn(),
}));

const emailAccount = {
  id: "acc-1",
  email: "owner@example.com",
  name: null,
  provider: "google",
};

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

function register() {
  const tools = new Map<
    string,
    { scope: string; handler: Handler; spec?: { annotations?: unknown } }
  >();
  const ctx = {
    server: {
      registerTool: vi.fn(
        (name: string, spec: { annotations?: unknown }, handler: Handler) => {
          tools.set(name, { ...tools.get(name)!, spec, handler });
        },
      ),
    },
    userId: "user-1",
    scopes: ["mcp:read", "mcp:write", "mcp:send"],
    logger: createTestLogger(),
    runTool: (name: string, scope: string, handler: Handler) => {
      tools.set(name, { scope, handler });
      return handler;
    },
  } as unknown as McpToolContext;
  registerCalendarTools(ctx);
  return tools;
}

function call(name: string, args: Record<string, unknown>) {
  const tool = register().get(name);
  if (!tool) throw new Error(`Tool not registered: ${name}`);
  return tool.handler(args) as Promise<Record<string, unknown>>;
}

describe("registerCalendarTools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount);
  });

  it("registers each tool with its scope", () => {
    const scopes = Object.fromEntries(
      [...register()].map(([name, { scope }]) => [name, scope]),
    );
    expect(scopes).toEqual({
      // The calendar emails invitations as soon as the event exists.
      create_calendar_event: "mcp:send",
      get_free_slots: "mcp:read",
    });
  });

  // Its invitations leave at once and can't be recalled, as with send_email.
  it("marks get_free_slots read-only and create_calendar_event destructive", () => {
    const tools = register();
    expect(tools.get("get_free_slots")?.spec?.annotations).toMatchObject({
      readOnlyHint: true,
    });
    expect(tools.get("create_calendar_event")?.spec?.annotations).toMatchObject(
      { readOnlyHint: false, destructiveHint: true },
    );
  });

  it("creates the event on the resolved account without passing the selector on", async () => {
    vi.mocked(createEventForAccount).mockResolvedValue({
      id: "evt-1",
      provider: "google",
      eventUrl: null,
      videoConferenceLink: null,
      start: "2026-12-18T13:00:00.000Z",
      end: "2026-12-18T14:00:00.000Z",
      timeZone: "Europe/Berlin",
      invited: ["guest@example.com"],
    });

    const result = await call("create_calendar_event", {
      emailAddress: "owner@example.com",
      title: "Project review",
      start: "2026-12-18T14:00",
      end: "2026-12-18T15:00",
      timeZone: "Europe/Berlin",
      attendees: [{ email: "guest@example.com" }],
    });

    expect(resolveMcpEmailAccount).toHaveBeenCalledWith({
      userId: "user-1",
      emailAccountId: undefined,
      emailAddress: "owner@example.com",
    });
    expect(createEventForAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "acc-1",
        input: {
          title: "Project review",
          start: "2026-12-18T14:00",
          end: "2026-12-18T15:00",
          timeZone: "Europe/Berlin",
          attendees: [{ email: "guest@example.com" }],
        },
      }),
    );
    expect(result).toMatchObject({ event: { id: "evt-1" } });
  });

  it("rejects an event without a valid time zone before writing", async () => {
    await expect(
      call("create_calendar_event", {
        title: "Review",
        start: "2026-12-18T14:00",
        end: "2026-12-18T15:00",
        timeZone: "Mars/Olympus",
      }),
    ).rejects.toThrow();
    expect(createEventForAccount).not.toHaveBeenCalled();
  });

  it("returns free slots for the requested days and length", async () => {
    vi.mocked(getShareAvailability).mockResolvedValue({
      timezone: "Europe/Berlin",
      workingHours: "default",
      calendarConnected: true,
      durationMinutes: 60,
      days: [],
      bookingLinks: [],
    });

    const result = await call("get_free_slots", {
      days: 3,
      durationMinutes: 60,
    });

    expect(getShareAvailability).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "acc-1",
        days: 3,
        durationMinutes: 60,
      }),
    );
    expect(result).toMatchObject({
      emailAccount,
      timezone: "Europe/Berlin",
      durationMinutes: 60,
    });
  });
});
