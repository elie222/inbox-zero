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
  archiveThreadWithLabel: vi.fn(),
  getFolders: vi.fn(),
  moveThreadToFolder: vi.fn(),
  getMessageSourcePrefix: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  provider.name = "google";
  vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount as never);
  vi.mocked(createEmailProvider).mockResolvedValue(provider as never);
  provider.getThread.mockImplementation(async (id: string) =>
    id === "missing" ? { id, messages: [] } : thread(id, ["m1", "m2"], ["L9"]),
  );
});

describe("moveThreadsForMcp", () => {
  it("labels and archives a Gmail thread in one change", async () => {
    provider.getLabels.mockResolvedValue([{ id: "L9", name: "Receipts" }]);
    const result = await moveThreadsForMcp({
      userId,
      logger,
      threadIds: ["t1"],
      target: "receipts",
    });
    expect(provider.archiveThreadWithLabel).toHaveBeenCalledWith(
      "t1",
      "owner@example.com",
      "L9",
    );
    expect(result.target).toEqual({
      kind: "label",
      id: "L9",
      name: "Receipts",
    });
    expect(result.applied).toBe(1);
  });

  it("does not count a Gmail thread whose messages stayed in the inbox", async () => {
    provider.getLabels.mockResolvedValue([{ id: "L9", name: "Receipts" }]);
    provider.getThread.mockResolvedValue(thread("t1", ["m1", "m2"], ["INBOX"]));
    const result = await moveThreadsForMcp({
      userId,
      logger,
      threadIds: ["t1"],
      target: "Receipts",
    });
    expect(result.applied).toBe(0);
    expect(result.threads[0]).toMatchObject({
      ok: false,
      error: "Only 0 of the thread's 2 messages were moved.",
    });
  });

  it("does not count an Outlook thread whose move the provider rejected", async () => {
    provider.name = "microsoft";
    provider.getFolders.mockResolvedValue([folder("f1", "Projects")]);
    provider.moveThreadToFolder.mockRejectedValueOnce(
      new Error("Thread not found in the selected mailbox."),
    );
    const result = await moveThreadsForMcp({
      userId,
      logger,
      threadIds: ["t1", "t2"],
      target: "Projects",
    });
    expect(provider.moveThreadToFolder).toHaveBeenCalledWith(
      "t1",
      "owner@example.com",
      "f1",
      { requireMoved: true },
    );
    expect(result).toMatchObject({ applied: 1, failed: 1 });
  });

  it("changes nothing when the Gmail label is unknown", async () => {
    provider.getLabels.mockResolvedValue([]);
    await expect(
      moveThreadsForMcp({ userId, logger, threadIds: ["t1"], target: "Nope" }),
    ).rejects.toThrow('Unknown label "Nope"');
    expect(provider.archiveThreadWithLabel).not.toHaveBeenCalled();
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
      { requireMoved: true },
    );
    expect(result.target).toMatchObject({ kind: "folder", id: "f2" });

    await expect(
      moveThreadsForMcp({ userId, logger, threadIds: ["t1"], target: "acme" }),
    ).rejects.toThrow("Several folders");
  });

  it("prefers a full path over a folder of the same name deeper down", async () => {
    provider.name = "microsoft";
    provider.getFolders.mockResolvedValue([
      folder("f1", "Projects"),
      folder("f2", "Clients", [folder("f3", "Projects")]),
      folder("f4", "A/B"),
      folder("f5", "A", [folder("f6", "B")]),
    ]);
    const movedTo = async (target: string) => {
      const result = await moveThreadsForMcp({
        userId,
        logger,
        threadIds: ["t1"],
        target,
      });
      return result.target.id;
    };

    expect(await movedTo("Projects")).toBe("f1");
    expect(await movedTo("Clients/Projects")).toBe("f3");
    expect(await movedTo("A/B")).toBe("f4");
    expect(await movedTo("A ⦙ B")).toBe("f6");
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
    expect(provider.archiveThreadWithLabel).toHaveBeenCalledTimes(2);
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
  it("asks the provider for no more than the cap", async () => {
    provider.getMessageSourcePrefix.mockResolvedValue({
      source: Buffer.from("x".repeat(1000)),
      sizeBytes: 5000,
      truncated: true,
    });
    const result = await getMessageSourceForMcp({
      userId,
      logger,
      messageId: "m1",
      maxBytes: 1000,
    });
    expect(provider.getMessageSourcePrefix).toHaveBeenCalledWith("m1", 1000);
    expect(result).toMatchObject({
      sizeBytes: 5000,
      truncated: true,
      encoding: "utf8",
    });
    expect(result.source).toHaveLength(1000);
  });

  it("returns a source in another charset as exact base64", async () => {
    const latin1 = Buffer.from([0x43, 0x61, 0x66, 0xe9]);
    provider.getMessageSourcePrefix.mockResolvedValue({
      source: latin1,
      sizeBytes: 4,
      truncated: false,
    });
    const result = await getMessageSourceForMcp({
      userId,
      logger,
      messageId: "m1",
    });
    expect(result.encoding).toBe("base64");
    expect(Buffer.from(result.source, "base64")).toEqual(latin1);
  });

  it("drops a character the cap cut in two instead of garbling it", async () => {
    const cut = Buffer.from("Grüße").subarray(0, 5);
    provider.getMessageSourcePrefix.mockResolvedValue({
      source: cut,
      sizeBytes: 7,
      truncated: true,
    });
    const result = await getMessageSourceForMcp({
      userId,
      logger,
      messageId: "m1",
      maxBytes: 1000,
    });
    expect(result).toMatchObject({ encoding: "utf8", source: "Grü" });
  });
});

describe("translateThreadForMcp", () => {
  beforeEach(() => {
    vi.mocked(translateThreadMessages).mockImplementation(
      async ({ messageIds, subject }) => ({
        subject: `de:${subject}`,
        // Like the helper, a message the mailbox did not return comes back
        // blank.
        messages: messageIds.map((id) =>
          id === "m3"
            ? { id, text: "", sourceLanguage: null }
            : { id, text: `de:${id}`, sourceLanguage: "en" },
        ),
        missingIds: messageIds.filter((id) => id === "m3"),
      }),
    );
  });

  it("translates every message of a long thread in batches, oldest first", async () => {
    const ids = Array.from({ length: 21 }, (_, index) => `m${index}`);
    const conversation = thread("t1", ids);
    conversation.messages[0].headers.subject = "Original";
    provider.getThread.mockResolvedValue(conversation);

    const result = await translateThreadForMcp({
      userId,
      logger,
      threadId: "t1",
      targetLanguage: "de",
    });

    expect(provider.getThread).toHaveBeenCalledWith("t1", { complete: true });
    const calls = vi.mocked(translateThreadMessages).mock.calls;
    expect(calls.map(([call]) => call.messageIds)).toEqual([
      ids.slice(0, 19),
      ids.slice(19),
    ]);
    expect(calls[0][0].subject).toBe("Original");
    // A message deleted since the read may leave a batch empty.
    expect(calls.every(([call]) => call.allowNoneFound === true)).toBe(true);
    expect(result.subject).toBe("de:Original");
    expect(result.messages).toHaveLength(21);
    expect(result.messages.find((message) => message.id === "m3")).toEqual(
      expect.objectContaining({ text: "", sourceLanguage: null }),
    );
    expect(result.messages.find((message) => message.id === "m4")).toEqual(
      expect.objectContaining({ text: "de:m4", sourceLanguage: "en" }),
    );
    expect(result.note).toBe(
      "1 of them could not be read from the mailbox, so they are untranslated: m3.",
    );
  });

  it("keeps the conversation subject when only the latest messages are translated", async () => {
    const ids = Array.from({ length: 105 }, (_, index) => `m${index}`);
    const conversation = thread("t1", ids);
    conversation.messages[0].headers.subject = "Original";
    provider.getThread.mockResolvedValue(conversation);

    const result = await translateThreadForMcp({
      userId,
      logger,
      threadId: "t1",
      targetLanguage: "de",
    });

    const calls = vi.mocked(translateThreadMessages).mock.calls;
    expect(calls[0][0].messageIds[0]).toBe("m5");
    expect(calls[0][0].subject).toBe("Original");
    expect(result.messages).toHaveLength(100);
    expect(result.note).toContain("Only the latest 100 of 105 messages");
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

function message(
  id: string,
  threadId: string,
  labelIds: string[] = [],
): ParsedMessage {
  return {
    id,
    threadId,
    labelIds,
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

function thread(threadId: string, messageIds: string[], labelIds?: string[]) {
  return {
    id: threadId,
    snippet: "",
    messages: messageIds.map((id) => message(id, threadId, labelIds)),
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
