import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { createMockEmailProvider } from "@/__tests__/mocks/email-provider.mock";
import prisma from "@/utils/__mocks__/prisma";
import { clearFollowUpLabel } from "@/utils/follow-up/labels";
import { settleAwaitingReplyOnInbound } from "./inbound-reply";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/follow-up/labels", () => ({
  clearFollowUpLabel: vi.fn(),
}));

const logger = createTestLogger();
const SENT_AT = new Date("2026-12-17T10:00:00Z");
const reply = {
  id: "m-reply",
  headers: { from: "Client <client@other.example>" },
};

function provider() {
  const mock = createMockEmailProvider();
  vi.mocked(mock.getLabelByName).mockResolvedValue({
    id: "awaiting-label",
    name: "Awaiting Reply",
    type: "user",
  });
  return mock;
}

function settle(
  overrides: Partial<Parameters<typeof settleAwaitingReplyOnInbound>[0]> = {},
) {
  return settleAwaitingReplyOnInbound({
    emailAccountId: "account-1",
    ownerEmail: "me@company.example",
    threadId: "thread-1",
    message: reply,
    receivedAt: new Date("2026-12-17T12:00:00Z"),
    provider: provider(),
    conversationRulesRun: false,
    logger,
    ...overrides,
  });
}

describe("settleAwaitingReplyOnInbound", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    prisma.threadTracker.updateMany.mockResolvedValue({ count: 1 });
  });

  it("leaves a tracker alone for a message older than the user's send", async () => {
    // Outlook delivers Alice's 09:00 message again when it is flagged at
    // 11:00; the user's 10:00 reply is still waiting.
    prisma.threadTracker.findMany.mockResolvedValue([
      {
        id: "t1",
        followUpAppliedAt: null,
        sentAt: new Date("2026-12-17T10:00:00Z"),
      },
    ] as never);
    const mailbox = provider();

    await expect(
      settle({
        provider: mailbox,
        receivedAt: new Date("2026-12-17T09:00:00Z"),
      }),
    ).resolves.toBe("none");

    expect(prisma.threadTracker.updateMany).not.toHaveBeenCalled();
    expect(mailbox.removeThreadLabel).not.toHaveBeenCalled();
    expect(clearFollowUpLabel).not.toHaveBeenCalled();
  });

  it("does nothing when no conversation waits on a reply", async () => {
    prisma.threadTracker.findMany.mockResolvedValue([]);
    await expect(settle()).resolves.toBe("none");
    expect(prisma.threadTracker.updateMany).not.toHaveBeenCalled();
  });

  it("clears Awaiting Reply and the follow-up state on a reply in EXTERNAL mode with no rules and no AI", async () => {
    prisma.threadTracker.findMany.mockResolvedValue([
      { id: "t1", followUpAppliedAt: null, sentAt: SENT_AT },
    ] as never);
    const mailbox = provider();

    await expect(settle({ provider: mailbox })).resolves.toBe("cleared");

    expect(prisma.threadTracker.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["t1"] } },
      data: { resolved: true },
    });
    expect(mailbox.removeThreadLabel).toHaveBeenCalledWith(
      "thread-1",
      "awaiting-label",
    );
    expect(clearFollowUpLabel).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thread-1",
        triggerMessageId: "m-reply",
      }),
    );
  });

  it("leaves the status to the rules when they run and the mode is not EXTERNAL", async () => {
    prisma.threadTracker.findMany.mockResolvedValue([
      { id: "t1", followUpAppliedAt: null, sentAt: SENT_AT },
    ] as never);
    prisma.emailAccount.findUnique.mockResolvedValue({
      followUpReminderMode: "AI",
    } as never);

    await expect(settle({ conversationRulesRun: true })).resolves.toBe(
      "left-to-rules",
    );
    expect(prisma.threadTracker.updateMany).not.toHaveBeenCalled();
  });

  it("clears in EXTERNAL mode even when the rules run", async () => {
    prisma.threadTracker.findMany.mockResolvedValue([
      { id: "t1", followUpAppliedAt: null, sentAt: SENT_AT },
    ] as never);
    prisma.emailAccount.findUnique.mockResolvedValue({
      followUpReminderMode: "EXTERNAL",
    } as never);

    await expect(settle({ conversationRulesRun: true })).resolves.toBe(
      "cleared",
    );
  });

  it("never treats the user's own message as a reply", async () => {
    prisma.threadTracker.findMany.mockResolvedValue([
      { id: "t1", followUpAppliedAt: null, sentAt: SENT_AT },
    ] as never);
    await expect(
      settle({
        message: { id: "m2", headers: { from: "me@company.example" } },
      }),
    ).resolves.toBe("own-message");
    expect(prisma.threadTracker.updateMany).not.toHaveBeenCalled();
    expect(clearFollowUpLabel).not.toHaveBeenCalled();
  });

  it("recognises the copy a returned Outlook reminder put in the Inbox", async () => {
    prisma.threadTracker.findMany.mockResolvedValue([
      { id: "t1", followUpAppliedAt: new Date(), sentAt: SENT_AT },
    ] as never);
    await expect(
      settle({
        message: { id: "copy", headers: { from: "Me <me@company.example>" } },
      }),
    ).resolves.toBe("reminder-copy");
  });
});
