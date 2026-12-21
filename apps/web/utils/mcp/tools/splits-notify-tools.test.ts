import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import type { McpToolContext } from "@/utils/mcp/tools/context";
import {
  getNotificationSettings,
  updateNotificationSettings,
} from "@/utils/notifications/notification-settings";
import { registerSplitsNotifyTools } from "./splits-notify-tools";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/notifications/notification-settings", async (importActual) => {
  const actual =
    await importActual<
      typeof import("@/utils/notifications/notification-settings")
    >();
  return {
    ...actual,
    getNotificationSettings: vi.fn(),
    updateNotificationSettings: vi.fn(),
  };
});

const logger = createTestLogger();
const emailAccount = {
  id: "acc-1",
  email: "owner@example.com",
  name: null,
  provider: "google",
};
const settings = {
  mode: "SPLITS" as const,
  splits: [{ id: "split-1", name: "Billing", notify: true }],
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
    scopes: ["mcp:read", "mcp:write"],
    logger,
    runTool: (name: string, scope: string, handler: Handler) => {
      tools.set(name, { scope, handler });
      return handler;
    },
  } as unknown as McpToolContext;
  registerSplitsNotifyTools(ctx);
  return tools;
}

function call(name: string, args: Record<string, unknown>) {
  const tool = register().get(name);
  if (!tool) throw new Error(`Tool not registered: ${name}`);
  return tool.handler(args);
}

describe("registerSplitsNotifyTools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount);
    vi.mocked(getNotificationSettings).mockResolvedValue(settings);
    vi.mocked(updateNotificationSettings).mockResolvedValue(settings);
  });

  it("registers each tool with its scope", () => {
    const scopes = Object.fromEntries(
      [...register()].map(([name, { scope }]) => [name, scope]),
    );
    expect(scopes).toEqual({
      get_notification_settings: "mcp:read",
      update_notification_settings: "mcp:write",
    });
  });

  it("reads the settings of the selected mailbox", async () => {
    await expect(
      call("get_notification_settings", { emailAddress: "owner@example.com" }),
    ).resolves.toEqual({ emailAccount, ...settings });
    expect(resolveMcpEmailAccount).toHaveBeenCalledWith({
      userId: "user-1",
      emailAccountId: undefined,
      emailAddress: "owner@example.com",
    });
    expect(getNotificationSettings).toHaveBeenCalledWith({
      emailAccountId: "acc-1",
    });
  });

  it("sets the mode and the splits through the app's own helper", async () => {
    await call("update_notification_settings", {
      mode: "SPLITS",
      splitIds: ["split-1"],
    });
    expect(updateNotificationSettings).toHaveBeenCalledWith({
      emailAccountId: "acc-1",
      mode: "SPLITS",
      splitIds: ["split-1"],
    });
  });

  it("keeps the chosen splits when none are given", async () => {
    await call("update_notification_settings", { mode: "OFF" });
    expect(updateNotificationSettings).toHaveBeenCalledWith({
      emailAccountId: "acc-1",
      mode: "OFF",
      splitIds: undefined,
    });
  });

  it("rejects an unknown mode before changing anything", async () => {
    await expect(
      call("update_notification_settings", { mode: "LOUD" }),
    ).rejects.toThrow();
    expect(updateNotificationSettings).not.toHaveBeenCalled();
  });
});
