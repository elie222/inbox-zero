import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { BlockedSenderKind } from "@/generated/prisma/enums";
import type { EmailProvider } from "@/utils/email/types";
import {
  blockSender,
  isBlockFilterFor,
  listBlockedSenders,
  unblockSender,
} from "@/utils/senders/block";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");

const logger = createTestLogger();
const createdAt = new Date("2026-12-01T10:00:00.000Z");

function makeProvider(overrides: Partial<EmailProvider> = {}) {
  return {
    name: "google",
    createBlockFilter: vi.fn().mockResolvedValue({ filterId: "filter-1" }),
    deleteFilter: vi.fn().mockResolvedValue({ status: 204 }),
    getFiltersList: vi.fn().mockResolvedValue([]),
    hasFilter: vi.fn().mockResolvedValue(true),
    ...overrides,
  } as unknown as EmailProvider & {
    hasFilter: ReturnType<typeof vi.fn>;
    createBlockFilter: ReturnType<typeof vi.fn>;
    deleteFilter: ReturnType<typeof vi.fn>;
    getFiltersList: ReturnType<typeof vi.fn>;
  };
}

describe("blockSender", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates the provider filter and records the block", async () => {
    const provider = makeProvider();
    prisma.blockedSender.findUnique.mockResolvedValue(null);
    prisma.blockedSender.upsert.mockResolvedValue({
      id: "b1",
      kind: BlockedSenderKind.DOMAIN,
      value: "example.com",
      createdAt,
      providerFilterId: "filter-1",
    } as never);

    const result = await blockSender({
      emailAccountId: "acc-1",
      ownEmail: "me@company.example",
      emailProvider: provider,
      value: "News <news@example.com>",
      kind: "domain",
      logger,
    });

    expect(provider.createBlockFilter).toHaveBeenCalledWith({
      from: "@example.com",
    });
    expect(prisma.blockedSender.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          emailAccountId_value: {
            emailAccountId: "acc-1",
            value: "example.com",
          },
        },
        create: {
          emailAccountId: "acc-1",
          kind: BlockedSenderKind.DOMAIN,
          value: "example.com",
          providerFilterId: "filter-1",
        },
      }),
    );
    expect(result).toEqual({
      id: "b1",
      kind: "domain",
      value: "example.com",
      createdAt: createdAt.toISOString(),
      alreadyBlocked: false,
      movesTo: "trash",
      matchesLongerDomains: false,
    });
  });

  it("refuses a shared mail domain before touching the provider", async () => {
    const provider = makeProvider();
    await expect(
      blockSender({
        emailAccountId: "acc-1",
        emailProvider: provider,
        value: "someone@gmail.com",
        kind: "domain",
        logger,
      }),
    ).rejects.toThrow("gmail.com is a shared mail domain");
    expect(provider.createBlockFilter).not.toHaveBeenCalled();
    expect(prisma.blockedSender.upsert).not.toHaveBeenCalled();
  });

  it("refuses an Outlook domain block that would also catch gmail.com", async () => {
    const provider = makeProvider({ name: "microsoft" } as never);
    await expect(
      blockSender({
        emailAccountId: "acc-1",
        emailProvider: provider,
        value: "spammer@gmail.co",
        kind: "domain",
        logger,
      }),
    ).rejects.toThrow("would also block a shared mail domain");
    expect(provider.createBlockFilter).not.toHaveBeenCalled();
  });

  it("leaves a block whose filter still exists alone instead of adding another", async () => {
    const provider = makeProvider({ name: "microsoft" } as never);
    const row = {
      id: "b1",
      kind: BlockedSenderKind.ADDRESS,
      value: "a@example.com",
      createdAt,
      providerFilterId: "old-filter",
    };
    prisma.blockedSender.findUnique.mockResolvedValue(row as never);
    prisma.blockedSender.upsert.mockResolvedValue(row as never);

    const result = await blockSender({
      emailAccountId: "acc-1",
      emailProvider: provider,
      value: "a@example.com",
      logger,
    });

    expect(provider.hasFilter).toHaveBeenCalledWith("old-filter");
    expect(provider.createBlockFilter).not.toHaveBeenCalled();
    expect(prisma.blockedSender.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: {
          kind: BlockedSenderKind.ADDRESS,
          providerFilterId: "old-filter",
        },
      }),
    );
    expect(result.alreadyBlocked).toBe(true);
  });

  it("creates the filter again when it was removed in the provider's settings", async () => {
    const provider = makeProvider({
      hasFilter: vi.fn().mockResolvedValue(false),
      createBlockFilter: vi.fn().mockResolvedValue({ filterId: "new-filter" }),
    });
    prisma.blockedSender.findUnique.mockResolvedValue({
      id: "b1",
      kind: BlockedSenderKind.ADDRESS,
      value: "a@example.com",
      createdAt,
      providerFilterId: "old-filter",
    } as never);
    prisma.blockedSender.upsert.mockResolvedValue({
      id: "b1",
      kind: BlockedSenderKind.ADDRESS,
      value: "a@example.com",
      createdAt,
      providerFilterId: "new-filter",
    } as never);

    await blockSender({
      emailAccountId: "acc-1",
      emailProvider: provider,
      value: "a@example.com",
      logger,
    });

    expect(provider.createBlockFilter).toHaveBeenCalledWith({
      from: "a@example.com",
    });
    expect(prisma.blockedSender.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: {
          kind: BlockedSenderKind.ADDRESS,
          providerFilterId: "new-filter",
        },
      }),
    );
  });

  it("says an Outlook domain block also catches longer domains", async () => {
    const provider = makeProvider({ name: "microsoft" } as never);
    prisma.blockedSender.findUnique.mockResolvedValue(null);
    prisma.blockedSender.upsert.mockResolvedValue({
      id: "b1",
      kind: BlockedSenderKind.DOMAIN,
      value: "example.co",
      createdAt,
      providerFilterId: "rule-1",
    } as never);

    const result = await blockSender({
      emailAccountId: "acc-1",
      emailProvider: provider,
      value: "example.co",
      kind: "domain",
      logger,
    });
    expect(result.matchesLongerDomains).toBe(true);
    expect(provider.createBlockFilter).toHaveBeenCalledWith({
      from: "@example.co",
    });
  });

  it("reports that Outlook sends blocked mail to Junk Email", async () => {
    const provider = makeProvider({ name: "microsoft" } as never);
    prisma.blockedSender.findUnique.mockResolvedValue(null);
    prisma.blockedSender.upsert.mockResolvedValue({
      id: "b1",
      kind: BlockedSenderKind.ADDRESS,
      value: "a@example.com",
      createdAt,
      providerFilterId: "rule-1",
    } as never);

    const result = await blockSender({
      emailAccountId: "acc-1",
      emailProvider: provider,
      value: "a@example.com",
      logger,
    });
    expect(result.movesTo).toBe("junk");
  });
});

describe("unblockSender", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("deletes the provider filter and the record", async () => {
    const provider = makeProvider();
    prisma.blockedSender.findFirst.mockResolvedValue({
      id: "b1",
      kind: BlockedSenderKind.ADDRESS,
      value: "a@example.com",
      createdAt,
      providerFilterId: "filter-1",
    } as never);

    await unblockSender({
      emailAccountId: "acc-1",
      emailProvider: provider,
      id: "b1",
      logger,
    });

    expect(prisma.blockedSender.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "b1", emailAccountId: "acc-1" } }),
    );
    expect(provider.deleteFilter).toHaveBeenCalledWith("filter-1");
    expect(prisma.blockedSender.delete).toHaveBeenCalledWith({
      where: { id: "b1" },
    });
  });

  it("treats a filter that is already gone as removed", async () => {
    const provider = makeProvider({
      deleteFilter: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error("gone"), { statusCode: 404 }),
        ),
    });
    prisma.blockedSender.findUnique.mockResolvedValue({
      id: "b1",
      kind: BlockedSenderKind.DOMAIN,
      value: "example.com",
      createdAt,
      providerFilterId: "filter-1",
    } as never);

    await unblockSender({
      emailAccountId: "acc-1",
      emailProvider: provider,
      value: "@Example.com",
      logger,
    });

    expect(prisma.blockedSender.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          emailAccountId_value: {
            emailAccountId: "acc-1",
            value: "example.com",
          },
        },
      }),
    );
    expect(prisma.blockedSender.delete).toHaveBeenCalled();
  });

  it("keeps the record when the provider refuses the delete", async () => {
    const provider = makeProvider({
      deleteFilter: vi.fn().mockRejectedValue(new Error("server error")),
    });
    prisma.blockedSender.findFirst.mockResolvedValue({
      id: "b1",
      kind: BlockedSenderKind.ADDRESS,
      value: "a@example.com",
      createdAt,
      providerFilterId: "filter-1",
    } as never);

    await expect(
      unblockSender({
        emailAccountId: "acc-1",
        emailProvider: provider,
        id: "b1",
        logger,
      }),
    ).rejects.toThrow("server error");
    expect(prisma.blockedSender.delete).not.toHaveBeenCalled();
  });

  it("looks the filter up by its criteria when no ID was stored", async () => {
    const provider = makeProvider({
      getFiltersList: vi.fn().mockResolvedValue([
        {
          id: "other",
          criteria: { from: "@example.com" },
          action: { addLabelIds: ["Label_1"] },
        },
        {
          id: "users-own-archive",
          criteria: { from: "@example.com" },
          action: { addLabelIds: ["Label_2"], removeLabelIds: ["INBOX"] },
        },
        {
          id: "block",
          criteria: { from: "@example.com" },
          action: { addLabelIds: ["TRASH"], removeLabelIds: ["INBOX"] },
        },
      ]),
    });
    prisma.blockedSender.findFirst.mockResolvedValue({
      id: "b1",
      kind: BlockedSenderKind.DOMAIN,
      value: "example.com",
      createdAt,
      providerFilterId: null,
    } as never);

    await unblockSender({
      emailAccountId: "acc-1",
      emailProvider: provider,
      id: "b1",
      logger,
    });

    expect(provider.deleteFilter).toHaveBeenCalledTimes(1);
    expect(provider.deleteFilter).toHaveBeenCalledWith("block");
  });

  it("finds an Outlook block rule by its name, not any rule that moves mail", async () => {
    const provider = makeProvider({
      name: "microsoft",
      getFiltersList: vi.fn().mockResolvedValue([
        {
          id: "receipts",
          name: "Receipts",
          criteria: { from: "@example.com" },
          action: { removeLabelIds: ["INBOX"] },
        },
        {
          id: "rule-1",
          name: "Block @example.com",
          criteria: { from: "@example.com" },
          action: { removeLabelIds: ["INBOX"] },
        },
      ]),
    } as never);
    prisma.blockedSender.findFirst.mockResolvedValue({
      id: "b1",
      kind: BlockedSenderKind.DOMAIN,
      value: "example.com",
      createdAt,
      providerFilterId: null,
    } as never);

    await unblockSender({
      emailAccountId: "acc-1",
      emailProvider: provider,
      id: "b1",
      logger,
    });

    expect(provider.deleteFilter).toHaveBeenCalledTimes(1);
    expect(provider.deleteFilter).toHaveBeenCalledWith("rule-1");
  });

  it("reports a sender that is not blocked", async () => {
    prisma.blockedSender.findFirst.mockResolvedValue(null);
    await expect(
      unblockSender({
        emailAccountId: "acc-1",
        emailProvider: makeProvider(),
        id: "missing",
        logger,
      }),
    ).rejects.toThrow("That sender is not blocked.");
  });
});

describe("listBlockedSenders", () => {
  it("returns the account's blocks newest first", async () => {
    prisma.blockedSender.findMany.mockResolvedValue([
      {
        id: "b1",
        kind: BlockedSenderKind.ADDRESS,
        value: "a@example.com",
        createdAt,
        providerFilterId: "f",
      },
    ] as never);

    await expect(listBlockedSenders("acc-1")).resolves.toEqual([
      {
        id: "b1",
        kind: "address",
        value: "a@example.com",
        createdAt: createdAt.toISOString(),
      },
    ]);
    expect(prisma.blockedSender.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { emailAccountId: "acc-1" },
        orderBy: { createdAt: "desc" },
      }),
    );
  });
});

describe("isBlockFilterFor", () => {
  const target = { kind: "address" as const, value: "a@example.com" };

  it("matches only Gmail's Trash filter for exactly that sender", () => {
    const trash = {
      id: "f1",
      criteria: { from: "A@example.com" },
      action: { addLabelIds: ["TRASH"], removeLabelIds: ["INBOX"] },
    };
    expect(isBlockFilterFor(trash, target, "google")).toBe(true);
    expect(
      isBlockFilterFor(
        { ...trash, action: { removeLabelIds: ["INBOX"] } },
        target,
        "google",
      ),
    ).toBe(false);
    expect(
      isBlockFilterFor(
        { ...trash, criteria: { from: "b@example.com" } },
        target,
        "google",
      ),
    ).toBe(false);
  });

  it("matches Outlook rules by the block's name", () => {
    expect(
      isBlockFilterFor(
        { id: "r1", name: "Block a@example.com" },
        target,
        "microsoft",
      ),
    ).toBe(true);
    expect(
      isBlockFilterFor(
        {
          id: "r2",
          name: "Filter for a@example.com",
          criteria: { from: "a@example.com" },
          action: { removeLabelIds: ["INBOX"] },
        },
        target,
        "microsoft",
      ),
    ).toBe(false);
  });
});
