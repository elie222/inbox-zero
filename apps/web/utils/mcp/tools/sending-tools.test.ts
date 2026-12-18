import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import type { McpToolContext } from "@/utils/mcp/tools/context";
import { getSmartSendSuggestion } from "@/utils/smart-send/suggest";
import { registerSendingTools } from "./sending-tools";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/smart-send/suggest", () => ({
  getSmartSendSuggestion: vi.fn(),
}));

const logger = createTestLogger();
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
    { scope: string; handler: Handler; spec?: unknown }
  >();
  const ctx = {
    server: {
      registerTool: vi.fn((name: string, spec: unknown, handler: Handler) => {
        tools.set(name, { ...tools.get(name)!, handler, spec });
      }),
    },
    userId: "user-1",
    scopes: ["mcp:read"],
    logger,
    runTool: (name: string, scope: string, handler: Handler) => {
      tools.set(name, { scope, handler });
      return handler;
    },
  } as unknown as McpToolContext;
  registerSendingTools(ctx);
  return tools;
}

describe("registerSendingTools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount);
  });

  it("registers every sending tool with its scope", () => {
    const scopes = Object.fromEntries(
      [...register()].map(([name, { scope }]) => [name, scope]),
    );
    expect(scopes).toEqual({ get_smart_send_time: "mcp:read" });
  });

  it("marks get_smart_send_time read-only", () => {
    expect(register().get("get_smart_send_time")?.spec).toMatchObject({
      annotations: { readOnlyHint: true, destructiveHint: false },
    });
  });

  it("returns the shared helper's time and reason for the resolved mailbox", async () => {
    vi.mocked(getSmartSendSuggestion).mockResolvedValue({
      sendAt: new Date("2026-12-17T09:00:00.000Z"),
      timeZone: "Europe/Berlin",
      source: "history",
      hour: 10,
      samples: 12,
      peakSamples: 5,
      recipientCount: 1,
      reason: "They usually reply to you between 10:00 and 11:00",
      contacts: ["client@example.com"],
    });
    const result = await register()
      .get("get_smart_send_time")!
      .handler({
        emailAddress: "owner@example.com",
        recipients: ["Client <client@example.com>", 7],
        timeZone: "Europe/Berlin",
      });
    expect(resolveMcpEmailAccount).toHaveBeenCalledWith({
      userId: "user-1",
      emailAccountId: undefined,
      emailAddress: "owner@example.com",
    });
    expect(getSmartSendSuggestion).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "acc-1",
        recipients: ["Client <client@example.com>"],
        timeZone: "Europe/Berlin",
      }),
    );
    expect(result).toMatchObject({
      sendAt: "2026-12-17T09:00:00.000Z",
      reason: expect.stringContaining("10:00"),
      basedOn: "history",
      repliesConsidered: 12,
      repliesInSuggestedHour: 5,
      recipients: ["client@example.com"],
    });
  });
});
