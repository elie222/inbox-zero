import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { SnoozeMode, SnoozedThreadStatus } from "@/generated/prisma/enums";
import { createMockEmailProvider } from "@/utils/__mocks__/email-provider";
import prisma from "@/utils/__mocks__/prisma";
import { markReturnedReminder } from "@/utils/snooze/reminder-label";
import { releaseSnoozedThreadForRetry } from "@/utils/snooze/scheduler";
import { executeSnoozedThread, hasReplySince } from "./executor";

vi.mock("@/utils/prisma");
vi.mock("@/utils/snooze/scheduler", () => ({
  releaseSnoozedThreadForRetry: vi.fn(),
}));
vi.mock("@/utils/snooze/reminder-label", () => ({
  markReturnedReminder: vi.fn(),
}));

const logger = createTestLogger();
const snoozedThread = {
  id: "snooze",
  threadId: "thread",
} as never;
const leaseStartedAt = new Date("2026-08-16T09:30:00.000Z");

describe("executeSnoozedThread", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.snoozedThread.updateMany.mockResolvedValue({ count: 1 });
  });

  it.each([
    null,
    "archive-id",
  ])("restores the thread and completes the snooze with recorded archive folder %s", async (archiveFolderId) => {
    const provider = createMockEmailProvider();

    const result = await executeSnoozedThread(
      { id: "snooze", threadId: "thread", archiveFolderId } as never,
      provider,
      logger,
      leaseStartedAt,
    );

    expect(result.success).toBe(true);
    if (archiveFolderId)
      expect(provider.unarchiveThread).toHaveBeenCalledWith("thread", {
        archiveFolderId,
      });
    else expect(provider.unarchiveThread).toHaveBeenCalledWith("thread");
    expect(prisma.snoozedThread.updateMany).toHaveBeenCalledWith({
      where: {
        id: "snooze",
        status: SnoozedThreadStatus.EXECUTING,
        updatedAt: leaseStartedAt,
      },
      data: { status: SnoozedThreadStatus.COMPLETED },
    });
  });

  it("records a failed provider restoration", async () => {
    const provider = createMockEmailProvider({
      unarchiveThread: vi.fn().mockRejectedValue(new Error("offline")),
    });

    const result = await executeSnoozedThread(
      snoozedThread,
      provider,
      logger,
      leaseStartedAt,
    );

    expect(result.success).toBe(false);
    expect(releaseSnoozedThreadForRetry).toHaveBeenCalledWith(
      "snooze",
      leaseStartedAt,
    );
  });

  it("cancels the snooze instead of retrying when the thread no longer exists", async () => {
    const provider = createMockEmailProvider({
      unarchiveThread: vi
        .fn()
        .mockRejectedValue(new Error("Requested entity was not found.")),
    });

    const result = await executeSnoozedThread(
      snoozedThread,
      provider,
      logger,
      leaseStartedAt,
    );

    expect(result.success).toBe(true);
    expect(releaseSnoozedThreadForRetry).not.toHaveBeenCalled();
    expect(prisma.snoozedThread.updateMany).toHaveBeenCalledWith({
      where: {
        id: "snooze",
        status: SnoozedThreadStatus.EXECUTING,
        updatedAt: leaseStartedAt,
      },
      data: { status: SnoozedThreadStatus.CANCELLED },
    });
  });

  it("does not report a deleted-thread cancellation it no longer owns", async () => {
    prisma.snoozedThread.updateMany.mockResolvedValue({ count: 0 });
    const provider = createMockEmailProvider({
      unarchiveThread: vi
        .fn()
        .mockRejectedValue(new Error("Requested entity was not found.")),
    });

    const result = await executeSnoozedThread(
      snoozedThread,
      provider,
      logger,
      leaseStartedAt,
    );

    expect(result.success).toBe(false);
    expect(releaseSnoozedThreadForRetry).not.toHaveBeenCalled();
  });

  it("leaves a restored thread claim for stale recovery when finalization fails", async () => {
    prisma.snoozedThread.updateMany.mockRejectedValue(new Error("offline"));
    const provider = createMockEmailProvider();

    const result = await executeSnoozedThread(
      snoozedThread,
      provider,
      logger,
      leaseStartedAt,
    );

    expect(result.success).toBe(false);
    expect(provider.unarchiveThread).toHaveBeenCalledWith("thread");
    expect(releaseSnoozedThreadForRetry).not.toHaveBeenCalled();
  });

  it("reports failure when another execution owns the completion claim", async () => {
    prisma.snoozedThread.updateMany.mockResolvedValue({ count: 0 });
    const provider = createMockEmailProvider();

    const result = await executeSnoozedThread(
      snoozedThread,
      provider,
      logger,
      leaseStartedAt,
    );

    expect(result.success).toBe(false);
    expect(provider.unarchiveThread).toHaveBeenCalledWith("thread");
    expect(releaseSnoozedThreadForRetry).not.toHaveBeenCalled();
  });
});

describe("Remind me modes when the reminder is due", () => {
  const createdAt = new Date("2026-08-15T09:00:00.000Z");
  const ifNoReply = {
    id: "snooze",
    threadId: "thread",
    mode: SnoozeMode.IF_NO_REPLY,
    createdAt,
  } as never;
  const message = (
    id: string,
    internalDate: string,
    labelIds: string[] = ["INBOX"],
  ) => ({ id, internalDate, labelIds, headers: {} });

  beforeEach(() => {
    vi.clearAllMocks();
    prisma.snoozedThread.updateMany.mockResolvedValue({ count: 1 });
  });

  it("marks a returned reminder so the row shows the Reminder tag", async () => {
    const provider = createMockEmailProvider();

    await executeSnoozedThread(
      {
        id: "snooze",
        threadId: "thread",
        mode: SnoozeMode.REGARDLESS,
      } as never,
      provider,
      logger,
      leaseStartedAt,
    );

    expect(markReturnedReminder).toHaveBeenCalledWith(
      expect.objectContaining({
        snoozedThreadId: "snooze",
        threadId: "thread",
      }),
    );
  });

  it("does not check for replies when the reminder returns regardless", async () => {
    const provider = createMockEmailProvider();

    await executeSnoozedThread(
      {
        id: "snooze",
        threadId: "thread",
        mode: SnoozeMode.REGARDLESS,
      } as never,
      provider,
      logger,
      leaseStartedAt,
    );

    expect(provider.getThread).not.toHaveBeenCalled();
    expect(provider.unarchiveThread).toHaveBeenCalledWith("thread");
  });

  it("cancels an only-if-no-reply reminder someone answered and leaves the thread alone", async () => {
    const provider = createMockEmailProvider({
      getThread: vi.fn().mockResolvedValue({
        id: "thread",
        messages: [
          message("m1", String(Date.parse("2026-08-14T09:00:00.000Z"))),
          message("m2", String(Date.parse("2026-08-15T10:00:00.000Z"))),
        ],
      }),
      isSentMessage: vi.fn().mockReturnValue(false),
    });

    const result = await executeSnoozedThread(
      ifNoReply,
      provider,
      logger,
      leaseStartedAt,
    );

    expect(result.success).toBe(true);
    expect(provider.unarchiveThread).not.toHaveBeenCalled();
    expect(markReturnedReminder).not.toHaveBeenCalled();
    expect(prisma.snoozedThread.updateMany).toHaveBeenCalledWith({
      where: {
        id: "snooze",
        status: SnoozedThreadStatus.EXECUTING,
        updatedAt: leaseStartedAt,
      },
      data: { status: SnoozedThreadStatus.CANCELLED },
    });
  });

  it("returns an only-if-no-reply reminder when only the owner wrote since", async () => {
    const provider = createMockEmailProvider({
      getThread: vi.fn().mockResolvedValue({
        id: "thread",
        messages: [
          message("m1", String(Date.parse("2026-08-14T09:00:00.000Z"))),
          message("sent", String(Date.parse("2026-08-15T10:00:00.000Z")), [
            "SENT",
          ]),
          message("draft", String(Date.parse("2026-08-15T11:00:00.000Z")), [
            "DRAFT",
          ]),
        ],
      }),
      isSentMessage: vi.fn(
        (parsed: { labelIds?: string[] }) =>
          parsed.labelIds?.includes("SENT") ?? false,
      ),
    });

    const result = await executeSnoozedThread(
      ifNoReply,
      provider,
      logger,
      leaseStartedAt,
    );

    expect(result.success).toBe(true);
    expect(provider.unarchiveThread).toHaveBeenCalledWith("thread");
    expect(prisma.snoozedThread.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: SnoozedThreadStatus.COMPLETED },
      }),
    );
  });

  it("retries later when the reply check cannot read the thread", async () => {
    const provider = createMockEmailProvider({
      getThread: vi.fn().mockRejectedValue(new Error("offline")),
    });

    const result = await executeSnoozedThread(
      ifNoReply,
      provider,
      logger,
      leaseStartedAt,
    );

    expect(result.success).toBe(false);
    expect(provider.unarchiveThread).not.toHaveBeenCalled();
    expect(releaseSnoozedThreadForRetry).toHaveBeenCalledWith(
      "snooze",
      leaseStartedAt,
    );
  });

  it("does not count a reply cancelled by a lost claim as done", async () => {
    prisma.snoozedThread.updateMany.mockResolvedValue({ count: 0 });
    const provider = createMockEmailProvider({
      getThread: vi.fn().mockResolvedValue({
        id: "thread",
        messages: [
          message("m2", String(Date.parse("2026-08-15T10:00:00.000Z"))),
        ],
      }),
      isSentMessage: vi.fn().mockReturnValue(false),
    });

    const result = await executeSnoozedThread(
      ifNoReply,
      provider,
      logger,
      leaseStartedAt,
    );

    expect(result.success).toBe(false);
    expect(provider.unarchiveThread).not.toHaveBeenCalled();
  });

  it("does not count the owner's own message without SENT as a reply", async () => {
    const provider = createMockEmailProvider({
      getThread: vi.fn().mockResolvedValue({
        id: "thread",
        messages: [
          {
            ...message("m2", String(Date.parse("2026-08-15T10:00:00.000Z"))),
            headers: { from: "Me <me@example.com>" },
          },
        ],
      }),
      isSentMessage: vi.fn().mockReturnValue(false),
    });

    await expect(
      hasReplySince(provider, "thread", createdAt, "me@example.com"),
    ).resolves.toBe(false);
    await expect(hasReplySince(provider, "thread", createdAt)).resolves.toBe(
      true,
    );
  });

  it("ignores messages that arrived before the reminder was set", async () => {
    const provider = createMockEmailProvider({
      getThread: vi.fn().mockResolvedValue({
        id: "thread",
        messages: [
          message("m1", String(Date.parse("2026-08-15T08:59:00.000Z"))),
        ],
      }),
      isSentMessage: vi.fn().mockReturnValue(false),
    });

    await expect(hasReplySince(provider, "thread", createdAt)).resolves.toBe(
      false,
    );
  });

  it.each([
    ["SPAM"],
    ["TRASH"],
  ])("does not let a message in %s cancel the reminder", async (label) => {
    const provider = createMockEmailProvider({
      getThread: vi.fn().mockResolvedValue({
        id: "thread",
        messages: [
          message("m2", String(Date.parse("2026-08-15T10:00:00.000Z")), [
            label,
          ]),
        ],
      }),
      isSentMessage: vi.fn().mockReturnValue(false),
    });

    await expect(hasReplySince(provider, "thread", createdAt)).resolves.toBe(
      false,
    );

    const result = await executeSnoozedThread(
      ifNoReply,
      provider,
      logger,
      leaseStartedAt,
    );
    expect(result.success).toBe(true);
    expect(provider.unarchiveThread).toHaveBeenCalled();
  });
});
