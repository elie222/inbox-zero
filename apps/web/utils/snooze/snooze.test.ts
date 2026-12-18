import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { createMockEmailProvider } from "@/utils/__mocks__/email-provider";
import {
  getPendingSnoozeRollbackMessageIds,
  scheduleSnoozedThread,
} from "@/utils/snooze/scheduler";
import { withSnoozeMutationLease } from "@/utils/snooze/mutation-lease";
import { snoozeThreads } from "./snooze";

vi.mock("@/utils/snooze/scheduler", () => ({
  scheduleSnoozedThread: vi.fn(),
  getPendingSnoozeRollbackMessageIds: vi.fn().mockResolvedValue(new Set()),
}));
vi.mock("@/utils/snooze/mutation-lease", () => ({
  withSnoozeMutationLease: vi.fn(async (_accountId, run) => run()),
}));

const logger = createTestLogger();
const snoozedUntil = new Date("2026-08-16T09:00:00.000Z");

describe("snoozeThreads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(scheduleSnoozedThread).mockImplementation(
      async ({ threadId }) =>
        ({
          id: `snooze-${threadId}`,
        }) as never,
    );
  });

  it("schedules restoration before archiving every unique thread", async () => {
    const provider = createMockEmailProvider();

    const result = await snoozeThreads({
      emailAccountId: "account",
      logger,
      ownerEmail: "owner@example.com",
      provider,
      snoozedUntil,
      threadIds: ["one", "one", "two"],
    });

    expect(result).toEqual({
      failedThreadIds: [],
      succeededThreadIds: ["one", "two"],
    });
    expect(scheduleSnoozedThread).toHaveBeenCalledTimes(2);
    expect(scheduleSnoozedThread).toHaveBeenNthCalledWith(1, {
      emailAccountId: "account",
      mode: "REGARDLESS",
      scheduledFor: snoozedUntil,
      threadId: "one",
    });
    expect(
      vi.mocked(scheduleSnoozedThread).mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(provider.archiveThreadWithLabel).mock.invocationCallOrder[0] ??
        Number.POSITIVE_INFINITY,
    );
    expect(provider.archiveThreadWithLabel).toHaveBeenCalledWith(
      "one",
      "owner@example.com",
    );
  });

  it("does not schedule a snooze while another mutation holds the mailbox lease", async () => {
    vi.mocked(withSnoozeMutationLease).mockResolvedValueOnce(null);
    const provider = createMockEmailProvider();
    await expect(
      snoozeThreads({
        emailAccountId: "account",
        logger,
        ownerEmail: "owner@example.com",
        provider,
        snoozedUntil,
        threadIds: ["one"],
      }),
    ).resolves.toEqual({ failedThreadIds: ["one"], succeededThreadIds: [] });
    expect(scheduleSnoozedThread).not.toHaveBeenCalled();
    expect(provider.archiveThreadWithLabel).not.toHaveBeenCalled();
  });

  it("reports per-thread failures if acquiring the mailbox lease throws", async () => {
    vi.mocked(withSnoozeMutationLease).mockRejectedValueOnce(
      new Error("Database unavailable"),
    );
    const provider = createMockEmailProvider();
    await expect(
      snoozeThreads({
        emailAccountId: "account",
        logger,
        ownerEmail: "owner@example.com",
        provider,
        snoozedUntil,
        threadIds: ["one", "one", "two"],
      }),
    ).resolves.toEqual({
      failedThreadIds: ["one", "two"],
      succeededThreadIds: [],
    });
    expect(provider.archiveThreadWithLabel).not.toHaveBeenCalled();
    expect(scheduleSnoozedThread).not.toHaveBeenCalled();
  });

  it("skips only threads containing a message with an unresolved rollback", async () => {
    vi.mocked(getPendingSnoozeRollbackMessageIds).mockResolvedValueOnce(
      new Set(["pending-message"]),
    );
    const provider = createMockEmailProvider({
      getThread: vi.fn(
        async (threadId: string) =>
          ({
            id: threadId,
            messages: [{ id: `${threadId}-message` }],
          }) as never,
      ),
    });
    await expect(
      snoozeThreads({
        emailAccountId: "account",
        logger,
        ownerEmail: "owner@example.com",
        provider,
        snoozedUntil,
        threadIds: ["pending", "other"],
      }),
    ).resolves.toEqual({
      failedThreadIds: ["pending"],
      succeededThreadIds: ["other"],
    });
    expect(provider.archiveThreadWithLabel).toHaveBeenCalledExactlyOnceWith(
      "other",
      "owner@example.com",
    );
  });

  it("keeps restoration scheduled when the archive outcome is uncertain", async () => {
    const provider = createMockEmailProvider({
      archiveThreadWithLabel: vi
        .fn()
        .mockRejectedValue(new Error("provider failed")),
    });

    const result = await snoozeThreads({
      emailAccountId: "account",
      logger,
      ownerEmail: "owner@example.com",
      provider,
      snoozedUntil,
      threadIds: ["one"],
    });

    expect(result).toEqual({
      failedThreadIds: ["one"],
      succeededThreadIds: [],
    });
    expect(scheduleSnoozedThread).toHaveBeenCalledOnce();
  });

  it("does not archive when restoration could not be scheduled", async () => {
    vi.mocked(scheduleSnoozedThread).mockRejectedValue(new Error("offline"));
    const provider = createMockEmailProvider();

    const result = await snoozeThreads({
      emailAccountId: "account",
      logger,
      ownerEmail: "owner@example.com",
      provider,
      snoozedUntil,
      threadIds: ["one"],
    });

    expect(result.failedThreadIds).toEqual(["one"]);
    expect(provider.archiveThreadWithLabel).not.toHaveBeenCalled();
  });

  it("reports successful and failed threads independently", async () => {
    const provider = createMockEmailProvider({
      archiveThreadWithLabel: vi.fn(async (threadId: string) => {
        if (threadId === "two") throw new Error("provider failed");
      }),
    });

    const result = await snoozeThreads({
      emailAccountId: "account",
      logger,
      ownerEmail: "owner@example.com",
      provider,
      snoozedUntil,
      threadIds: ["one", "two"],
    });

    expect(result).toEqual({
      failedThreadIds: ["two"],
      succeededThreadIds: ["one"],
    });
  });

  it("parks Someday snoozes with no time", async () => {
    const provider = createMockEmailProvider();

    await snoozeThreads({
      emailAccountId: "account",
      logger,
      mode: "SOMEDAY",
      ownerEmail: "owner@example.com",
      provider,
      snoozedUntil: snoozedUntil,
      threadIds: ["one"],
    });

    expect(scheduleSnoozedThread).toHaveBeenCalledWith({
      emailAccountId: "account",
      mode: "SOMEDAY",
      scheduledFor: null,
      threadId: "one",
    });
    expect(provider.archiveThreadWithLabel).toHaveBeenCalledWith(
      "one",
      "owner@example.com",
    );
  });

  it("passes the only-if-no-reply mode through", async () => {
    const provider = createMockEmailProvider();

    await snoozeThreads({
      emailAccountId: "account",
      logger,
      mode: "IF_NO_REPLY",
      ownerEmail: "owner@example.com",
      provider,
      snoozedUntil,
      threadIds: ["one"],
    });

    expect(scheduleSnoozedThread).toHaveBeenCalledWith({
      emailAccountId: "account",
      mode: "IF_NO_REPLY",
      scheduledFor: snoozedUntil,
      threadId: "one",
    });
  });

  it("refuses a dated mode without a time", async () => {
    await expect(
      snoozeThreads({
        emailAccountId: "account",
        logger,
        mode: "IF_NO_REPLY",
        ownerEmail: "owner@example.com",
        provider: createMockEmailProvider(),
        snoozedUntil: null,
        threadIds: ["one"],
      }),
    ).rejects.toThrow("needs a time");
    expect(scheduleSnoozedThread).not.toHaveBeenCalled();
  });
});
