import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { listRecentOpens } from "./recent-opens";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");

const logger = createTestLogger();

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: "open-1",
    messageId: "message-1",
    threadId: "thread-1",
    subject: "Proposal",
    recipients: "Ada <ada@example.com>",
    firstOpenedAt: new Date("2026-12-10T09:00:00Z"),
    lastOpenedAt: new Date("2026-12-12T15:30:00Z"),
    openCount: 3,
    ...overrides,
  };
}

describe("listRecentOpens", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findUnique.mockResolvedValue({
      sentMessageOpenTrackingEnabled: true,
    } as never);
  });

  it("lists opened sent messages, most recently opened first", async () => {
    prisma.sentMessageOpen.findMany.mockResolvedValue([row()] as never);

    const result = await listRecentOpens({
      emailAccountId: "account-1",
      logger,
    });

    expect(prisma.sentMessageOpen.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          emailAccountId: "account-1",
          messageId: { not: null },
          lastOpenedAt: { not: null },
        },
        orderBy: { lastOpenedAt: "desc" },
        take: 50,
      }),
    );
    expect(result).toEqual({
      readStatusEnabled: true,
      opens: [
        {
          messageId: "message-1",
          threadId: "thread-1",
          subject: "Proposal",
          recipients: "Ada <ada@example.com>",
          firstOpenedAt: "2026-12-10T09:00:00.000Z",
          lastOpenedAt: "2026-12-12T15:30:00.000Z",
          openCount: 3,
        },
      ],
    });
  });

  it("shows nothing while read statuses are off", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      sentMessageOpenTrackingEnabled: false,
    } as never);

    const result = await listRecentOpens({
      emailAccountId: "account-1",
      logger,
    });

    expect(result).toEqual({ readStatusEnabled: false, opens: [] });
    expect(prisma.sentMessageOpen.findMany).not.toHaveBeenCalled();
  });

  it.each([
    [0, 1],
    [500, 100],
    [Number.NaN, 50],
    [10, 10],
  ])("keeps the limit %s within bounds as %s", async (limit, take) => {
    prisma.sentMessageOpen.findMany.mockResolvedValue([] as never);

    await listRecentOpens({ emailAccountId: "account-1", limit, logger });

    expect(prisma.sentMessageOpen.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take }),
    );
  });

  it("reads older messages' subject and recipients once and remembers them", async () => {
    prisma.sentMessageOpen.findMany.mockResolvedValue([
      row({ subject: null, recipients: null }),
    ] as never);
    const provider = {
      getMessagesBatch: vi.fn().mockResolvedValue([
        {
          id: "message-1",
          headers: {
            subject: "Older proposal",
            to: "Ada <ada@example.com>",
            cc: "bo@example.com",
          },
        },
      ]),
    };

    const result = await listRecentOpens({
      emailAccountId: "account-1",
      getProvider: async () => provider as never,
      logger,
    });

    expect(provider.getMessagesBatch).toHaveBeenCalledWith(["message-1"]);
    expect(prisma.sentMessageOpen.update).toHaveBeenCalledWith({
      where: { id: "open-1" },
      data: {
        subject: "Older proposal",
        recipients: "Ada <ada@example.com>, bo@example.com",
      },
    });
    expect(result.opens[0]).toMatchObject({
      subject: "Older proposal",
      recipients: "Ada <ada@example.com>, bo@example.com",
    });
  });

  it("marks a message the mailbox no longer has, so it is read only once", async () => {
    prisma.sentMessageOpen.findMany.mockResolvedValueOnce([
      row({ subject: null, recipients: null }),
    ] as never);
    const provider = { getMessagesBatch: vi.fn().mockResolvedValue([]) };

    const result = await listRecentOpens({
      emailAccountId: "account-1",
      getProvider: async () => provider as never,
      logger,
    });

    expect(prisma.sentMessageOpen.update).toHaveBeenCalledWith({
      where: { id: "open-1" },
      data: { subject: "", recipients: "" },
    });
    expect(result.opens[0]).toMatchObject({ subject: null, recipients: null });

    // The next request reads the marked row and leaves the mailbox alone.
    prisma.sentMessageOpen.findMany.mockResolvedValueOnce([
      row({ subject: "", recipients: "" }),
    ] as never);
    provider.getMessagesBatch.mockClear();
    const again = await listRecentOpens({
      emailAccountId: "account-1",
      getProvider: async () => provider as never,
      logger,
    });

    expect(provider.getMessagesBatch).not.toHaveBeenCalled();
    expect(again.opens[0]).toMatchObject({ subject: null, recipients: null });
  });

  it("still lists the opens when the mailbox cannot be read", async () => {
    prisma.sentMessageOpen.findMany.mockResolvedValue([
      row({ subject: null, recipients: null }),
    ] as never);

    const result = await listRecentOpens({
      emailAccountId: "account-1",
      getProvider: async () => {
        throw new Error("token expired");
      },
      logger,
    });

    expect(result.opens).toHaveLength(1);
    expect(result.opens[0].subject).toBeNull();
  });

  it("does not touch the mailbox when every open already has its details", async () => {
    prisma.sentMessageOpen.findMany.mockResolvedValue([row()] as never);
    const getProvider = vi.fn();

    await listRecentOpens({ emailAccountId: "account-1", getProvider, logger });

    expect(getProvider).not.toHaveBeenCalled();
  });
});
