import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import type { EmailProvider } from "@/utils/email/types";
import { cancelSnoozedThreads } from "@/utils/snooze/scheduler";
import { unsnoozeThreads } from "./unsnooze";

vi.mock("@/utils/prisma");
vi.mock("@/utils/snooze/scheduler", () => ({
  cancelSnoozedThreads: vi.fn(),
}));

describe("unsnoozeThreads", () => {
  const provider = { unarchiveThread: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    provider.unarchiveThread.mockResolvedValue(undefined);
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
    expect(cancelSnoozedThreads).toHaveBeenCalledWith({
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
});
