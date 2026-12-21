import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { createMockEmailProvider } from "@/utils/__mocks__/email-provider";
import prisma from "@/utils/__mocks__/prisma";
import { REMINDER_LABEL } from "@/utils/label";
import {
  clearRemindersAnsweredByUser,
  clearRemindersLeavingInbox,
  markReturnedReminder,
  REMINDER_UNDO_WINDOW_MS,
  restoreRemindersReturningToInbox,
} from "./reminder-label";

vi.mock("@/utils/prisma");

afterEach(() => {
  vi.useRealTimers();
});

const logger = createTestLogger();
const label = { id: "label-reminder", name: REMINDER_LABEL, type: "user" };

describe("REMINDER_LABEL", () => {
  it("is the app's own label, so a user's label called Reminder is never taken for it", () => {
    expect(REMINDER_LABEL).toBe("Inbox Zero/Reminder");
  });
});

describe("markReturnedReminder", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ now: new Date("2026-08-16T09:00:00.000Z") });
  });

  it("records the latest message and the return time, then labels it", async () => {
    const provider = createMockEmailProvider({
      getLatestMessageInThread: vi.fn().mockResolvedValue({ id: "latest" }),
      getLabelByName: vi.fn().mockResolvedValue(label),
    });

    await expect(
      markReturnedReminder({
        provider,
        snoozedThreadId: "snooze",
        threadId: "thread",
        logger,
      }),
    ).resolves.toBe(true);

    expect(prisma.snoozedThread.update).toHaveBeenCalledWith({
      where: { id: "snooze" },
      data: {
        reminderLabelMessageId: "latest",
        reminderReturnedAt: new Date("2026-08-16T09:00:00.000Z"),
        reminderClearedAt: null,
      },
    });
    expect(provider.labelMessage).toHaveBeenCalledWith({
      messageId: "latest",
      labelId: "label-reminder",
      labelName: REMINDER_LABEL,
    });
    expect(
      prisma.snoozedThread.update.mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(provider.labelMessage).mock.invocationCallOrder[0],
    );
  });

  it("creates the Reminder label the first time", async () => {
    const provider = createMockEmailProvider({
      getLatestMessageInThread: vi.fn().mockResolvedValue({ id: "latest" }),
      getLabelByName: vi.fn().mockResolvedValue(null),
      createLabel: vi.fn().mockResolvedValue(label),
    });

    await markReturnedReminder({
      provider,
      snoozedThreadId: "snooze",
      threadId: "thread",
      logger,
    });

    expect(provider.createLabel).toHaveBeenCalledWith(REMINDER_LABEL);
    expect(provider.labelMessage).toHaveBeenCalled();
  });

  it("never fails the restore when labelling fails", async () => {
    const provider = createMockEmailProvider({
      getLatestMessageInThread: vi.fn().mockRejectedValue(new Error("offline")),
    });

    await expect(
      markReturnedReminder({
        provider,
        snoozedThreadId: "snooze",
        threadId: "thread",
        logger,
      }),
    ).resolves.toBe(false);
  });
});

describe("clearRemindersAnsweredByUser", () => {
  const sentAt = new Date("2026-08-16T10:00:00.000Z");

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("only looks at marks set before the message was sent", async () => {
    prisma.snoozedThread.findMany.mockResolvedValue([]);
    const provider = createMockEmailProvider();

    await clearRemindersAnsweredByUser({
      provider,
      emailAccountId: "account",
      threadId: "thread",
      sentAt,
      logger,
    });

    expect(prisma.snoozedThread.findMany).toHaveBeenCalledWith({
      where: {
        emailAccountId: "account",
        threadId: "thread",
        reminderLabelMessageId: { not: null },
        reminderReturnedAt: { lt: sentAt },
      },
      select: { id: true, threadId: true, reminderLabelMessageId: true },
    });
    expect(provider.removeThreadLabel).not.toHaveBeenCalled();
  });

  it("clears the mark for good and removes the label from the conversation", async () => {
    prisma.snoozedThread.findMany.mockResolvedValue([
      { id: "snooze", threadId: "thread", reminderLabelMessageId: "m1" },
    ] as never);
    prisma.snoozedThread.updateMany.mockResolvedValue({ count: 1 });
    const provider = createMockEmailProvider({
      getLabelByName: vi.fn().mockResolvedValue(label),
    });

    await expect(
      clearRemindersAnsweredByUser({
        provider,
        emailAccountId: "account",
        threadId: "thread",
        sentAt,
        logger,
      }),
    ).resolves.toEqual(["thread"]);

    expect(prisma.snoozedThread.updateMany).toHaveBeenCalledWith({
      where: { id: "snooze", reminderLabelMessageId: "m1" },
      data: { reminderLabelMessageId: null, reminderClearedAt: null },
    });
    expect(provider.getLabelByName).toHaveBeenCalledWith(REMINDER_LABEL);
    expect(provider.removeThreadLabel).toHaveBeenCalledWith(
      "thread",
      "label-reminder",
    );
  });

  it("does nothing for a sent message without a date", async () => {
    const provider = createMockEmailProvider();

    await expect(
      clearRemindersAnsweredByUser({
        provider,
        emailAccountId: "account",
        threadId: "thread",
        sentAt: new Date(Number.NaN),
        logger,
      }),
    ).resolves.toEqual([]);
    expect(prisma.snoozedThread.findMany).not.toHaveBeenCalled();
  });

  it("leaves the label when another request already cleared the mark", async () => {
    prisma.snoozedThread.findMany.mockResolvedValue([
      { id: "snooze", threadId: "thread", reminderLabelMessageId: "m1" },
    ] as never);
    prisma.snoozedThread.updateMany.mockResolvedValue({ count: 0 });
    const provider = createMockEmailProvider({
      getLabelByName: vi.fn().mockResolvedValue(label),
    });

    await expect(
      clearRemindersAnsweredByUser({
        provider,
        emailAccountId: "account",
        threadId: "thread",
        sentAt,
        logger,
      }),
    ).resolves.toEqual([]);
    expect(provider.removeThreadLabel).not.toHaveBeenCalled();
  });

  it("swallows database errors so the reply is still processed", async () => {
    prisma.snoozedThread.findMany.mockRejectedValue(new Error("db down"));
    const provider = createMockEmailProvider();

    await expect(
      clearRemindersAnsweredByUser({
        provider,
        emailAccountId: "account",
        threadId: "thread",
        sentAt,
        logger,
      }),
    ).resolves.toEqual([]);
  });
});

describe("clearRemindersLeavingInbox", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does nothing without threads or messages", async () => {
    const provider = createMockEmailProvider();
    await expect(
      clearRemindersLeavingInbox({
        provider,
        emailAccountId: "account",
        logger,
      }),
    ).resolves.toEqual([]);
    expect(prisma.snoozedThread.findMany).not.toHaveBeenCalled();
  });

  it("finds active marks by archived message ids", async () => {
    prisma.snoozedThread.findMany.mockResolvedValue([]);
    const provider = createMockEmailProvider();

    await clearRemindersLeavingInbox({
      provider,
      emailAccountId: "account",
      messageIds: ["m1", "m2"],
      logger,
    });

    expect(prisma.snoozedThread.findMany).toHaveBeenCalledWith({
      where: {
        emailAccountId: "account",
        reminderLabelMessageId: { not: null },
        reminderClearedAt: null,
        OR: [{ reminderLabelMessageId: { in: ["m1", "m2"] } }],
      },
      select: { id: true, threadId: true, reminderLabelMessageId: true },
    });
    expect(provider.removeThreadLabel).not.toHaveBeenCalled();
  });

  it("sets the mark aside, keeping the marked message, and removes the label", async () => {
    vi.useFakeTimers({ now: new Date("2026-08-16T11:00:00.000Z") });
    prisma.snoozedThread.findMany.mockResolvedValue([
      { id: "snooze", threadId: "thread", reminderLabelMessageId: "m1" },
    ] as never);
    prisma.snoozedThread.updateMany.mockResolvedValue({ count: 1 });
    const provider = createMockEmailProvider({
      getLabelByName: vi.fn().mockResolvedValue(label),
    });

    await expect(
      clearRemindersLeavingInbox({
        provider,
        emailAccountId: "account",
        threadIds: ["thread"],
        logger,
      }),
    ).resolves.toEqual(["thread"]);

    expect(prisma.snoozedThread.updateMany).toHaveBeenCalledWith({
      where: {
        id: "snooze",
        reminderLabelMessageId: "m1",
        reminderClearedAt: null,
      },
      data: { reminderClearedAt: new Date("2026-08-16T11:00:00.000Z") },
    });
    expect(provider.removeThreadLabel).toHaveBeenCalledWith(
      "thread",
      "label-reminder",
    );
  });

  it("swallows database errors so archive still succeeds", async () => {
    prisma.snoozedThread.findMany.mockRejectedValue(new Error("db down"));
    const provider = createMockEmailProvider();

    await expect(
      clearRemindersLeavingInbox({
        provider,
        emailAccountId: "account",
        threadIds: ["thread"],
        logger,
      }),
    ).resolves.toEqual([]);
  });
});

describe("restoreRemindersReturningToInbox", () => {
  const now = new Date("2026-08-16T12:00:00.000Z");
  const clearedAt = new Date("2026-08-16T11:59:00.000Z");

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("looks only at marks set aside within the undo window", async () => {
    prisma.snoozedThread.findMany.mockResolvedValue([]);
    const provider = createMockEmailProvider();

    await restoreRemindersReturningToInbox({
      provider,
      emailAccountId: "account",
      messageIds: ["m1"],
      logger,
      now,
    });

    expect(prisma.snoozedThread.findMany).toHaveBeenCalledWith({
      where: {
        emailAccountId: "account",
        reminderLabelMessageId: { not: null },
        reminderClearedAt: {
          gte: new Date(now.getTime() - REMINDER_UNDO_WINDOW_MS),
        },
        OR: [{ reminderLabelMessageId: { in: ["m1"] } }],
      },
      select: {
        id: true,
        threadId: true,
        reminderLabelMessageId: true,
        reminderClearedAt: true,
      },
    });
    expect(provider.labelMessage).not.toHaveBeenCalled();
  });

  it("puts the mark and the label back on the message that carried it", async () => {
    prisma.snoozedThread.findMany.mockResolvedValue([
      {
        id: "snooze",
        threadId: "thread",
        reminderLabelMessageId: "m1",
        reminderClearedAt: clearedAt,
      },
    ] as never);
    prisma.snoozedThread.updateMany.mockResolvedValue({ count: 1 });
    const provider = createMockEmailProvider({
      getLabelByName: vi.fn().mockResolvedValue(label),
    });

    await expect(
      restoreRemindersReturningToInbox({
        provider,
        emailAccountId: "account",
        threadIds: ["thread"],
        logger,
        now,
      }),
    ).resolves.toEqual(["thread"]);

    expect(prisma.snoozedThread.updateMany).toHaveBeenCalledWith({
      where: {
        id: "snooze",
        reminderLabelMessageId: "m1",
        reminderClearedAt: clearedAt,
      },
      data: { reminderClearedAt: null },
    });
    expect(provider.labelMessage).toHaveBeenCalledWith({
      messageId: "m1",
      labelId: "label-reminder",
      labelName: REMINDER_LABEL,
    });
  });

  it("labels once when a parallel restore already took the mark back", async () => {
    prisma.snoozedThread.findMany.mockResolvedValue([
      {
        id: "snooze",
        threadId: "thread",
        reminderLabelMessageId: "m1",
        reminderClearedAt: clearedAt,
      },
    ] as never);
    prisma.snoozedThread.updateMany.mockResolvedValue({ count: 0 });
    const provider = createMockEmailProvider();

    await expect(
      restoreRemindersReturningToInbox({
        provider,
        emailAccountId: "account",
        threadIds: ["thread"],
        logger,
        now,
      }),
    ).resolves.toEqual([]);
    expect(provider.labelMessage).not.toHaveBeenCalled();
  });
});

describe("archive, then undo", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns the conversation with its Reminder tag", async () => {
    // One row, kept in memory, stands in for the database.
    const row = {
      id: "snooze",
      threadId: "thread",
      reminderLabelMessageId: "m1" as string | null,
      reminderClearedAt: null as Date | null,
    };
    prisma.snoozedThread.findMany.mockImplementation((async () => [
      { ...row },
    ]) as never);
    prisma.snoozedThread.updateMany.mockImplementation((async (args: {
      data: Partial<typeof row>;
    }) => {
      Object.assign(row, args.data);
      return { count: 1 };
    }) as never);
    const provider = createMockEmailProvider({
      getLabelByName: vi.fn().mockResolvedValue(label),
    });

    await clearRemindersLeavingInbox({
      provider,
      emailAccountId: "account",
      messageIds: ["m1"],
      logger,
    });
    expect(row.reminderClearedAt).toBeInstanceOf(Date);
    expect(row.reminderLabelMessageId).toBe("m1");
    expect(provider.removeThreadLabel).toHaveBeenCalledWith(
      "thread",
      "label-reminder",
    );

    await restoreRemindersReturningToInbox({
      provider,
      emailAccountId: "account",
      messageIds: ["m1"],
      logger,
    });
    expect(row.reminderClearedAt).toBeNull();
    expect(provider.labelMessage).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "m1", labelId: "label-reminder" }),
    );
  });
});

describe("a sent message delivered again after the return", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps the mark; only a message sent after the return clears it", async () => {
    const returnedAt = new Date("2026-08-16T09:00:00.000Z");
    const row = {
      id: "snooze",
      threadId: "thread",
      reminderLabelMessageId: "sent-before" as string | null,
      reminderReturnedAt: returnedAt,
    };
    // Applies the query's send-time fence to the one stored row.
    prisma.snoozedThread.findMany.mockImplementation((async (args: {
      where: { reminderReturnedAt: { lt: Date } };
    }) =>
      row.reminderLabelMessageId &&
      row.reminderReturnedAt < args.where.reminderReturnedAt.lt
        ? [{ ...row }]
        : []) as never);
    prisma.snoozedThread.updateMany.mockImplementation((async (args: {
      data: Partial<typeof row>;
    }) => {
      Object.assign(row, args.data);
      return { count: 1 };
    }) as never);
    const provider = createMockEmailProvider({
      getLabelByName: vi.fn().mockResolvedValue(label),
    });

    // The labelled message itself (the user's own, sent before the return)
    // comes back as an update, as Outlook does after the label is added.
    await clearRemindersAnsweredByUser({
      provider,
      emailAccountId: "account",
      threadId: "thread",
      sentAt: new Date("2026-08-16T08:00:00.000Z"),
      logger,
    });
    expect(row.reminderLabelMessageId).toBe("sent-before");
    expect(provider.removeThreadLabel).not.toHaveBeenCalled();

    await clearRemindersAnsweredByUser({
      provider,
      emailAccountId: "account",
      threadId: "thread",
      sentAt: new Date("2026-08-16T09:30:00.000Z"),
      logger,
    });
    expect(row.reminderLabelMessageId).toBeNull();
    expect(provider.removeThreadLabel).toHaveBeenCalledWith(
      "thread",
      "label-reminder",
    );
  });
});
