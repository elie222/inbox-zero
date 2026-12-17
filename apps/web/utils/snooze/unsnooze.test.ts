import { beforeEach, describe, expect, it, vi } from "vitest";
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

  beforeEach(() => {
    vi.clearAllMocks();
    provider.unarchiveThread.mockResolvedValue(undefined);
    vi.mocked(withSnoozeMutationLease).mockImplementation((_, run) => run());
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

    expect(result).toEqual({ unsnoozedThreadIds: ["t1"] });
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
    expect(result).toEqual({ unsnoozedThreadIds: [] });
  });

  it("restores nothing while another reminder change holds the mailbox", async () => {
    vi.mocked(withSnoozeMutationLease).mockResolvedValue(null);

    const result = await unsnoozeThreads({
      emailAccountId: "account-1",
      logger: createTestLogger(),
      provider: provider as unknown as EmailProvider,
      threadIds: ["t1"],
    });

    expect(withSnoozeMutationLease).toHaveBeenCalledWith(
      "account-1",
      expect.any(Function),
    );
    expect(prisma.snoozedThread.findMany).not.toHaveBeenCalled();
    expect(provider.unarchiveThread).not.toHaveBeenCalled();
    expect(cancelSnoozedThreads).not.toHaveBeenCalled();
    expect(result).toEqual({ unsnoozedThreadIds: [] });
  });

  it("looks up and restores inside the mailbox's snooze lease", async () => {
    const order: string[] = [];
    vi.mocked(withSnoozeMutationLease).mockImplementation(async (_, run) => {
      order.push("lease");
      const value = await run();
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
