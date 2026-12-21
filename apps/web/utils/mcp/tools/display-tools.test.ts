import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { env } from "@/env";
import { createEmailProvider } from "@/utils/email/provider";
import { listRecentOpens } from "@/utils/email/sent-message-open/recent-opens";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import type { McpToolContext } from "@/utils/mcp/tools/context";
import { registerDisplayTools } from "./display-tools";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/env", async (importActual) => {
  const actual = await importActual<typeof import("@/env")>();
  return { env: { ...actual.env, MCP_MAILBOX_TOOLS_ENABLED: true } };
});
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock(
  "@/utils/email/sent-message-open/recent-opens",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/utils/email/sent-message-open/recent-opens")
    >()),
    listRecentOpens: vi.fn(),
  }),
);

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
    { scope: string; handler: Handler; spec?: { annotations?: unknown } }
  >();
  const ctx = {
    server: {
      registerTool: vi.fn(
        (name: string, spec: { annotations?: unknown }, handler: Handler) => {
          tools.set(name, { ...tools.get(name)!, handler, spec });
        },
      ),
    },
    userId: "user-1",
    scopes: ["mcp:read"],
    logger,
    runTool: (name: string, scope: string, handler: Handler) => {
      tools.set(name, { scope, handler });
      return handler;
    },
  } as unknown as McpToolContext;
  registerDisplayTools(ctx);
  return tools;
}

function setMailboxTools(enabled: boolean) {
  (env as { MCP_MAILBOX_TOOLS_ENABLED: boolean }).MCP_MAILBOX_TOOLS_ENABLED =
    enabled;
}

describe("registerDisplayTools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setMailboxTools(true);
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount);
    vi.mocked(listRecentOpens).mockResolvedValue({
      readStatusEnabled: true,
      opens: [
        {
          messageId: "message-1",
          threadId: "thread-1",
          subject: "Proposal",
          recipients: "Ada <ada@example.com>",
          firstOpenedAt: "2026-12-10T09:00:00.000Z",
          lastOpenedAt: "2026-12-12T15:30:00.000Z",
          openCount: 2,
        },
      ],
    });
  });

  it("registers every display tool with its scope", () => {
    const scopes = Object.fromEntries(
      [...register()].map(([name, { scope }]) => [name, scope]),
    );
    expect(scopes).toEqual({ list_recent_opens: "mcp:read" });
  });

  it("marks list_recent_opens read-only", () => {
    expect(register().get("list_recent_opens")?.spec?.annotations).toEqual(
      expect.objectContaining({ readOnlyHint: true, destructiveHint: false }),
    );
  });

  it("registers nothing when the mailbox tools are off", () => {
    setMailboxTools(false);
    expect([...register().keys()]).toEqual([]);
  });

  it("lists the selected mailbox's recent opens", async () => {
    const tool = register().get("list_recent_opens");
    const result = await tool?.handler({
      emailAddress: "owner@example.com",
      limit: 10,
    });

    expect(resolveMcpEmailAccount).toHaveBeenCalledWith({
      userId: "user-1",
      emailAccountId: undefined,
      emailAddress: "owner@example.com",
    });
    expect(listRecentOpens).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId: "acc-1", limit: 10 }),
    );
    expect(result).toEqual({
      emailAccount,
      readStatusEnabled: true,
      opens: [expect.objectContaining({ subject: "Proposal", openCount: 2 })],
    });
  });

  it("uses the default limit and reads the mailbox through the account's provider", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue("provider" as never);
    await register().get("list_recent_opens")?.handler({});

    const call = vi.mocked(listRecentOpens).mock.calls[0][0];
    expect(call.limit).toBe(50);
    await expect(call.getProvider?.()).resolves.toBe("provider");
    expect(createEmailProvider).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId: "acc-1", provider: "google" }),
    );
  });
});
