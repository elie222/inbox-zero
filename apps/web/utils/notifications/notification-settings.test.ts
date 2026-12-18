import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { MailNotificationMode } from "@/generated/prisma/enums";
import {
  fallBackWhenNoNotifySplits,
  getNotificationDecisionSettings,
  getNotificationSettings,
  updateNotificationSettings,
  updateNotificationSettingsBody,
} from "@/utils/notifications/notification-settings";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");

const stored = {
  mailNotificationMode: MailNotificationMode.SPLITS,
  mailSplits: [
    { id: "split-1", name: "Billing", notify: true },
    { id: "split-2", name: "Team", notify: false },
  ],
};

describe("notification settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findUnique.mockResolvedValue(stored as never);
    prisma.$transaction.mockResolvedValue([] as never);
  });

  it("reads the mode and which splits notify, leaving All out", async () => {
    await expect(
      getNotificationSettings({ emailAccountId: "acc-1" }),
    ).resolves.toEqual({ mode: "SPLITS", splits: stored.mailSplits });
    expect(prisma.emailAccount.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          mailSplits: expect.objectContaining({
            where: { filters: { some: {} } },
          }),
        }),
      }),
    );
  });

  it("stores the mode and replaces the chosen splits", async () => {
    prisma.mailSplit.findMany.mockResolvedValue([{ id: "split-2" }] as never);
    await updateNotificationSettings({
      emailAccountId: "acc-1",
      mode: MailNotificationMode.SPLITS,
      splitIds: ["split-2"],
    });
    expect(prisma.emailAccount.update).toHaveBeenCalledWith({
      where: { id: "acc-1" },
      data: { mailNotificationMode: "SPLITS" },
    });
    expect(prisma.mailSplit.updateMany).toHaveBeenCalledWith({
      where: {
        emailAccountId: "acc-1",
        id: { notIn: ["split-2"] },
        notify: true,
      },
      data: { notify: false },
    });
    expect(prisma.mailSplit.updateMany).toHaveBeenCalledWith({
      where: { emailAccountId: "acc-1", id: { in: ["split-2"] } },
      data: { notify: true },
    });
  });

  it("refuses splits of another account", async () => {
    prisma.mailSplit.findMany.mockResolvedValue([] as never);
    await expect(
      updateNotificationSettings({
        emailAccountId: "acc-1",
        mode: MailNotificationMode.SPLITS,
        splitIds: ["foreign"],
      }),
    ).rejects.toThrow("Split not found");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("needs a split before Split mode can be chosen", async () => {
    prisma.mailSplit.findMany.mockResolvedValue([] as never);
    await expect(
      updateNotificationSettings({
        emailAccountId: "acc-1",
        mode: MailNotificationMode.SPLITS,
      }),
    ).rejects.toThrow("Choose at least one split");
  });

  it("changes only the mode when no splits are given", async () => {
    await updateNotificationSettings({
      emailAccountId: "acc-1",
      mode: MailNotificationMode.OFF,
    });
    expect(prisma.emailAccount.update).toHaveBeenCalled();
    expect(prisma.mailSplit.updateMany).not.toHaveBeenCalled();
  });

  it("rejects an unknown mode and repeated splits", () => {
    expect(
      updateNotificationSettingsBody.safeParse({ mode: "SOMETIMES" }).success,
    ).toBe(false);
    expect(
      updateNotificationSettingsBody.safeParse({
        mode: "SPLITS",
        splitIds: ["a", "a"],
      }).success,
    ).toBe(false);
  });

  it("reports no mode for an account that never picked one", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue(null);
    await expect(getNotificationDecisionSettings("acc-1")).resolves.toEqual({
      mode: null,
      notifySplits: [],
    });
    prisma.emailAccount.findUnique.mockResolvedValue({
      mailNotificationMode: null,
      mailSplits: [],
    } as never);
    await expect(
      getNotificationSettings({ emailAccountId: "acc-1" }),
    ).resolves.toEqual({ mode: null, splits: [] });
  });

  it("moves Split mode back to High priority once no split notifies", () => {
    fallBackWhenNoNotifySplits("acc-1");
    expect(prisma.emailAccount.updateMany).toHaveBeenCalledWith({
      where: {
        id: "acc-1",
        mailNotificationMode: "SPLITS",
        mailSplits: { none: { notify: true, filters: { some: {} } } },
      },
      data: { mailNotificationMode: "HIGH_PRIORITY" },
    });
  });
});
