import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import {
  deleteMailSplit,
  removeLabelFromMailSplits,
  updateMailSplit,
} from "@/utils/split-inbox/splits.server";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");

const FALLBACK = "fallback-to-high-priority";

const read = {
  name: "Finance",
  matchAll: false,
  filters: [{ kind: "FROM" as const, value: "@bank.com" }],
};

function update() {
  return updateMailSplit({
    emailAccountId: "acc-1",
    id: "split-1",
    name: "Money",
    matchAll: false,
    filters: [{ kind: "FROM", value: "@bank.com" }],
    expected: read,
  });
}

// updateMailSplit reads and writes inside one interactive transaction.
function runInteractiveTransactions() {
  prisma.$transaction.mockImplementation(((
    run: (tx: typeof prisma) => unknown,
  ) => run(prisma)) as never);
}

describe("updateMailSplit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runInteractiveTransactions();
    prisma.mailSplit.updateMany.mockResolvedValue({ count: 1 });
  });

  it("saves when the split still matches what the caller read", async () => {
    prisma.mailSplit.findFirst.mockResolvedValue(read as never);

    await update();

    expect(prisma.$queryRaw).toHaveBeenCalled();
    expect(prisma.mailSplit.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "split-1", emailAccountId: "acc-1" },
      }),
    );
    expect(prisma.mailSplit.updateMany).toHaveBeenCalledWith({
      where: { id: "split-1", emailAccountId: "acc-1" },
      data: { name: "Money", matchAll: false },
    });
    expect(prisma.$executeRaw).toHaveBeenCalled();
  });

  it("refuses a split whose conditions changed since the read, whatever its updatedAt", async () => {
    // A sender added in between leaves updatedAt alone, and two edits can
    // share a millisecond, so the conditions themselves are compared.
    prisma.mailSplit.findFirst.mockResolvedValue({
      ...read,
      filters: [...read.filters, { kind: "FROM", value: "@stripe.com" }],
    } as never);

    await expect(update()).rejects.toThrow("changed while this update ran");
    expect(prisma.mailSplit.updateMany).not.toHaveBeenCalled();
    expect(prisma.mailSplitFilter.deleteMany).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.emailAccount.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a split renamed since the read", async () => {
    prisma.mailSplit.findFirst.mockResolvedValue({
      ...read,
      name: "Bills",
    } as never);

    await expect(update()).rejects.toThrow("changed while this update ran");
    expect(prisma.mailSplit.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a split of another mailbox without touching its conditions", async () => {
    prisma.mailSplit.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      updateMailSplit({
        emailAccountId: "acc-1",
        id: "foreign",
        name: "Mine",
        matchAll: true,
        filters: [{ kind: "FROM", value: "@bank.com" }],
      }),
    ).rejects.toThrow("Split not found");
    expect(prisma.mailSplitFilter.deleteMany).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it("saves Hide when empty with the split", async () => {
    prisma.mailSplit.findFirst.mockResolvedValue(read as never);

    await updateMailSplit({
      emailAccountId: "acc-1",
      id: "split-1",
      name: "Finance",
      matchAll: false,
      hideWhenEmpty: true,
      filters: read.filters,
      expected: read,
    });

    expect(prisma.mailSplit.updateMany).toHaveBeenCalledWith({
      where: { id: "split-1", emailAccountId: "acc-1" },
      data: { name: "Finance", matchAll: false, hideWhenEmpty: true },
    });
  });
});

describe("split changes keep Split notifications from going silent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.updateMany.mockReturnValue(FALLBACK as never);
  });

  const batched = () =>
    vi.mocked(prisma.$transaction).mock.calls[0][0] as unknown as unknown[];

  it("falls back in the same transaction as deleting a split, and says so", async () => {
    prisma.$transaction.mockResolvedValue([
      [{ locked: true }],
      { count: 1 },
      { count: 1 },
    ] as never);

    await expect(
      deleteMailSplit({ emailAccountId: "acc-1", id: "split-1" }),
    ).resolves.toEqual({ notificationsReset: true });

    expect(batched().at(-1)).toBe(FALLBACK);
    expect(prisma.emailAccount.updateMany).toHaveBeenCalledWith({
      where: {
        id: "acc-1",
        mailNotificationMode: "SPLITS",
        mailSplits: { none: { notify: true, filters: { some: {} } } },
      },
      data: { mailNotificationMode: "HIGH_PRIORITY" },
    });
  });

  it("leaves the mode alone when other splits still notify", async () => {
    prisma.$transaction.mockResolvedValue([
      [{ locked: true }],
      { count: 1 },
      { count: 0 },
    ] as never);

    await expect(
      deleteMailSplit({ emailAccountId: "acc-1", id: "split-1" }),
    ).resolves.toEqual({ notificationsReset: false });
  });

  it("checks after a split's conditions are replaced, which can empty it", async () => {
    runInteractiveTransactions();
    prisma.mailSplit.updateMany.mockResolvedValue({ count: 1 });
    const order: string[] = [];
    prisma.$executeRaw.mockImplementation((() => {
      order.push("insert conditions");
      return Promise.resolve(0);
    }) as never);
    prisma.emailAccount.updateMany.mockImplementation((() => {
      order.push("fall back");
      return Promise.resolve({ count: 0 });
    }) as never);

    await updateMailSplit({
      emailAccountId: "acc-1",
      id: "split-1",
      name: "Billing",
      matchAll: true,
      filters: [],
    });

    expect(order).toEqual(["insert conditions", "fall back"]);
    expect(prisma.emailAccount.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "acc-1" }),
      }),
    );
  });

  it("checks after a deleted label takes its splits with it", async () => {
    prisma.$transaction.mockResolvedValue([] as never);

    await removeLabelFromMailSplits({
      emailAccountId: "acc-1",
      labelId: "Label_1",
    });

    expect(batched().at(-1)).toBe(FALLBACK);
  });
});
