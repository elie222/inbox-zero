import { subDays } from "date-fns/subDays";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import {
  deleteThreadSummaries,
  enforceThreadSummaryRetention,
  THREAD_SUMMARY_RETENTION_DAYS,
} from "./retention";

vi.mock("@/utils/prisma");

const logger = createTestLogger();

describe("enforceThreadSummaryRetention", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.threadSummary.deleteMany.mockResolvedValue({ count: 4 });
  });

  it("deletes summaries unchanged for 90 days", async () => {
    const now = new Date("2026-12-17T12:00:00.000Z");
    const cutoff = subDays(now, 90);

    await expect(
      enforceThreadSummaryRetention({ logger, now }),
    ).resolves.toEqual({ cutoff, threadSummaries: 4 });
    expect(THREAD_SUMMARY_RETENTION_DAYS).toBe(90);
    expect(prisma.threadSummary.deleteMany).toHaveBeenCalledWith({
      where: { updatedAt: { lt: cutoff } },
    });
  });

  it("rejects a retention that is not a whole number of days", async () => {
    await expect(
      enforceThreadSummaryRetention({ days: -1, logger }),
    ).rejects.toThrow("non-negative integer");
    await expect(
      enforceThreadSummaryRetention({ days: 1.5, logger }),
    ).rejects.toThrow("non-negative integer");
    expect(prisma.threadSummary.deleteMany).not.toHaveBeenCalled();
  });
});

describe("deleteThreadSummaries", () => {
  it("deletes every stored summary of the account", async () => {
    prisma.threadSummary.deleteMany.mockResolvedValue({ count: 2 });

    await deleteThreadSummaries("acc-1");

    expect(prisma.threadSummary.deleteMany).toHaveBeenCalledWith({
      where: { emailAccountId: "acc-1" },
    });
  });
});
