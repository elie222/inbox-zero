import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createScopedLogger } from "@/utils/logger";
import {
  applyThreadSplitOverride,
  isMessageImportant,
  setThreadSplitOverrides,
} from "./thread-overrides";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");

const logger = createScopedLogger("thread-overrides-test");

describe("applyThreadSplitOverride", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps a conversation moved to Other there when Gmail marks a new reply important", async () => {
    prisma.splitThreadOverride.findUnique.mockResolvedValue({
      important: false,
    } as any);
    const provider = { setMessagesImportance: vi.fn(async () => {}) };

    const changed = await applyThreadSplitOverride({
      emailAccountId: "account-1",
      provider,
      message: {
        id: "new-reply",
        threadId: "t1",
        labelIds: ["INBOX", "IMPORTANT", "UNREAD"],
      },
      logger,
    });

    expect(changed).toBe(true);
    expect(provider.setMessagesImportance).toHaveBeenCalledWith(
      ["new-reply"],
      false,
    );
    expect(prisma.splitThreadOverride.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          emailAccountId_threadId: {
            emailAccountId: "account-1",
            threadId: "t1",
          },
        },
      }),
    );
  });

  it("keeps a conversation moved to Important there when Outlook sorts new mail into Other", async () => {
    prisma.splitThreadOverride.findUnique.mockResolvedValue({
      important: true,
    } as any);
    const provider = { setMessagesImportance: vi.fn(async () => {}) };

    await applyThreadSplitOverride({
      emailAccountId: "account-1",
      provider,
      message: {
        id: "m2",
        threadId: "c1",
        labelIds: [],
        inboxSection: "other",
      },
      logger,
    });

    expect(provider.setMessagesImportance).toHaveBeenCalledWith(["m2"], true);
  });

  it("changes nothing when the new mail is already sorted that way", async () => {
    prisma.splitThreadOverride.findUnique.mockResolvedValue({
      important: false,
    } as any);
    const provider = { setMessagesImportance: vi.fn(async () => {}) };

    const changed = await applyThreadSplitOverride({
      emailAccountId: "account-1",
      provider,
      message: { id: "m3", threadId: "t1", labelIds: ["INBOX"] },
      logger,
    });

    expect(changed).toBe(false);
    expect(provider.setMessagesImportance).not.toHaveBeenCalled();
  });

  it("leaves conversations nobody moved to the provider", async () => {
    prisma.splitThreadOverride.findUnique.mockResolvedValue(null);
    const provider = { setMessagesImportance: vi.fn(async () => {}) };

    expect(
      await applyThreadSplitOverride({
        emailAccountId: "account-1",
        provider,
        message: { id: "m4", threadId: "t9", labelIds: ["IMPORTANT"] },
        logger,
      }),
    ).toBe(false);
    expect(provider.setMessagesImportance).not.toHaveBeenCalled();
  });
});

describe("setThreadSplitOverrides", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.$transaction.mockImplementation((async (operations: unknown) =>
      Promise.all(operations as Promise<unknown>[])) as any);
  });

  it("records moves, clears others and returns what each had before", async () => {
    prisma.splitThreadOverride.findMany.mockResolvedValue([
      { threadId: "t1", important: true },
    ] as any);

    const previous = await setThreadSplitOverrides({
      emailAccountId: "account-1",
      overrides: [
        { threadId: "t1", important: false },
        { threadId: "t2", important: null },
      ],
    });

    expect(previous).toEqual([
      { threadId: "t1", important: true },
      { threadId: "t2", important: null },
    ]);
    expect(prisma.splitThreadOverride.upsert).toHaveBeenCalledWith({
      where: {
        emailAccountId_threadId: {
          emailAccountId: "account-1",
          threadId: "t1",
        },
      },
      create: { emailAccountId: "account-1", threadId: "t1", important: false },
      update: { important: false },
    });
    expect(prisma.splitThreadOverride.deleteMany).toHaveBeenCalledWith({
      where: { emailAccountId: "account-1", threadId: { in: ["t2"] } },
    });
  });
});

describe("isMessageImportant", () => {
  it("reads Outlook's Focused inbox, then Gmail's importance marker", () => {
    expect(isMessageImportant({ labelIds: [], inboxSection: "focused" })).toBe(
      true,
    );
    expect(
      isMessageImportant({ labelIds: ["IMPORTANT"], inboxSection: "other" }),
    ).toBe(false);
    expect(isMessageImportant({ labelIds: ["IMPORTANT"] })).toBe(true);
  });
});
