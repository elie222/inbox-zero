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
    prisma.$transaction.mockResolvedValue([
      [{ locked: true }],
      { count: 1 },
      { count: 0 },
      0,
      { count: 1 },
    ] as never);

    await updateMailSplit({
      emailAccountId: "acc-1",
      id: "split-1",
      name: "Billing",
      matchAll: true,
      filters: [],
    });

    expect(batched().at(-1)).toBe(FALLBACK);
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
