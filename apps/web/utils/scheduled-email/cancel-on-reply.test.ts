import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createScopedLogger } from "@/utils/logger";
import {
  cancelScheduledEmailsOnReply,
  findRecipientReply,
  getScheduledRecipients,
  isRecipientReply,
  markCancelledByReply,
} from "./cancel-on-reply";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");

const logger = createScopedLogger("cancel-on-reply-test");
const scheduledAt = new Date("2026-09-05T10:00:00Z");
const now = new Date("2026-09-05T12:00:00Z");
const payload = {
  email: {
    to: "Client <client@example.com>",
    cc: "second@example.com, Third <third@example.com>",
    bcc: "hidden@example.com",
  },
};

function message(from: string, at: Date, labelIds: string[] = []) {
  return {
    headers: { from },
    labelIds,
    internalDate: String(at.getTime()),
    date: at.toISOString(),
  };
}

describe("getScheduledRecipients", () => {
  it("reads To, Cc and Bcc, lowercased", () => {
    expect([...getScheduledRecipients(payload)].sort()).toEqual([
      "client@example.com",
      "hidden@example.com",
      "second@example.com",
      "third@example.com",
    ]);
  });

  it("is empty for a payload without an email", () => {
    expect(getScheduledRecipients({}).size).toBe(0);
    expect(getScheduledRecipients(null).size).toBe(0);
  });
});

describe("isRecipientReply", () => {
  const options = {
    recipients: getScheduledRecipients(payload),
    ownerEmail: "me@example.com",
    scheduledAt,
  };

  it("counts a recipient's message written after scheduling", () => {
    expect(
      isRecipientReply(
        message("CLIENT@example.com", new Date("2026-09-05T11:00:00Z")),
        options,
      ),
    ).toBe(true);
  });

  it.each([
    ["someone not on the email", message("stranger@example.com", now)],
    ["the user", message("Me <me@example.com>", now)],
    ["a draft", message("client@example.com", now, ["DRAFT"])],
    ["a sent copy", message("client@example.com", now, ["SENT"])],
    [
      "an earlier message",
      message("client@example.com", new Date("2026-09-05T09:00:00Z")),
    ],
  ])("ignores %s", (_label, item) => {
    expect(isRecipientReply(item, options)).toBe(false);
  });

  it("finds the first reply in a thread", () => {
    const reply = message("third@example.com", now);
    expect(
      findRecipientReply(
        [message("me@example.com", now), reply, message("x@example.com", now)],
        options,
      ),
    ).toBe(reply);
  });
});

describe("cancelScheduledEmailsOnReply", () => {
  beforeEach(() => vi.resetAllMocks());

  it("cancels the thread's pending sends whose recipient replied", async () => {
    prisma.scheduledEmail.findMany.mockResolvedValue([
      { id: "s1", payload, createdAt: scheduledAt },
      {
        id: "s2",
        payload: { email: { to: "other@example.com" } },
        createdAt: scheduledAt,
      },
    ] as never);
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 1 });

    const cancelled = await cancelScheduledEmailsOnReply({
      emailAccountId: "account",
      ownerEmail: "me@example.com",
      threadId: "thread",
      message: message("client@example.com", now),
      logger,
      now,
    });

    expect(cancelled).toEqual(["s1"]);
    expect(prisma.scheduledEmail.findMany).toHaveBeenCalledWith({
      where: {
        emailAccountId: "account",
        threadId: "thread",
        cancelOnReply: true,
        heldForUndo: false,
        status: { in: ["PENDING", "BLOCKED_AUTH", "FAILED"] },
      },
      select: { id: true, payload: true, createdAt: true },
    });
    expect(prisma.scheduledEmail.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.scheduledEmail.updateMany).toHaveBeenCalledWith({
      where: {
        id: "s1",
        status: { in: ["PENDING", "BLOCKED_AUTH", "FAILED"] },
        cancelOnReply: true,
      },
      data: {
        status: "CANCELLED",
        reminderStatus: "CANCELLED",
        cancelledByReplyAt: now,
        error: null,
      },
    });
  });

  it("reports nothing when the send job claimed the row first", async () => {
    prisma.scheduledEmail.findMany.mockResolvedValue([
      { id: "s1", payload, createdAt: scheduledAt },
    ] as never);
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      cancelScheduledEmailsOnReply({
        emailAccountId: "account",
        ownerEmail: "me@example.com",
        threadId: "thread",
        message: message("client@example.com", now),
        logger,
        now,
      }),
    ).resolves.toEqual([]);
  });

  it("does nothing without a thread", async () => {
    await cancelScheduledEmailsOnReply({
      emailAccountId: "account",
      ownerEmail: "me@example.com",
      threadId: undefined,
      message: message("client@example.com", now),
      logger,
    });
    expect(prisma.scheduledEmail.findMany).not.toHaveBeenCalled();
  });
});

describe("markCancelledByReply", () => {
  beforeEach(() => vi.resetAllMocks());

  it("conditions the send job's cancel on its own claim", async () => {
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 1 });
    await markCancelledByReply({
      where: { id: "s1", status: "PROCESSING", processingStartedAt: now },
      now,
    });
    expect(prisma.scheduledEmail.updateMany).toHaveBeenCalledWith({
      where: {
        id: "s1",
        status: "PROCESSING",
        processingStartedAt: now,
        cancelOnReply: true,
      },
      data: expect.objectContaining({
        status: "CANCELLED",
        cancelledByReplyAt: now,
      }),
    });
  });
});
