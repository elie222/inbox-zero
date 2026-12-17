import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { createEmailProvider } from "@/utils/email/provider";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import type { McpToolContext } from "@/utils/mcp/tools/context";
import { encodeMutedCursor } from "@/utils/mute/mute";
import { DETAIL_CONCURRENCY, registerMuteTools } from "./mute-tools";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));

const logger = createTestLogger();
const emailAccount = {
  id: "acc-1",
  email: "owner@example.com",
  name: null,
  provider: "google",
};
const MUTED = { id: "Label_m", name: "Inbox Zero/Muted", type: "user" };

function thread(id: string) {
  return {
    id,
    messages: [
      {
        id: `${id}-m1`,
        threadId: id,
        subject: "Plans",
        headers: { from: "a@example.com", subject: "Plans" },
      },
    ],
  };
}

function makeProvider(overrides: Record<string, unknown> = {}) {
  return {
    getLabelByName: vi.fn(async () => MUTED),
    createLabel: vi.fn(async () => MUTED),
    getThread: vi.fn(async (id: string) => thread(id)),
    labelMessage: vi.fn(async () => ({})),
    archiveThread: vi.fn(async () => {}),
    markReadThread: vi.fn(async () => {}),
    removeThreadLabel: vi.fn(async () => {}),
    unarchiveThread: vi.fn(async () => {}),
    getLatestMessageInThread: vi.fn(async (id: string) => ({
      subject: `Subject ${id}`,
      headers: { from: "a@example.com" },
    })),
    ...overrides,
  };
}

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
  registerMuteTools(ctx);
  return tools;
}

function call(name: string, args: Record<string, unknown>) {
  const tool = register().get(name);
  if (!tool) throw new Error(`Tool not registered: ${name}`);
  return tool.handler(args) as Promise<Record<string, unknown>>;
}

describe("registerMuteTools", () => {
  let provider: ReturnType<typeof makeProvider>;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = makeProvider();
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount);
    vi.mocked(createEmailProvider).mockResolvedValue(provider as never);
    prisma.$transaction.mockResolvedValue([] as never);
  });

  it("registers every mute tool with its scope", () => {
    const scopes = Object.fromEntries(
      [...register()].map(([name, { scope }]) => [name, scope]),
    );
    expect(scopes).toEqual({
      mute_threads: "mcp:write",
      unmute_threads: "mcp:write",
      list_muted_threads: "mcp:read",
    });
  });

  it("mutes each thread: label, archive, read and record", async () => {
    const result = await call("mute_threads", { threadIds: ["t1", "t2"] });
    expect(result).toMatchObject({
      applied: 2,
      failed: 0,
      label: { id: "Label_m", name: "Inbox Zero/Muted" },
    });
    expect(provider.labelMessage).toHaveBeenCalledWith({
      messageId: "t1-m1",
      labelId: "Label_m",
      labelName: "Inbox Zero/Muted",
    });
    expect(provider.archiveThread).toHaveBeenCalledWith(
      "t2",
      "owner@example.com",
    );
    expect(provider.markReadThread).toHaveBeenCalledWith("t1", true);
    expect(prisma.mutedThread.upsert).toHaveBeenCalledTimes(2);
  });

  it("creates the Muted label on first use", async () => {
    provider.getLabelByName.mockResolvedValueOnce(null as never);
    await call("mute_threads", { threadIds: ["t1"] });
    expect(provider.createLabel).toHaveBeenCalledWith("Inbox Zero/Muted");
  });

  it("reports a thread that failed and still mutes the rest", async () => {
    provider.getThread.mockImplementation(async (id: string) => {
      if (id === "missing") throw new Error("Requested entity was not found.");
      return thread(id);
    });
    const result = await call("mute_threads", {
      threadIds: ["missing", "t1"],
    });
    expect(result).toMatchObject({ applied: 1, failed: 1 });
  });

  it("refuses more than 50 threads and a call without threads", async () => {
    await expect(
      call("mute_threads", {
        threadIds: Array.from({ length: 51 }, (_, i) => `t${i}`),
      }),
    ).rejects.toThrow("At most 50");
    await expect(call("mute_threads", {})).rejects.toThrow(
      "Give at least one thread ID.",
    );
  });

  it("unmutes without moving threads back to the inbox", async () => {
    const result = await call("unmute_threads", { threadIds: ["t1"] });
    expect(result).toMatchObject({ applied: 1, failed: 0 });
    expect(provider.removeThreadLabel).toHaveBeenCalledWith("t1", "Label_m");
    expect(provider.unarchiveThread).not.toHaveBeenCalled();
    expect(prisma.mutedThread.deleteMany).toHaveBeenCalledWith({
      where: { emailAccountId: "acc-1", threadId: { in: ["t1"] } },
    });
  });

  it("unmutes a recorded thread even when the label is gone", async () => {
    provider.getLabelByName.mockResolvedValue(null as never);
    await call("unmute_threads", { threadIds: ["t1"] });
    expect(provider.removeThreadLabel).not.toHaveBeenCalled();
    expect(prisma.mutedThread.deleteMany).toHaveBeenCalledOnce();
  });

  it("lists muted threads newest first with subject and sender", async () => {
    prisma.mutedThread.findMany.mockResolvedValue([
      { id: "r2", threadId: "t2", mutedAt: new Date("2026-01-02T00:00:00Z") },
      { id: "r1", threadId: "t1", mutedAt: new Date("2026-01-01T00:00:00Z") },
    ] as never);
    const result = await call("list_muted_threads", { limit: 1 });
    expect(prisma.mutedThread.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { emailAccountId: "acc-1" },
        orderBy: [{ mutedAt: "desc" }, { id: "desc" }],
        take: 2,
      }),
    );
    expect(result).toMatchObject({
      count: 1,
      threads: [
        {
          threadId: "t2",
          mutedAt: "2026-01-02T00:00:00.000Z",
          subject: "Subject t2",
          from: "a@example.com",
        },
      ],
      nextCursor: expect.any(String),
    });
  });

  it("leaves part of the mailbox's request limit free while adding details", async () => {
    prisma.mutedThread.findMany.mockResolvedValue(
      Array.from({ length: 10 }, (_, index) => ({
        id: `r${index}`,
        threadId: `t${index}`,
        mutedAt: new Date("2026-01-01T00:00:00Z"),
      })) as never,
    );
    let inFlight = 0;
    let mostInFlight = 0;
    provider.getLatestMessageInThread.mockImplementation(async (id: string) => {
      inFlight++;
      mostInFlight = Math.max(mostInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      return { subject: `Subject ${id}`, headers: { from: "a@example.com" } };
    });

    await call("list_muted_threads", { limit: 10 });

    expect(provider.getLatestMessageInThread).toHaveBeenCalledTimes(10);
    expect(mostInFlight).toBe(DETAIL_CONCURRENCY);
    expect(DETAIL_CONCURRENCY).toBeLessThan(4);
  });

  it("pages with the cursor it returned and refuses another", async () => {
    prisma.mutedThread.findMany.mockResolvedValue([] as never);
    const at = new Date("2026-01-02T00:00:00Z");
    await call("list_muted_threads", {
      cursor: encodeMutedCursor({ mutedAt: at, id: "r2" }),
    });
    expect(prisma.mutedThread.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          emailAccountId: "acc-1",
          OR: [{ mutedAt: { lt: at } }, { mutedAt: at, id: { lt: "r2" } }],
        },
      }),
    );
    await expect(
      call("list_muted_threads", { cursor: "soon" }),
    ).rejects.toThrow("cursor");
  });
});
