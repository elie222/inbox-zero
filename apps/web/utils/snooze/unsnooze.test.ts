import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import type { EmailProvider } from "@/utils/email/types";
import { cancelSnoozedThreads } from "@/utils/snooze/scheduler";
import { withSnoozeMutationLease } from "@/utils/snooze/mutation-lease";
import { unsnoozeThreads } from "./unsnooze";

vi.mock("@/utils/prisma");
vi.mock("@/utils/snooze/scheduler", () => ({
  cancelSnoozedThreads: vi.fn(),
}));
vi.mock("@/utils/snooze/mutation-lease", () => ({
  withSnoozeMutationLease: vi.fn(),
}));

describe("unsnoozeThreads", () => {
  const provider = { unarchiveThread: vi.fn() };
  const lease = { renew: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    provider.unarchiveThread.mockResolvedValue(undefined);
    lease.renew.mockResolvedValue(true);
    vi.mocked(withSnoozeMutationLease).mockImplementation((_, run) =>
      run(lease),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("cancels only the reminders it found, not one set while restoring", async () => {
    prisma.snoozedThread.findMany.mockResolvedValue([
      { id: "s1", threadId: "t1" },
    ] as never);

    const result = await unsnoozeThreads({
      emailAccountId: "account-1",
      logger: createTestLogger(),
      provider: provider as unknown as EmailProvider,
      threadIds: ["t1"],
    });

    expect(result).toEqual({ unsnoozedThreadIds: ["t1"], failedThreadIds: [] });
    expect(cancelSnoozedThreads).toHaveBeenCalledExactlyOnceWith({
      emailAccountId: "account-1",
      threadIds: ["t1"],
      ids: ["s1"],
    });
  });

  it("leaves a thread alone when the reminder the caller saw was replaced", async () => {
    prisma.snoozedThread.findMany.mockResolvedValue([]);

    const result = await unsnoozeThreads({
      emailAccountId: "account-1",
      logger: createTestLogger(),
      provider: provider as unknown as EmailProvider,
      threadIds: ["t1"],
      snoozedThreadIds: ["old-reminder"],
    });

    expect(prisma.snoozedThread.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          threadId: { in: ["t1"] },
          id: { in: ["old-reminder"] },
        }),
      }),
    );
    expect(provider.unarchiveThread).not.toHaveBeenCalled();
    expect(cancelSnoozedThreads).not.toHaveBeenCalled();
    expect(result).toEqual({ unsnoozedThreadIds: [], failedThreadIds: [] });
  });

  it("reports a thread the mailbox refused to restore as failed", async () => {
    prisma.snoozedThread.findMany.mockResolvedValue([
      { id: "s1", threadId: "t1" },
      { id: "s2", threadId: "t2" },
    ] as never);
    provider.unarchiveThread.mockImplementation(async (threadId: string) => {
      if (threadId === "t2") throw new Error("provider down");
    });

    const result = await unsnoozeThreads({
      emailAccountId: "account-1",
      logger: createTestLogger(),
      provider: provider as unknown as EmailProvider,
      threadIds: ["t1", "t2"],
    });

    expect(result).toEqual({
      unsnoozedThreadIds: ["t1"],
      failedThreadIds: ["t2"],
    });
  });

  it("waits for a reminder change that is running, then removes the reminder", async () => {
    vi.useFakeTimers();
    vi.mocked(withSnoozeMutationLease)
      .mockResolvedValueOnce(null)
      .mockImplementation((_, run) => run(lease));
    prisma.snoozedThread.findMany.mockResolvedValue([
      { id: "s1", threadId: "t1" },
    ] as never);

    const pending = unsnoozeThreads({
      emailAccountId: "account-1",
      logger: createTestLogger(),
      provider: provider as unknown as EmailProvider,
      threadIds: ["t1"],
    });
    await vi.advanceTimersByTimeAsync(250);

    await expect(pending).resolves.toEqual({
      unsnoozedThreadIds: ["t1"],
      failedThreadIds: [],
    });
    expect(withSnoozeMutationLease).toHaveBeenCalledTimes(2);
    expect(provider.unarchiveThread).toHaveBeenCalledExactlyOnceWith("t1");
  });

  it("gives up after about five seconds and names the threads it left", async () => {
    vi.useFakeTimers();
    vi.mocked(withSnoozeMutationLease).mockResolvedValue(null);

    const pending = unsnoozeThreads({
      emailAccountId: "account-1",
      logger: createTestLogger(),
      provider: provider as unknown as EmailProvider,
      threadIds: ["t1", "t1", "t2"],
    });
    await vi.advanceTimersByTimeAsync(4750);
    expect(withSnoozeMutationLease).toHaveBeenCalledTimes(20);
    await vi.advanceTimersByTimeAsync(250);

    await expect(pending).resolves.toEqual({
      unsnoozedThreadIds: [],
      failedThreadIds: ["t1", "t2"],
    });
    expect(withSnoozeMutationLease).toHaveBeenCalledTimes(21);
    expect(withSnoozeMutationLease).toHaveBeenCalledWith(
      "account-1",
      expect.any(Function),
    );
    expect(prisma.snoozedThread.findMany).not.toHaveBeenCalled();
    expect(provider.unarchiveThread).not.toHaveBeenCalled();
    expect(cancelSnoozedThreads).not.toHaveBeenCalled();
  });

  it("stops restoring once a batch has lost the lease to a snooze", async () => {
    prisma.snoozedThread.findMany.mockResolvedValue([
      { id: "s1", threadId: "t1" },
      { id: "s2", threadId: "t2" },
      { id: "s3", threadId: "t3" },
    ] as never);
    lease.renew.mockResolvedValueOnce(true).mockResolvedValue(false);

    const result = await unsnoozeThreads({
      emailAccountId: "account-1",
      logger: createTestLogger(),
      provider: provider as unknown as EmailProvider,
      threadIds: ["t1", "t2", "t3"],
    });

    expect(result).toEqual({
      unsnoozedThreadIds: ["t1"],
      failedThreadIds: ["t2", "t3"],
    });
    expect(provider.unarchiveThread).toHaveBeenCalledExactlyOnceWith("t1");
    expect(cancelSnoozedThreads).toHaveBeenCalledExactlyOnceWith({
      emailAccountId: "account-1",
      threadIds: ["t1"],
      ids: ["s1", "s2", "s3"],
    });
  });

  it("looks up and restores inside the mailbox's snooze lease", async () => {
    const order: string[] = [];
    vi.mocked(withSnoozeMutationLease).mockImplementation(async (_, run) => {
      order.push("lease");
      const value = await run(lease);
      order.push("release");
      return value;
    });
    prisma.snoozedThread.findMany.mockImplementation((async () => {
      order.push("find");
      return [{ id: "s1", threadId: "t1" }];
    }) as never);
    provider.unarchiveThread.mockImplementation(async () => {
      order.push("restore");
    });
    vi.mocked(cancelSnoozedThreads).mockImplementation((async () => {
      order.push("cancel");
    }) as never);

    await unsnoozeThreads({
      emailAccountId: "account-1",
      logger: createTestLogger(),
      provider: provider as unknown as EmailProvider,
      threadIds: ["t1"],
    });

    expect(order).toEqual(["lease", "find", "restore", "cancel", "release"]);
  });
});
