import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { createEmailProvider } from "@/utils/email/provider";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import type { McpToolContext } from "@/utils/mcp/tools/context";
import { assertHasAiAccess } from "@/utils/premium/limits";
import { getThreadSummary } from "@/utils/thread-summary/get-thread-summary";
import { registerReaderTools } from "./reader-tools";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/premium/limits", () => ({ assertHasAiAccess: vi.fn() }));
vi.mock("@/utils/thread-summary/get-thread-summary", () => ({
  getThreadSummary: vi.fn(),
}));

const logger = createTestLogger();
const emailAccount = {
  id: "acc-1",
  email: "owner@example.com",
  name: null,
  provider: "google",
};
const provider = { getThread: vi.fn() };

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

function register() {
  const tools = new Map<string, { scope: string; handler: Handler }>();
  const ctx = {
    server: { registerTool: vi.fn() },
    userId: "user-1",
    scopes: ["mcp:read"],
    logger,
    runTool: (name: string, scope: string, handler: Handler) => {
      tools.set(name, { scope, handler });
      return handler;
    },
  } as unknown as McpToolContext;
  registerReaderTools(ctx);
  return tools;
}

function call(name: string, args: Record<string, unknown>) {
  const tool = register().get(name);
  if (!tool) throw new Error(`Tool not registered: ${name}`);
  return tool.handler(args);
}

describe("registerReaderTools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.user.findUnique.mockResolvedValue({ aiApiKey: null } as never);
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount);
    vi.mocked(createEmailProvider).mockResolvedValue(provider as never);
  });

  it("registers every reader tool with its scope", () => {
    const scopes = Object.fromEntries(
      [...register()].map(([name, { scope }]) => [name, scope]),
    );
    expect(scopes).toEqual({ summarize_thread: "mcp:read" });
  });

  it("summarizes a thread on request, short ones included", async () => {
    vi.mocked(getThreadSummary).mockResolvedValue({
      status: "ready",
      summary: "The supplier confirmed delivery for Friday.",
      lastMessageId: "msg-3",
      cached: false,
    });

    const result = await call("summarize_thread", { threadId: "thread-1" });

    expect(getThreadSummary).toHaveBeenCalledWith({
      emailAccountId: "acc-1",
      emailProvider: provider,
      threadId: "thread-1",
      automatic: false,
    });
    expect(result).toEqual({
      emailAccount,
      threadId: "thread-1",
      summary: "The supplier confirmed delivery for Friday.",
      lastMessageId: "msg-3",
      cached: false,
    });
  });

  it("checks AI access before it reads the mailbox", async () => {
    vi.mocked(assertHasAiAccess).mockRejectedValueOnce(
      new Error("Please upgrade for AI access"),
    );

    await expect(
      call("summarize_thread", { threadId: "thread-1" }),
    ).rejects.toThrow("Please upgrade for AI access");
    expect(resolveMcpEmailAccount).not.toHaveBeenCalled();
    expect(getThreadSummary).not.toHaveBeenCalled();
  });

  it("reports a thread that produced no summary", async () => {
    vi.mocked(getThreadSummary).mockResolvedValue({
      status: "skipped",
      reason: "short",
    });

    await expect(
      call("summarize_thread", { threadId: "thread-1" }),
    ).rejects.toThrow("could not be summarized");
  });
});
