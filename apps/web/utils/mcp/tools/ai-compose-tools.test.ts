import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { env } from "@/env";
import { getReplySuggestions } from "@/utils/ai/reply/instant-replies";
import { createEmailProvider } from "@/utils/email/provider";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import type { McpToolContext } from "@/utils/mcp/tools/context";
import { assertHasAiAccess } from "@/utils/premium/limits";
import { registerAiComposeTools } from "./ai-compose-tools";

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
vi.mock("@/utils/premium/limits", () => ({ assertHasAiAccess: vi.fn() }));
vi.mock("@/utils/ai/reply/instant-replies", () => ({
  getReplySuggestions: vi.fn(),
}));

const logger = createTestLogger();
const emailAccount = {
  id: "acc-1",
  email: "owner@example.com",
  name: null,
  provider: "google",
};
const provider = { name: "google" };

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

function register(scopes: string[] = ["mcp:read"]) {
  const tools = new Map<string, { scope: string; handler: Handler }>();
  const ctx = {
    server: {
      registerTool: vi.fn((name: string, _spec: unknown, handler: Handler) => {
        const existing = tools.get(name);
        if (existing) tools.set(name, { ...existing, handler });
      }),
    },
    userId: "user-1",
    scopes,
    logger,
    runTool: (name: string, scope: string, handler: Handler) => {
      tools.set(name, { scope, handler });
      return handler;
    },
  } as unknown as McpToolContext;
  registerAiComposeTools(ctx);
  return tools;
}

function setMailboxTools(enabled: boolean) {
  (env as { MCP_MAILBOX_TOOLS_ENABLED: boolean }).MCP_MAILBOX_TOOLS_ENABLED =
    enabled;
}

describe("registerAiComposeTools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setMailboxTools(true);
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount);
    vi.mocked(createEmailProvider).mockResolvedValue(provider as never);
  });

  it("registers every AI compose tool with its scope", () => {
    const scopes = Object.fromEntries(
      [...register()].map(([name, { scope }]) => [name, scope]),
    );
    expect(scopes).toEqual({ get_reply_suggestions: "mcp:read" });
  });

  it("registers nothing when mailbox tools are off", () => {
    setMailboxTools(false);
    expect([...register().keys()]).toEqual([]);
  });

  it("returns the suggestions for the thread's latest message", async () => {
    vi.mocked(getReplySuggestions).mockResolvedValue({
      threadId: "thread-1",
      messageId: "message-9",
      suggestions: ["Yes, that works.", "Not this week.", "Can you say more?"],
      skipReason: null,
      cached: false,
    });

    const result = await register()
      .get("get_reply_suggestions")
      ?.handler({ threadId: "thread-1", emailAddress: "owner@example.com" });

    expect(assertHasAiAccess).toHaveBeenCalledWith({
      userId: "user-1",
      hasUserApiKey: false,
    });
    expect(getReplySuggestions).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "acc-1",
        emailProvider: provider,
        threadId: "thread-1",
      }),
    );
    expect(result).toEqual({
      emailAccount,
      threadId: "thread-1",
      messageId: "message-9",
      suggestions: ["Yes, that works.", "Not this week.", "Can you say more?"],
      skipReason: null,
    });
  });

  it("checks AI access before touching the mailbox", async () => {
    vi.mocked(assertHasAiAccess).mockRejectedValueOnce(
      new Error("Upgrade to use AI"),
    );

    await expect(
      register()
        .get("get_reply_suggestions")
        ?.handler({ threadId: "thread-1" }),
    ).rejects.toThrow("Upgrade to use AI");
    expect(resolveMcpEmailAccount).not.toHaveBeenCalled();
    expect(getReplySuggestions).not.toHaveBeenCalled();
  });

  it("passes on why a thread gets no suggestions", async () => {
    vi.mocked(getReplySuggestions).mockResolvedValue({
      threadId: "thread-2",
      messageId: "message-1",
      suggestions: [],
      skipReason: "sent_by_user",
      cached: false,
    });

    const result = await register()
      .get("get_reply_suggestions")
      ?.handler({ threadId: "thread-2" });

    expect(result).toMatchObject({
      suggestions: [],
      skipReason: "sent_by_user",
    });
  });
});
