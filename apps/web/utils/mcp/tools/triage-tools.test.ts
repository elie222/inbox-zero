import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { createEmailProvider } from "@/utils/email/provider";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { translateThreadMessages } from "@/utils/ai/translate-thread";
import type { ParsedMessage } from "@/utils/types";
import type { McpToolContext } from "@/utils/mcp/tools/context";
import {
  getMessageSourceForMcp,
  listFoldersForMcp,
  moveThreadsForMcp,
  registerTriageTools,
  translateThreadForMcp,
} from "./triage-tools";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/premium/limits", () => ({ assertHasAiAccess: vi.fn() }));
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/ai/translate-thread", () => ({
  translateThreadMessages: vi.fn(),
}));

const logger = createTestLogger();
const userId = "user-1";
const emailAccount = {
  id: "acc-1",
  email: "owner@example.com",
  provider: "google",
};
const provider = {
  name: "google" as "google" | "microsoft",
  getThread: vi.fn(),
  getLabels: vi.fn(),
  labelMessage: vi.fn(),
  archiveThread: vi.fn(),
  getFolders: vi.fn(),
  moveThreadToFolder: vi.fn(),
  getMessageSource: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  provider.name = "google";
  vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount as never);
  vi.mocked(createEmailProvider).mockResolvedValue(provider as never);
  provider.getThread.mockImplementation(async (id: string) =>
    id === "missing" ? { id, messages: [] } : thread(id, ["m1", "m2"]),
  );
});

describe("moveThreadsForMcp", () => {
  it("labels every message and archives on Gmail", async () => {
    provider.getLabels.mockResolvedValue([{ id: "L9", name: "Receipts" }]);
    const result = await moveThreadsForMcp({
      userId,
      logger,
      threadIds: ["t1"],
      target: "receipts",
    });
    expect(provider.labelMessage).toHaveBeenCalledTimes(2);
    expect(provider.labelMessage).toHaveBeenCalledWith({
      messageId: "m1",
      labelId: "L9",
      labelName: "Receipts",
    });
    expect(provider.archiveThread).toHaveBeenCalledWith(
      "t1",
      "owner@example.com",
    );
    expect(result.target).toEqual({
      kind: "label",
      id: "L9",
      name: "Receipts",
    });
  });

  it("changes nothing when the Gmail label is unknown", async () => {
    provider.getLabels.mockResolvedValue([]);
    await expect(
      moveThreadsForMcp({ userId, logger, threadIds: ["t1"], target: "Nope" }),
    ).rejects.toThrow('Unknown label "Nope"');
    expect(provider.archiveThread).not.toHaveBeenCalled();
  });

  it("moves to an Outlook folder by path and refuses an ambiguous name", async () => {
    provider.name = "microsoft";
    provider.getFolders.mockResolvedValue([
      folder("f1", "Projects", [folder("f2", "Acme"), folder("f3", "Beta")]),
      folder("f4", "Clients", [folder("f5", "Acme")]),
    ]);

    const result = await moveThreadsForMcp({
      userId,
      logger,
      threadIds: ["t1"],
      target: "Projects/Acme",
    });
    expect(provider.moveThreadToFolder).toHaveBeenCalledWith(
      "t1",
      "owner@example.com",
      "f2",
    );
    expect(result.target).toMatchObject({ kind: "folder", id: "f2" });

    await expect(
      moveThreadsForMcp({ userId, logger, threadIds: ["t1"], target: "acme" }),
    ).rejects.toThrow("Several folders");
  });

  it("reports a thread missing from the mailbox and still moves the rest", async () => {
    provider.getLabels.mockResolvedValue([{ id: "L9", name: "Receipts" }]);
    const result = await moveThreadsForMcp({
      userId,
      logger,
      threadIds: ["missing", "t1"],
      target: "Receipts",
    });
    expect(result.applied).toBe(1);
    expect(result.threads[0]).toMatchObject({ threadId: "missing", ok: false });
    expect(provider.archiveThread).toHaveBeenCalledTimes(1);
  });
});

describe("listFoldersForMcp", () => {
  it("points Gmail callers at list_labels", async () => {
    const result = await listFoldersForMcp({ userId, logger });
    expect(result.folders).toEqual([]);
    expect(result.note).toContain("list_labels");
    expect(provider.getFolders).not.toHaveBeenCalled();
  });
});

describe("getMessageSourceForMcp", () => {
  it("caps the returned source and says so", async () => {
    provider.getMessageSource.mockResolvedValue(Buffer.from("x".repeat(5000)));
    const result = await getMessageSourceForMcp({
      userId,
      logger,
      messageId: "m1",
      maxBytes: 1000,
    });
    expect(result.sizeBytes).toBe(5000);
    expect(result.truncated).toBe(true);
    expect(result.source).toHaveLength(1000);
  });
});

describe("translateThreadForMcp", () => {
  it("translates the latest 19 messages of the thread", async () => {
    const ids = Array.from({ length: 21 }, (_, index) => `m${index}`);
    provider.getThread.mockResolvedValue(thread("t1", ids));
    vi.mocked(translateThreadMessages).mockResolvedValue({
      subject: "Hallo",
      messages: [],
    });
    const result = await translateThreadForMcp({
      userId,
      logger,
      threadId: "t1",
      targetLanguage: "de",
    });
    expect(translateThreadMessages).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "acc-1",
        messageIds: ids.slice(2),
        targetLanguage: "de",
      }),
    );
    expect(result.note).toContain("latest 19 of 21");
  });
});

describe("registerTriageTools", () => {
  it("registers every tool, with reads on mcp:read and changes on mcp:write", () => {
    const registerTool = vi.fn();
    const runTool = vi.fn((_name, _scope, handler) => handler);
    registerTriageTools({
      server: { registerTool } as unknown as McpToolContext["server"],
      userId,
      scopes: ["mcp:read", "mcp:write"],
      logger,
      runTool: runTool as unknown as McpToolContext["runTool"],
    });
    const scopes = Object.fromEntries(
      runTool.mock.calls.map(([name, scope]) => [name, scope]),
    );
    expect(registerTool.mock.calls.map(([name]) => name)).toEqual(
      Object.keys(scopes),
    );
    expect(scopes).toEqual({
      move_thread: "mcp:write",
      list_folders: "mcp:read",
      get_mailbox_counts: "mcp:read",
      get_message_source: "mcp:read",
      translate_thread: "mcp:read",
    });
  });
});

function message(id: string, threadId: string): ParsedMessage {
  return {
    id,
    threadId,
    snippet: "",
    historyId: "",
    inline: [],
    headers: {
      from: "news@example.com",
      to: "owner@example.com",
      subject: `Subject ${threadId}`,
      date: "2026-11-20T08:00:00.000Z",
    },
    subject: `Subject ${threadId}`,
    date: "2026-11-20T08:00:00.000Z",
  };
}

function thread(threadId: string, messageIds: string[]) {
  return {
    id: threadId,
    snippet: "",
    messages: messageIds.map((id) => message(id, threadId)),
  };
}

type TestFolder = {
  id: string;
  displayName: string;
  childFolders: TestFolder[];
};

function folder(
  id: string,
  displayName: string,
  childFolders: TestFolder[] = [],
): TestFolder {
  return { id, displayName, childFolders };
}
