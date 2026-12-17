import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import {
  createMockEmailProvider,
  getMockParsedMessage,
} from "@/__tests__/mocks/email-provider.mock";
import { createTestLogger } from "@/__tests__/helpers";
import {
  clearMutedThreads,
  decodeMutedCursor,
  encodeMutedCursor,
  filedAwayCopy,
  getOrCreateMutedLabel,
  listMutedThreads,
  muteIncomingMessages,
  muteSyncedMessages,
  muteThread,
  recordMutedThreads,
  unmuteThread,
} from "@/utils/mute/mute";
import { findMutedLabelId, isThreadMuted } from "@/utils/mute/label";

vi.mock("@/utils/prisma");

const logger = createTestLogger();
const NOW = new Date("2026-01-10T12:00:00Z");
const MUTED_LABEL = { id: "Label_m", name: "Inbox Zero/Muted", type: "user" };

function reply(overrides: Parameters<typeof getMockParsedMessage>[0] = {}) {
  return getMockParsedMessage({
    id: "reply-1",
    threadId: "thread-1",
    labelIds: ["INBOX", "UNREAD"],
    internalDate: String(NOW.getTime() - 1000),
    ...overrides,
  });
}

describe("mute helpers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.$transaction).mockResolvedValue([] as never);
  });

  it("finds the Muted label in a list or a record of labels", () => {
    expect(findMutedLabelId([{ id: "1", name: "Work" }])).toBeNull();
    expect(findMutedLabelId([{ id: "2", name: "inbox zero/muted" }])).toBe("2");
    // A user's own label "Muted" is not the app's (Gmail refuses that name for a new label anyway).
    expect(findMutedLabelId([{ id: "3", name: "Muted" }])).toBeNull();
    expect(findMutedLabelId({ a: { id: "a", name: "Inbox Zero/Muted" } })).toBe(
      "a",
    );
    expect(findMutedLabelId(null)).toBeNull();
    expect(isThreadMuted([{ labelIds: ["x", "a"] }], "a")).toBe(true);
    expect(isThreadMuted([{ labelIds: ["x"] }], "a")).toBe(false);
    expect(isThreadMuted([{ labelIds: ["a"] }], null)).toBe(false);
  });

  it("creates the Muted label only when it is missing", async () => {
    const existing = createMockEmailProvider({
      getLabelByName: vi.fn().mockResolvedValue(MUTED_LABEL),
    });
    expect(await getOrCreateMutedLabel(existing)).toEqual(MUTED_LABEL);
    expect(existing.createLabel).not.toHaveBeenCalled();

    const missing = createMockEmailProvider({
      getLabelByName: vi.fn().mockResolvedValue(null),
      createLabel: vi.fn().mockResolvedValue(MUTED_LABEL),
    });
    expect(await getOrCreateMutedLabel(missing)).toEqual(MUTED_LABEL);
    expect(missing.createLabel).toHaveBeenCalledWith("Inbox Zero/Muted");
  });

  it("reads the label back when another mute created it first", async () => {
    const provider = createMockEmailProvider({
      getLabelByName: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(MUTED_LABEL),
      createLabel: vi.fn().mockRejectedValue(new Error("Label exists")),
    });
    expect(await getOrCreateMutedLabel(provider)).toEqual(MUTED_LABEL);
  });

  it("records and clears muted conversations", async () => {
    await recordMutedThreads({
      emailAccountId: "acc",
      threadIds: ["t1", "t1", "t2"],
    });
    expect(prisma.mutedThread.upsert).toHaveBeenCalledTimes(2);
    await clearMutedThreads({ emailAccountId: "acc", threadIds: ["t1"] });
    expect(prisma.mutedThread.deleteMany).toHaveBeenCalledWith({
      where: { emailAccountId: "acc", threadId: { in: ["t1"] } },
    });
    await recordMutedThreads({ emailAccountId: "acc", threadIds: [] });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("mutes a conversation: label, archive, read and record", async () => {
    const provider = createMockEmailProvider();
    await muteThread({
      emailAccountId: "acc",
      ownerEmail: "me@example.com",
      provider,
      threadId: "thread-1",
      messages: [{ id: "m1" }, { id: "m2" }],
      label: MUTED_LABEL,
    });
    expect(provider.labelMessage).toHaveBeenCalledTimes(2);
    expect(provider.archiveThread).toHaveBeenCalledWith(
      "thread-1",
      "me@example.com",
    );
    expect(provider.markReadThread).toHaveBeenCalledWith("thread-1", true);
    expect(prisma.mutedThread.upsert).toHaveBeenCalledOnce();
  });

  it("unmutes without moving the conversation back", async () => {
    const provider = createMockEmailProvider();
    await unmuteThread({
      emailAccountId: "acc",
      provider,
      threadId: "thread-1",
      label: MUTED_LABEL,
    });
    expect(provider.removeThreadLabel).toHaveBeenCalledWith(
      "thread-1",
      "Label_m",
    );
    expect(provider.unarchiveThread).not.toHaveBeenCalled();
    expect(prisma.mutedThread.deleteMany).toHaveBeenCalledOnce();
  });

  it("pages muted conversations newest first", async () => {
    const rows = [3, 2, 1].map((n) => ({
      id: `r${n}`,
      threadId: `t${n}`,
      mutedAt: new Date(NOW.getTime() - n),
    }));
    vi.mocked(prisma.mutedThread.findMany).mockResolvedValue(rows as never);
    const page = await listMutedThreads({ emailAccountId: "acc", limit: 2 });
    expect(page.threads).toEqual([
      { threadId: "t3", mutedAt: rows[0].mutedAt },
      { threadId: "t2", mutedAt: rows[1].mutedAt },
    ]);
    expect(decodeMutedCursor(page.nextCursor!)).toEqual({
      mutedAt: rows[1].mutedAt,
      id: "r2",
    });
  });

  it("lists every conversation once when one mute shares a time", async () => {
    // Shift+M on a selection mutes every conversation at the same moment.
    const mutedAt = new Date(NOW.getTime() - 1000);
    const table = [
      ...Array.from({ length: 30 }, (_, n) => ({
        id: `r${String(n).padStart(2, "0")}`,
        threadId: `t${n}`,
        mutedAt,
      })),
      { id: "zz", threadId: "older", mutedAt: new Date(NOW.getTime() - 5000) },
    ];
    vi.mocked(prisma.mutedThread.findMany).mockImplementation((async (args: {
      where: {
        OR?: [{ mutedAt: { lt: Date } }, { mutedAt: Date; id: { lt: string } }];
      };
      take: number;
    }) => {
      const after = args.where.OR;
      return table
        .filter(
          (row) =>
            !after ||
            row.mutedAt < after[0].mutedAt.lt ||
            (row.mutedAt.getTime() === after[1].mutedAt.getTime() &&
              row.id < after[1].id.lt),
        )
        .sort(
          (a, b) =>
            b.mutedAt.getTime() - a.mutedAt.getTime() || (a.id < b.id ? 1 : -1),
        )
        .slice(0, args.take);
    }) as never);

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 10; pages++) {
      const page = await listMutedThreads({
        emailAccountId: "acc",
        limit: 25,
        cursor,
      });
      seen.push(...page.threads.map((row) => row.threadId));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toHaveLength(table.length);
    expect(new Set(seen).size).toBe(table.length);
    expect(seen.at(-1)).toBe("older");
  });

  it("refuses a cursor it did not hand out", async () => {
    await expect(
      listMutedThreads({ emailAccountId: "acc", cursor: "not-a-cursor" }),
    ).rejects.toThrow("cursor");
    expect(
      decodeMutedCursor(encodeMutedCursor({ mutedAt: NOW, id: "x" })),
    ).toEqual({ mutedAt: NOW, id: "x" });
    expect(prisma.mutedThread.findMany).not.toHaveBeenCalled();
  });

  describe("muteIncomingMessages", () => {
    it("files away a reply that arrived after the mute", async () => {
      vi.mocked(prisma.mutedThread.findMany).mockResolvedValue([
        { threadId: "thread-1", mutedAt: new Date(NOW.getTime() - 30_000) },
      ] as never);
      const provider = createMockEmailProvider({
        getLabelByName: vi.fn().mockResolvedValue(MUTED_LABEL),
      });
      const muted = await muteIncomingMessages({
        emailAccountId: "acc",
        provider,
        messages: [reply(), reply({ id: "other", threadId: "thread-2" })],
        logger,
        now: NOW,
      });
      expect([...muted]).toEqual(["reply-1"]);
      expect(provider.archiveMessages).toHaveBeenCalledWith(["reply-1"]);
      expect(provider.markMessagesReadState).toHaveBeenCalledWith(
        ["reply-1"],
        true,
      );
      expect(provider.labelMessage).toHaveBeenCalledOnce();
    });

    it("ignores sent mail, drafts and conversations nobody muted", async () => {
      vi.mocked(prisma.mutedThread.findMany).mockResolvedValue([]);
      const provider = createMockEmailProvider();
      const muted = await muteIncomingMessages({
        emailAccountId: "acc",
        provider,
        messages: [reply(), reply({ id: "s", labelIds: ["SENT"] })],
        logger,
        now: NOW,
      });
      expect(muted.size).toBe(0);
      expect(prisma.mutedThread.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { emailAccountId: "acc", threadId: { in: ["thread-1"] } },
        }),
      );
      expect(provider.archiveMessages).not.toHaveBeenCalled();
    });

    it("leaves a conversation moved back by hand where it is", async () => {
      vi.mocked(prisma.mutedThread.findMany).mockResolvedValue([
        { threadId: "thread-1", mutedAt: NOW },
      ] as never);
      const provider = createMockEmailProvider();
      const muted = await muteIncomingMessages({
        emailAccountId: "acc",
        provider,
        messages: [reply({ internalDate: String(NOW.getTime() - 5000) })],
        logger,
        now: NOW,
      });
      expect(muted.size).toBe(0);
      expect(provider.archiveMessages).not.toHaveBeenCalled();
    });

    it("unmutes when the label was removed in the mail app", async () => {
      vi.mocked(prisma.mutedThread.findMany).mockResolvedValue([
        {
          threadId: "thread-1",
          mutedAt: new Date(NOW.getTime() - 10 * 60_000),
        },
      ] as never);
      const provider = createMockEmailProvider({
        getLabelByName: vi.fn().mockResolvedValue(MUTED_LABEL),
        getThreadMessages: vi
          .fn()
          .mockResolvedValue([reply({ id: "older", labelIds: [] })]),
      });
      const muted = await muteIncomingMessages({
        emailAccountId: "acc",
        provider,
        messages: [reply()],
        logger,
        now: NOW,
      });
      expect(muted.size).toBe(0);
      expect(prisma.mutedThread.deleteMany).toHaveBeenCalledWith({
        where: { emailAccountId: "acc", threadId: { in: ["thread-1"] } },
      });
      expect(provider.archiveMessages).not.toHaveBeenCalled();
    });

    it("keeps the mute while the label still marks older messages", async () => {
      vi.mocked(prisma.mutedThread.findMany).mockResolvedValue([
        {
          threadId: "thread-1",
          mutedAt: new Date(NOW.getTime() - 10 * 60_000),
        },
      ] as never);
      const provider = createMockEmailProvider({
        getLabelByName: vi.fn().mockResolvedValue(MUTED_LABEL),
        getThreadMessages: vi
          .fn()
          .mockResolvedValue([reply({ id: "older", labelIds: ["Label_m"] })]),
      });
      const muted = await muteIncomingMessages({
        emailAccountId: "acc",
        provider,
        messages: [reply()],
        logger,
        now: NOW,
      });
      expect([...muted]).toEqual(["reply-1"]);
      expect(prisma.mutedThread.deleteMany).not.toHaveBeenCalled();
    });

    it("does nothing more for a reply already filed away", async () => {
      vi.mocked(prisma.mutedThread.findMany).mockResolvedValue([
        { threadId: "thread-1", mutedAt: new Date(NOW.getTime() - 30_000) },
      ] as never);
      const provider = createMockEmailProvider({
        getLabelByName: vi.fn().mockResolvedValue(MUTED_LABEL),
      });
      const muted = await muteIncomingMessages({
        emailAccountId: "acc",
        provider,
        messages: [reply({ labelIds: ["Label_m"] })],
        logger,
        now: NOW,
      });
      expect([...muted]).toEqual(["reply-1"]);
      expect(provider.labelMessage).not.toHaveBeenCalled();
      expect(provider.archiveMessages).not.toHaveBeenCalled();
      expect(provider.markMessagesReadState).not.toHaveBeenCalled();
    });
  });

  describe("a reply filed once", () => {
    const mutedRow = [
      { threadId: "thread-1", mutedAt: new Date(NOW.getTime() - 10 * 60_000) },
    ];

    it("files the label last, so its presence means handled", async () => {
      vi.mocked(prisma.mutedThread.findMany).mockResolvedValue(
        mutedRow as never,
      );
      const calls: string[] = [];
      const provider = createMockEmailProvider({
        getLabelByName: vi.fn().mockResolvedValue(MUTED_LABEL),
        getThreadMessages: vi
          .fn()
          .mockResolvedValue([reply({ id: "older", labelIds: ["Label_m"] })]),
        archiveMessages: vi.fn(async () => {
          calls.push("archive");
        }),
        markMessagesReadState: vi.fn(async () => {
          calls.push("read");
        }),
        labelMessage: vi.fn(async () => {
          calls.push("label");
          return {};
        }),
      });
      await muteIncomingMessages({
        emailAccountId: "acc",
        provider,
        messages: [reply()],
        logger,
        now: NOW,
      });
      expect(calls).toEqual(["archive", "read", "label"]);
    });

    it("stays unread and in the inbox when the user puts it back (sync)", async () => {
      vi.mocked(prisma.mutedThread.findMany).mockResolvedValue(
        mutedRow as never,
      );
      const provider = createMockEmailProvider({
        getLabelByName: vi.fn().mockResolvedValue(MUTED_LABEL),
      });
      const back = reply({ labelIds: ["INBOX", "UNREAD", "Label_m"] });
      const result = await muteSyncedMessages({
        emailAccountId: "acc",
        provider,
        messages: [back],
        logger,
      });
      expect(result).toEqual([back]);
      expect(provider.archiveMessages).not.toHaveBeenCalled();
      expect(provider.markMessagesReadState).not.toHaveBeenCalled();
      expect(provider.labelMessage).not.toHaveBeenCalled();
      expect(provider.getMessage).not.toHaveBeenCalled();
      expect(provider.getThreadMessages).not.toHaveBeenCalled();
    });

    it("recognises an Outlook category carried by name", async () => {
      vi.mocked(prisma.mutedThread.findMany).mockResolvedValue(
        mutedRow as never,
      );
      const provider = createMockEmailProvider({
        getLabelByName: vi.fn().mockResolvedValue({
          id: "cat-guid",
          name: "Inbox Zero/Muted",
          type: "user",
        }),
      });
      const muted = await muteIncomingMessages({
        emailAccountId: "acc",
        provider,
        messages: [reply({ labelIds: ["UNREAD", "Inbox Zero/Muted"] })],
        logger,
        now: NOW,
      });
      // Still a muted reply (no rules), but not filed again.
      expect([...muted]).toEqual(["reply-1"]);
      expect(provider.markMessagesReadState).not.toHaveBeenCalled();
    });

    it("re-reads only the replies it filed on this page", async () => {
      vi.mocked(prisma.mutedThread.findMany).mockResolvedValue(
        mutedRow as never,
      );
      const filedCopy = reply({ labelIds: ["Label_m"] });
      const provider = createMockEmailProvider({
        getLabelByName: vi.fn().mockResolvedValue(MUTED_LABEL),
        getThreadMessages: vi
          .fn()
          .mockResolvedValue([reply({ id: "older", labelIds: ["Label_m"] })]),
        getMessage: vi.fn().mockResolvedValue(filedCopy),
      });
      const fresh = reply();
      const userBack = reply({
        id: "reply-2",
        labelIds: ["INBOX", "Label_m"],
      });
      const result = await muteSyncedMessages({
        emailAccountId: "acc",
        provider,
        messages: [fresh, userBack],
        logger,
      });
      expect(result).toEqual([filedCopy, userBack]);
      expect(provider.getMessage).toHaveBeenCalledTimes(1);
      expect(provider.getMessage).toHaveBeenCalledWith("reply-1");
    });
  });

  it("describes a filed-away Outlook message as archived", () => {
    const message = reply({ labelIds: ["INBOX", "UNREAD", "cat-1"] });
    expect(filedAwayCopy(message, "microsoft").labelIds).toEqual([
      "cat-1",
      "ARCHIVE",
    ]);
    expect(filedAwayCopy(message, "google").labelIds).toEqual(["cat-1"]);
  });
});
