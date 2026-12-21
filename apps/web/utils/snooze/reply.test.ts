import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { SnoozeMode, SnoozedThreadStatus } from "@/generated/prisma/enums";
import prisma from "@/utils/__mocks__/prisma";
import { cancelSnoozeDeliveries } from "@/utils/snooze/scheduler";
import { cancelRemindersAnsweredByReply } from "./reply";

vi.mock("@/utils/prisma");
vi.mock("@/utils/snooze/scheduler", () => ({
  cancelSnoozeDeliveries: vi.fn(),
}));

const logger = createTestLogger();
const receivedAt = new Date("2026-08-16T10:00:00.000Z");

describe("cancelRemindersAnsweredByReply", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("looks only for pending only-if-no-reply reminders set before the reply", async () => {
    prisma.snoozedThread.findMany.mockResolvedValue([]);

    await cancelRemindersAnsweredByReply({
      emailAccountId: "account",
      threadId: "thread",
      receivedAt,
      from: "Client <client@other.example>",
      ownerEmail: "me@example.com",
      logger,
    });

    expect(prisma.snoozedThread.findMany).toHaveBeenCalledWith({
      where: {
        emailAccountId: "account",
        threadId: "thread",
        mode: SnoozeMode.IF_NO_REPLY,
        status: SnoozedThreadStatus.PENDING,
        createdAt: { lt: receivedAt },
      },
      select: { id: true },
    });
    expect(prisma.snoozedThread.updateMany).not.toHaveBeenCalled();
    expect(cancelSnoozeDeliveries).not.toHaveBeenCalled();
  });

  it("does not count the user's own message landing in the Inbox as a reply", async () => {
    // Outlook: a reply-all to a list the user is on comes back without SENT.
    const result = await cancelRemindersAnsweredByReply({
      emailAccountId: "account",
      threadId: "thread",
      receivedAt,
      from: "Me <ME@example.com>",
      ownerEmail: "me@example.com",
      logger,
    });

    expect(result.cancelledIds).toEqual([]);
    expect(prisma.snoozedThread.findMany).not.toHaveBeenCalled();
    expect(prisma.snoozedThread.updateMany).not.toHaveBeenCalled();
  });

  it("cancels each reminder with a compare-and-set on PENDING and drops its delivery", async () => {
    prisma.snoozedThread.findMany.mockResolvedValue([
      { id: "a" },
      { id: "b" },
    ] as never);
    prisma.snoozedThread.updateMany.mockResolvedValue({ count: 1 });

    const result = await cancelRemindersAnsweredByReply({
      emailAccountId: "account",
      threadId: "thread",
      receivedAt,
      from: "Client <client@other.example>",
      ownerEmail: "me@example.com",
      logger,
    });

    expect(result.cancelledIds).toEqual(["a", "b"]);
    expect(prisma.snoozedThread.updateMany).toHaveBeenCalledWith({
      where: {
        id: "a",
        mode: SnoozeMode.IF_NO_REPLY,
        status: SnoozedThreadStatus.PENDING,
      },
      data: { status: SnoozedThreadStatus.CANCELLED },
    });
    expect(cancelSnoozeDeliveries).toHaveBeenCalledWith(["a", "b"]);
  });

  it("leaves a reminder the restore job already claimed", async () => {
    prisma.snoozedThread.findMany.mockResolvedValue([{ id: "a" }] as never);
    // The restore job moved it to EXECUTING between the read and the cancel.
    prisma.snoozedThread.updateMany.mockResolvedValue({ count: 0 });

    const result = await cancelRemindersAnsweredByReply({
      emailAccountId: "account",
      threadId: "thread",
      receivedAt,
      from: "Client <client@other.example>",
      ownerEmail: "me@example.com",
      logger,
    });

    expect(result.cancelledIds).toEqual([]);
    expect(cancelSnoozeDeliveries).not.toHaveBeenCalled();
  });

  it("treats a reply without a readable date as just arrived", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(receivedAt);
    prisma.snoozedThread.findMany.mockResolvedValue([]);

    await cancelRemindersAnsweredByReply({
      emailAccountId: "account",
      threadId: "thread",
      receivedAt: new Date(Number.NaN),
      from: "Client <client@other.example>",
      ownerEmail: "me@example.com",
      logger,
    });

    expect(prisma.snoozedThread.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ createdAt: { lt: receivedAt } }),
      }),
    );
    vi.useRealTimers();
  });
});
