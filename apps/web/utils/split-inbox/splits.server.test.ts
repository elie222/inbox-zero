import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { updateMailSplit } from "./splits.server";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");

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

describe("updateMailSplit", () => {
  beforeEach(() => {
    prisma.$transaction.mockImplementation(((
      run: (tx: typeof prisma) => unknown,
    ) => run(prisma)) as never);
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
});
