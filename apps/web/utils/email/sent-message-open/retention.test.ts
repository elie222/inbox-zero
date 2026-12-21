import { subDays } from "date-fns/subDays";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import {
  clearSentMessageOpenDetails,
  enforceSentMessageOpenDetailsRetention,
} from "./retention";

vi.mock("@/utils/prisma");

const logger = createTestLogger();

describe("enforceSentMessageOpenDetailsRetention", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.sentMessageOpen.updateMany.mockResolvedValue({ count: 2 });
  });

  it("clears subjects and recipients of messages not opened for 90 days", async () => {
    const now = new Date("2026-12-17T12:00:00Z");
    const cutoff = subDays(now, 90);

    const result = await enforceSentMessageOpenDetailsRetention({
      logger,
      now,
    });

    expect(result).toEqual({ cutoff, sentMessageOpens: 2 });
    expect(prisma.sentMessageOpen.updateMany).toHaveBeenCalledWith({
      where: {
        OR: [{ subject: { not: null } }, { recipients: { not: null } }],
        AND: [
          {
            OR: [
              { lastOpenedAt: { lt: cutoff } },
              { lastOpenedAt: null, createdAt: { lt: cutoff } },
            ],
          },
        ],
      },
      data: { subject: null, recipients: null },
    });
  });

  it("refuses a negative or fractional number of days", async () => {
    await expect(
      enforceSentMessageOpenDetailsRetention({ days: -1, logger }),
    ).rejects.toThrow("non-negative integer");
  });
});

describe("clearSentMessageOpenDetails", () => {
  it("clears every stored detail of the account", async () => {
    await clearSentMessageOpenDetails("acc-1");
    expect(prisma.sentMessageOpen.updateMany).toHaveBeenCalledWith({
      where: {
        emailAccountId: "acc-1",
        OR: [{ subject: { not: null } }, { recipients: { not: null } }],
      },
      data: { subject: null, recipients: null },
    });
  });
});
