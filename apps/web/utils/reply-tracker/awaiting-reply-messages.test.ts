import { beforeEach, describe, expect, it, vi } from "vitest";
import { SystemType, ThreadTrackerType } from "@/generated/prisma/enums";
import prisma from "@/utils/__mocks__/prisma";
import {
  AWAITING_REPLY_MESSAGE_LIMIT,
  getAwaitingReplyMessages,
} from "./awaiting-reply-messages";

vi.mock("@/utils/prisma");

describe("getAwaitingReplyMessages", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("reports tracking off and reads no trackers without the rule", async () => {
    prisma.rule.findFirst.mockResolvedValue(null);

    await expect(getAwaitingReplyMessages("account-1")).resolves.toEqual({
      trackingEnabled: false,
      messageIds: [],
    });
    expect(prisma.rule.findFirst).toHaveBeenCalledWith({
      where: {
        emailAccountId: "account-1",
        systemType: SystemType.AWAITING_REPLY,
        enabled: true,
      },
      select: { id: true },
    });
    expect(prisma.threadTracker.findMany).not.toHaveBeenCalled();
  });

  it("lists the open awaiting trackers' messages, newest first", async () => {
    prisma.rule.findFirst.mockResolvedValue({ id: "rule-1" } as never);
    prisma.threadTracker.findMany.mockResolvedValue([
      { messageId: "m-2" },
      { messageId: "m-1" },
    ] as never);

    await expect(getAwaitingReplyMessages("account-1")).resolves.toEqual({
      trackingEnabled: true,
      messageIds: ["m-2", "m-1"],
    });
    expect(prisma.threadTracker.findMany).toHaveBeenCalledWith({
      where: {
        emailAccountId: "account-1",
        type: ThreadTrackerType.AWAITING,
        resolved: false,
      },
      orderBy: { sentAt: "desc" },
      take: AWAITING_REPLY_MESSAGE_LIMIT,
      select: { messageId: true },
    });
  });
});
