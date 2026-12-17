import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { env } from "@/env";
import { countInboxOlderThan } from "@/utils/bulk-actions/count";
import { startGetMeToZero, undoBulkRun } from "@/utils/bulk-actions/runs";
import { createEmailProvider } from "@/utils/email/provider";
import { notifyMailboxChanged } from "@/utils/mailbox-push";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import type { McpToolContext } from "@/utils/mcp/tools/context";
import { moveToSplit } from "@/utils/split-inbox/move-to-split";
import { registerBulkTools } from "./bulk-tools";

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
vi.mock("@/utils/bulk-actions/count", () => ({
  countInboxOlderThan: vi.fn(),
}));
vi.mock("@/utils/bulk-actions/runs", () => ({
  startGetMeToZero: vi.fn(),
  undoBulkRun: vi.fn(),
}));
vi.mock("@/utils/split-inbox/move-to-split", async (importActual) => ({
  ...(await importActual<typeof import("@/utils/split-inbox/move-to-split")>()),
  moveToSplit: vi.fn(),
}));
vi.mock("@/utils/mailbox-push", () => ({ notifyMailboxChanged: vi.fn() }));

const logger = createTestLogger();
const emailAccount = {
  id: "acc-1",
  email: "owner@example.com",
  name: null,
  provider: "google",
};
const provider = { name: "google" };

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

function register() {
  const tools = new Map<string, { scope: string; handler: Handler }>();
  const ctx = {
    server: {
      registerTool: vi.fn((name: string, _spec: unknown, handler: Handler) => {
        tools.set(name, { ...tools.get(name)!, handler });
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
  registerBulkTools(ctx);
  return tools;
}

function call(name: string, args: Record<string, unknown>) {
  const tool = register().get(name);
  if (!tool) throw new Error(`Tool not registered: ${name}`);
  return tool.handler(args);
}

function setMailboxTools(enabled: boolean) {
  (env as { MCP_MAILBOX_TOOLS_ENABLED: boolean }).MCP_MAILBOX_TOOLS_ENABLED =
    enabled;
}

describe("registerBulkTools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setMailboxTools(true);
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount);
    vi.mocked(createEmailProvider).mockResolvedValue(provider as never);
  });

  it("registers every bulk tool with its scope", () => {
    const scopes = Object.fromEntries(
      [...register()].map(([name, { scope }]) => [name, scope]),
    );
    expect(scopes).toEqual({
      archive_older_than: "mcp:write",
      restore_bulk_archive: "mcp:write",
      move_to_split: "mcp:write",
    });
  });

  it("registers nothing when the mailbox tools are off", () => {
    setMailboxTools(false);
    expect([...register().keys()]).toEqual([]);
  });

  it("only counts on a dry run", async () => {
    vi.mocked(countInboxOlderThan).mockResolvedValue({
      count: 42,
      complete: true,
    });

    const result = await call("archive_older_than", {
      age: "1m",
      dryRun: true,
    });

    expect(result).toMatchObject({ dryRun: true, age: "1m", count: 42 });
    expect(countInboxOlderThan).toHaveBeenCalledWith(
      expect.objectContaining({ includeStarred: false }),
    );
    expect(startGetMeToZero).not.toHaveBeenCalled();
  });

  it("starts a run and returns its batch id", async () => {
    vi.mocked(startGetMeToZero).mockResolvedValue({ runId: "run-1" });

    const result = await call("archive_older_than", {
      age: "1w",
      includeStarred: true,
    });

    expect(result).toMatchObject({ batchId: "run-1", status: "running" });
    expect(startGetMeToZero).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "acc-1",
        age: "1w",
        includeStarred: true,
        description: "Get Me To Zero: older than 1 week",
      }),
    );
  });

  it("rejects an unknown age", async () => {
    await expect(call("archive_older_than", { age: "5y" })).rejects.toThrow(
      /age/,
    );
  });

  it("undoes a run by its batch id", async () => {
    vi.mocked(undoBulkRun).mockResolvedValue({
      runId: "run-1",
      status: "undoing",
    });

    const result = await call("restore_bulk_archive", { batchId: "run-1" });

    expect(undoBulkRun).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId: "acc-1", runId: "run-1" }),
    );
    expect(result).toMatchObject({ batchId: "run-1", status: "undoing" });
  });

  it("moves a sender to Other and refreshes open mail views", async () => {
    vi.mocked(moveToSplit).mockResolvedValue({
      target: "other",
      scope: "sender",
      from: "news@vendor.example",
      movedMessages: 3,
      more: false,
    });

    const result = await call("move_to_split", {
      target: "other",
      by: "sender",
      sender: "news@vendor.example",
    });

    expect(moveToSplit).toHaveBeenCalledWith(
      expect.objectContaining({
        target: "other",
        scope: "sender",
        sender: "news@vendor.example",
        ownerEmail: "owner@example.com",
        emailAccountId: "acc-1",
      }),
    );
    expect(notifyMailboxChanged).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId: "acc-1" }),
    );
    expect(result).toMatchObject({ movedMessages: 3 });
  });

  it("needs a thread for a conversation move", async () => {
    await expect(
      call("move_to_split", { target: "important", by: "thread" }),
    ).rejects.toThrow(/threadId/);
    expect(moveToSplit).not.toHaveBeenCalled();
  });
});
