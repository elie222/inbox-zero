import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createScopedLogger } from "@/utils/logger";
import { createEmailProvider } from "@/utils/email/provider";
import { createMockEmailProvider } from "@/utils/__mocks__/email-provider";
import { executeDurableEmailSend } from "@/utils/email/durable-email-send";
import {
  scheduleEmail,
  cancelScheduledEmail,
  cancelEmailReminder,
  retryScheduledEmail,
  processScheduledEmail,
  hasReplySince,
  processDueScheduledEmails,
  releaseHeldEmail,
  holdEmailForUndo,
  REPLY_CHECK_RETRY_WINDOW_MS,
} from "./service";
import { Prisma, type ScheduledEmail } from "@/generated/prisma/client";
import type { ParsedMessage } from "@/utils/types";
import { publishToQstashAt } from "@/utils/upstash";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/upstash", () => ({ publishToQstashAt: vi.fn() }));
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/email/durable-email-send", () => ({
  executeDurableEmailSend: vi.fn(),
}));
const now = new Date("2026-09-05T10:00:00Z");
const logger = createScopedLogger("scheduled-email-test");
const input = {
  clientMutationId: "827f1b38-2032-4bfd-bc2c-cbba02746b04",
  threadId: "thread",
  messageIds: ["message"],
  email: {
    to: "person@example.com",
    subject: "Reply",
    messageHtml: "<p>Hello</p>",
  },
  sendAt: "2026-09-06T09:00:00Z",
  remindAt: "2026-09-08T09:00:00Z",
};

describe("scheduled replies", () => {
  beforeEach(() => vi.resetAllMocks());
  it("rejects past sends and reminders before delivery", async () => {
    prisma.scheduledEmail.findUnique.mockResolvedValue(null);
    await expect(
      scheduleEmail("account", { ...input, sendAt: now.toISOString() }, now),
    ).rejects.toThrow("future");
    await expect(
      scheduleEmail("account", { ...input, remindAt: now.toISOString() }, now),
    ).rejects.toThrow("after");
    expect(prisma.scheduledEmail.create).not.toHaveBeenCalled();
  });
  // Native clients schedule over HTTP with the files inline.
  it("still schedules a send that carries its attachments", async () => {
    prisma.scheduledEmail.findUnique.mockResolvedValue(null);
    prisma.scheduledEmail.create.mockResolvedValue(row());
    await expect(
      scheduleEmail(
        "account",
        {
          ...input,
          email: {
            ...input.email,
            attachments: [
              {
                filename: "report.pdf",
                content: "JVBERi0=",
                contentType: "application/pdf",
              },
            ],
          },
        },
        now,
      ),
    ).resolves.toBeDefined();
    expect(prisma.scheduledEmail.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        payload: expect.objectContaining({
          email: expect.objectContaining({
            attachments: [expect.objectContaining({ filename: "report.pdf" })],
          }),
        }),
      }),
    });
  });
  it("schedules a send from its mailbox draft and records the draft's messages", async () => {
    prisma.scheduledEmail.findUnique.mockResolvedValue(null);
    prisma.scheduledEmail.create.mockResolvedValue(row());
    await scheduleEmail(
      "account",
      {
        ...input,
        email: { ...input.email, providerDraftId: "draft-1" },
        draftMessageIds: ["draft-message-1", "draft-message-2"],
      },
      now,
    );
    const { data } = prisma.scheduledEmail.create.mock.calls[0][0];
    expect(data.draftMessageIds).toEqual([
      "draft-message-1",
      "draft-message-2",
    ]);
    expect(data.payload).toMatchObject({
      email: { providerDraftId: "draft-1" },
    });
    expect(data.payload).not.toHaveProperty("email.attachments");
  });
  it("does not cancel an executing send", async () => {
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 0 });
    await expect(cancelScheduledEmail("account", "id")).rejects.toThrow(
      "started",
    );
    expect(prisma.scheduledEmail.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "id",
          emailAccountId: "account",
          status: { in: ["PENDING", "BLOCKED_AUTH", "FAILED"] },
        },
      }),
    );
  });
  it("cancels only a pending reminder", async () => {
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 1 });
    await cancelEmailReminder("account", "id");
    expect(prisma.scheduledEmail.updateMany).toHaveBeenCalledWith({
      where: { id: "id", emailAccountId: "account", reminderStatus: "PENDING" },
      data: { reminderStatus: "CANCELLED" },
    });
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 0 });
    await expect(cancelEmailReminder("account", "id")).rejects.toThrow(
      "pending",
    );
  });
  it.each([
    "PROCESSING",
    "SENT",
    "UNCERTAIN",
  ] as const)("rejects explicit retry while a durable %s operation exists", async (status) => {
    prisma.scheduledEmail.findUnique.mockResolvedValue(
      row({ status: "FAILED" }),
    );
    prisma.emailSendOperation.findUnique.mockResolvedValue({
      id: "operation",
      status,
    } as never);
    await expect(retryScheduledEmail("account", "id", now)).rejects.toThrow(
      "safely",
    );
    expect(prisma.scheduledEmail.updateMany).not.toHaveBeenCalled();
  });

  it("restarts an expired known-unsent retry with a fresh execution clock", async () => {
    const expired = row({
      status: "FAILED",
      executionQueuedAt: new Date("2026-07-01"),
    });
    prisma.scheduledEmail.findUnique.mockResolvedValue(expired);
    prisma.emailSendOperation.findUnique.mockResolvedValue(null);
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 1 });
    await retryScheduledEmail("account", "id", now);
    expect(prisma.scheduledEmail.updateMany).toHaveBeenCalledWith({
      where: {
        id: "id",
        emailAccountId: "account",
        updatedAt: expired.updatedAt,
        status: "FAILED",
      },
      data: {
        status: "PENDING",
        sendAt: now,
        executionQueuedAt: null,
        processingStartedAt: null,
        error: null,
      },
    });
    prisma.scheduledEmail.findUnique.mockResolvedValue(
      row({ executionQueuedAt: null }),
    );
    prisma.emailAccount.findUniqueOrThrow.mockResolvedValue({
      account: { provider: "google" },
    } as never);
    vi.mocked(executeDurableEmailSend).mockResolvedValue({
      status: "uncertain",
    });
    await processScheduledEmail("id", logger, now);
    expect(executeDurableEmailSend).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ queuedAt: now.getTime() }),
      }),
    );
  });

  it("rejects retry if the failed row changed during the durable-operation lookup", async () => {
    prisma.scheduledEmail.findUnique.mockResolvedValue(
      row({ status: "FAILED" }),
    );
    prisma.emailSendOperation.findUnique.mockResolvedValue(null);
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 0 });
    await expect(retryScheduledEmail("account", "id", now)).rejects.toThrow(
      "safely",
    );
  });

  it("processes due reminders concurrently with at most five provider requests in flight", async () => {
    prisma.scheduledEmail.findMany.mockResolvedValue(
      Array.from({ length: 12 }, (_, index) =>
        row({
          id: `reminder-${index}`,
          status: "SENT",
          sentAt: new Date(now.getTime() - 60_000),
          remindAt: now,
          reminderStatus: "PENDING",
        }),
      ),
    );
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 1 });
    prisma.emailAccount.findUniqueOrThrow.mockResolvedValue({
      email: "me@example.com",
      account: { provider: "google" },
    } as never);
    let active = 0;
    let peak = 0;
    const provider = createMockEmailProvider({
      getThreadMessages: vi.fn().mockImplementation(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active -= 1;
        return [];
      }),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    await processDueScheduledEmails(logger, now);
    expect(peak).toBe(5);
    expect(active).toBe(0);
    expect(provider.unarchiveThread).toHaveBeenCalledTimes(12);
  });

  it("settles the remaining reminders when one initial claim fails", async () => {
    prisma.scheduledEmail.findMany.mockResolvedValue(
      Array.from({ length: 8 }, (_, index) =>
        row({
          id: `reminder-${index}`,
          status: "SENT",
          sentAt: new Date(now.getTime() - 60_000),
          remindAt: now,
          reminderStatus: "PENDING",
        }),
      ),
    );
    prisma.scheduledEmail.updateMany.mockImplementation(async (args) => {
      if (args.where.id === "reminder-0")
        throw new Error("claim database unavailable");
      return { count: 1 };
    });
    prisma.emailAccount.findUniqueOrThrow.mockResolvedValue({
      email: "me@example.com",
      account: { provider: "google" },
    } as never);
    let completed = 0;
    const provider = createMockEmailProvider({
      getThreadMessages: vi.fn().mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        completed += 1;
        return [];
      }),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    await expect(processDueScheduledEmails(logger, now)).resolves.toEqual({
      processed: 8,
    });
    expect(completed).toBe(7);
    expect(provider.unarchiveThread).toHaveBeenCalledTimes(7);
  });

  it("does not send twice when another worker holds the claim", async () => {
    prisma.scheduledEmail.findUnique.mockResolvedValue(row());
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 0 });
    await processScheduledEmail("id", logger, now);
    expect(executeDurableEmailSend).not.toHaveBeenCalled();
  });
  it("reuses exact durable identity after a crash and leaves uncertain delivery terminal", async () => {
    const queuedAt = new Date(now.getTime() - 10 * 60_000);
    prisma.scheduledEmail.findUnique.mockResolvedValue(
      row({ executionQueuedAt: queuedAt }),
    );
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 1 });
    prisma.emailAccount.findUniqueOrThrow.mockResolvedValue({
      account: { provider: "microsoft" },
    } as never);
    vi.mocked(executeDurableEmailSend).mockResolvedValue({
      status: "uncertain",
    });
    await processScheduledEmail("id", logger, now);
    expect(executeDurableEmailSend).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "microsoft",
        input: expect.objectContaining({
          mutationId: input.clientMutationId,
          queuedAt: queuedAt.getTime(),
          email: input.email,
        }),
      }),
    );
    expect(prisma.scheduledEmail.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "UNCERTAIN" }),
      }),
    );
  });
  it.each([
    "PENDING",
    "SENT",
  ] as const)("preserves %s idempotency after the scheduled date passes", async (status) => {
    prisma.scheduledEmail.findUnique.mockResolvedValue(null);
    prisma.scheduledEmail.create.mockResolvedValue(row());
    await scheduleEmail("account", input, now);
    const saved = prisma.scheduledEmail.create.mock.calls[0][0].data;
    expect(saved).toMatchObject({
      emailAccountId: "account",
      payload: input,
      sendAt: new Date(input.sendAt),
      remindAt: new Date(input.remindAt),
      reminderStatus: "PENDING",
    });
    expect(executeDurableEmailSend).not.toHaveBeenCalled();

    const persisted = row({ payloadHash: saved.payloadHash, status });
    prisma.scheduledEmail.findUnique.mockResolvedValue(persisted);
    expect(await scheduleEmail("account", input, new Date("2026-09-10"))).toBe(
      persisted,
    );
    expect(prisma.scheduledEmail.create).toHaveBeenCalledTimes(1);
    await expect(
      scheduleEmail(
        "account",
        {
          ...input,
          email: { ...input.email, messageHtml: "Changed reply" },
        },
        now,
      ),
    ).rejects.toThrow("different email");
    expect(prisma.scheduledEmail.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    false,
    true,
  ])("rejects a cancelled request even when discovered after a create race (%s)", async (createRace) => {
    prisma.scheduledEmail.findUnique.mockResolvedValue(null);
    prisma.scheduledEmail.create.mockResolvedValue(row());
    await scheduleEmail("account", input, now);
    const payloadHash =
      prisma.scheduledEmail.create.mock.calls[0][0].data.payloadHash;
    const cancelled = row({ status: "CANCELLED", payloadHash });
    vi.resetAllMocks();
    if (createRace) {
      prisma.scheduledEmail.findUnique.mockResolvedValue(null);
      prisma.scheduledEmail.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError("duplicate", {
          code: "P2002",
          clientVersion: "test",
        }),
      );
      prisma.scheduledEmail.findUniqueOrThrow.mockResolvedValue(cancelled);
    } else {
      prisma.scheduledEmail.findUnique.mockResolvedValue(cancelled);
    }
    await expect(scheduleEmail("account", input, now)).rejects.toThrow(
      "Start a new reply",
    );
    expect(executeDurableEmailSend).not.toHaveBeenCalled();
    expect(prisma.scheduledEmail.updateMany).not.toHaveBeenCalled();
    expect(prisma.scheduledEmail.create).toHaveBeenCalledTimes(
      createRace ? 1 : 0,
    );
  });

  it.each([
    "applied",
    "already_applied",
  ] as const)("records %s delivery using the persisted send timestamp", async (status) => {
    const sentAt = new Date(now.getTime() - 30_000);
    prisma.scheduledEmail.findUnique.mockResolvedValue(row());
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 1 });
    prisma.emailAccount.findUniqueOrThrow.mockResolvedValue({
      account: { provider: "google" },
    } as never);
    prisma.emailSendOperation.findUniqueOrThrow.mockResolvedValue({
      processingStartedAt: sentAt,
    } as never);
    vi.mocked(executeDurableEmailSend).mockResolvedValue({
      status,
      result: { messageId: "sent-message", threadId: "thread" },
    });

    await processScheduledEmail("id", logger, now);

    expect(executeDurableEmailSend).toHaveBeenCalledTimes(1);
    expect(prisma.scheduledEmail.updateMany).toHaveBeenLastCalledWith({
      where: { id: "id", status: "PROCESSING", processingStartedAt: now },
      data: { status: "SENT", sentAt, threadId: "thread", error: null },
    });
  });

  describe("cancel if they reply first", () => {
    const replyInput = {
      ...input,
      email: { ...input.email, to: "Client <client@example.com>" },
    };
    const claimed = {
      id: "id",
      status: "PROCESSING",
      processingStartedAt: now,
    };
    function threadReply(from: string, at = now) {
      return {
        id: "m1",
        threadId: "thread",
        headers: { from },
        labelIds: [],
        internalDate: String(at.getTime()),
        date: at.toISOString(),
      } as unknown as ParsedMessage;
    }
    function setUp(messages: ParsedMessage[] | Error) {
      prisma.scheduledEmail.findUnique.mockResolvedValue(
        row({
          cancelOnReply: true,
          payload: replyInput,
          createdAt: new Date(now.getTime() - 60 * 60 * 1000),
        }),
      );
      prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 1 });
      prisma.emailAccount.findUniqueOrThrow.mockResolvedValue({
        email: "me@example.com",
        account: { provider: "google" },
      } as never);
      const provider = createMockEmailProvider();
      if (messages instanceof Error)
        vi.mocked(provider.getThreadMessages).mockRejectedValue(messages);
      else vi.mocked(provider.getThreadMessages).mockResolvedValue(messages);
      vi.mocked(createEmailProvider).mockResolvedValue(provider);
    }

    it("stores the option and refuses it on a new email or an immediate send", async () => {
      prisma.scheduledEmail.findUnique.mockResolvedValue(null);
      prisma.scheduledEmail.create.mockResolvedValue(row());
      await scheduleEmail("account", { ...input, cancelOnReply: true }, now);
      expect(prisma.scheduledEmail.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ cancelOnReply: true }),
      });
      await expect(
        scheduleEmail(
          "account",
          {
            ...input,
            threadId: null,
            clientMutationId: "1b6d4d0e-6a43-4a43-8f5d-3c1f4f0a2b9c",
            cancelOnReply: true,
          },
          now,
        ),
      ).rejects.toThrow("replies only");
      await expect(
        scheduleEmail(
          "account",
          {
            ...input,
            sendAt: null,
            remindAt: null,
            clientMutationId: "2b6d4d0e-6a43-4a43-8f5d-3c1f4f0a2b9c",
            cancelOnReply: true,
          },
          now,
        ),
      ).rejects.toThrow("future");
    });

    it("cancels instead of sending when a recipient replied before the send", async () => {
      setUp([threadReply("client@example.com")]);
      await processScheduledEmail("id", logger, now);
      expect(executeDurableEmailSend).not.toHaveBeenCalled();
      expect(prisma.scheduledEmail.updateMany).toHaveBeenLastCalledWith({
        where: { ...claimed, cancelOnReply: true },
        data: {
          status: "CANCELLED",
          reminderStatus: "CANCELLED",
          cancelledByReplyAt: now,
          error: null,
        },
      });
    });

    it("sends when only someone else wrote in the thread", async () => {
      setUp([threadReply("stranger@example.com")]);
      vi.mocked(executeDurableEmailSend).mockResolvedValue({
        status: "terminal",
        error: "stop here",
      } as never);
      await processScheduledEmail("id", logger, now);
      expect(executeDurableEmailSend).toHaveBeenCalledTimes(1);
    });

    it("retries on the next run, without moving the send time, when the thread cannot be read", async () => {
      setUp(new Error("provider down"));
      await processScheduledEmail("id", logger, now);
      expect(executeDurableEmailSend).not.toHaveBeenCalled();
      expect(prisma.scheduledEmail.updateMany).toHaveBeenLastCalledWith({
        where: claimed,
        data: {
          status: "PENDING",
          error: "Checking for a reply before sending. Retrying shortly.",
        },
      });
    });

    it("blocks for a reconnect when the account's access is gone", async () => {
      setUp(new Error("invalid_grant"));
      await processScheduledEmail("id", logger, now);
      expect(executeDurableEmailSend).not.toHaveBeenCalled();
      expect(prisma.scheduledEmail.updateMany).toHaveBeenLastCalledWith({
        where: claimed,
        data: {
          status: "BLOCKED_AUTH",
          error: "Reconnect your email account to send this reply.",
        },
      });
    });

    it("fails when the conversation was deleted", async () => {
      setUp(new Error("Requested entity was not found."));
      await processScheduledEmail("id", logger, now);
      expect(prisma.scheduledEmail.updateMany).toHaveBeenLastCalledWith({
        where: claimed,
        data: {
          status: "FAILED",
          error:
            "The conversation no longer exists, so this reply was not sent.",
        },
      });
    });

    it("stops retrying the check half an hour past the send time", async () => {
      setUp(new Error("provider down"));
      prisma.scheduledEmail.findUnique.mockResolvedValue(
        row({
          cancelOnReply: true,
          payload: replyInput,
          sendAt: new Date(now.getTime() - REPLY_CHECK_RETRY_WINDOW_MS - 1),
          createdAt: new Date(now.getTime() - 2 * 60 * 60 * 1000),
        }),
      );
      await processScheduledEmail("id", logger, now);
      expect(prisma.scheduledEmail.updateMany).toHaveBeenLastCalledWith({
        where: claimed,
        data: {
          status: "FAILED",
          error:
            "Could not check the conversation for a reply, so this reply was not sent. Retry to send it.",
        },
      });
    });

    it("still checks for a reply on a reclaimed row that never reached the send", async () => {
      setUp([threadReply("client@example.com")]);
      prisma.scheduledEmail.findUnique.mockResolvedValue(
        row({
          cancelOnReply: true,
          payload: replyInput,
          status: "PROCESSING",
          processingStartedAt: new Date(now.getTime() - 10 * 60 * 1000),
          createdAt: new Date(now.getTime() - 60 * 60 * 1000),
        }),
      );
      await processScheduledEmail("id", logger, now);
      expect(executeDurableEmailSend).not.toHaveBeenCalled();
      expect(prisma.scheduledEmail.updateMany).toHaveBeenLastCalledWith({
        where: { ...claimed, cancelOnReply: true },
        data: expect.objectContaining({ status: "CANCELLED" }),
      });
    });

    it("reconciles a reclaimed send that already went out instead of cancelling on the reply to it", async () => {
      setUp([threadReply("client@example.com")]);
      prisma.scheduledEmail.findUnique.mockResolvedValue(
        row({
          cancelOnReply: true,
          payload: replyInput,
          status: "PROCESSING",
          processingStartedAt: new Date(now.getTime() - 10 * 60 * 1000),
          createdAt: new Date(now.getTime() - 60 * 60 * 1000),
        }),
      );
      prisma.emailSendOperation.findUnique.mockResolvedValue({
        id: "operation",
      } as never);
      const sentAt = new Date(now.getTime() - 9 * 60 * 1000);
      prisma.emailSendOperation.findUniqueOrThrow.mockResolvedValue({
        processingStartedAt: sentAt,
      } as never);
      vi.mocked(executeDurableEmailSend).mockResolvedValue({
        status: "already_applied",
        result: {},
      } as never);

      await processScheduledEmail("id", logger, now);

      // The thread is never read, so the reply cannot cancel it.
      expect(createEmailProvider).not.toHaveBeenCalled();
      expect(prisma.scheduledEmail.updateMany).toHaveBeenLastCalledWith({
        where: claimed,
        data: expect.objectContaining({ status: "SENT", sentAt }),
      });
    });
  });

  it("records the thread a scheduled new message landed in", async () => {
    const sentAt = new Date(now.getTime() - 30_000);
    prisma.scheduledEmail.findUnique.mockResolvedValue(row({ threadId: null }));
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 1 });
    prisma.emailAccount.findUniqueOrThrow.mockResolvedValue({
      account: { provider: "google" },
    } as never);
    prisma.emailSendOperation.findUniqueOrThrow.mockResolvedValue({
      processingStartedAt: sentAt,
    } as never);
    vi.mocked(executeDurableEmailSend).mockResolvedValue({
      status: "applied",
      result: { messageId: "sent-message", threadId: "new-thread" },
    });

    await processScheduledEmail("id", logger, now);

    expect(prisma.scheduledEmail.updateMany).toHaveBeenLastCalledWith({
      where: { id: "id", status: "PROCESSING", processingStartedAt: now },
      data: { status: "SENT", sentAt, threadId: "new-thread", error: null },
    });
  });

  it("delays a known-unsent retry without replacing its durable identity", async () => {
    const queuedAt = new Date(now.getTime() - 60_000);
    prisma.scheduledEmail.findUnique.mockResolvedValue(
      row({ executionQueuedAt: queuedAt }),
    );
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 1 });
    prisma.emailAccount.findUniqueOrThrow.mockResolvedValue({
      account: { provider: "google" },
    } as never);
    prisma.emailSendOperation.findUnique.mockResolvedValue(null);
    vi.mocked(executeDurableEmailSend).mockResolvedValue({ status: "retry" });
    await processScheduledEmail("id", logger, now);
    expect(prisma.scheduledEmail.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "PENDING",
          sendAt: new Date(now.getTime() + 60_000),
        }),
      }),
    );
    expect(executeDurableEmailSend).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          mutationId: input.clientMutationId,
          queuedAt: queuedAt.getTime(),
        }),
      }),
    );
  });

  it("keeps a live durable send non-cancellable when it asks another worker to retry", async () => {
    prisma.scheduledEmail.findUnique.mockResolvedValue(row());
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 1 });
    prisma.emailAccount.findUniqueOrThrow.mockResolvedValue({
      account: { provider: "google" },
    } as never);
    prisma.emailSendOperation.findUnique.mockResolvedValue({
      id: "live-operation",
    } as never);
    vi.mocked(executeDurableEmailSend).mockResolvedValue({ status: "retry" });
    await processScheduledEmail("id", logger, now);
    expect(prisma.scheduledEmail.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.scheduledEmail.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PROCESSING" }),
      }),
    );
  });

  it("retains the claim when recording a successful delivery fails", async () => {
    prisma.scheduledEmail.findUnique.mockResolvedValue(row());
    prisma.scheduledEmail.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error("database unavailable"));
    prisma.emailAccount.findUniqueOrThrow.mockResolvedValue({
      account: { provider: "google" },
    } as never);
    prisma.emailSendOperation.findUniqueOrThrow.mockResolvedValue({
      processingStartedAt: now,
    } as never);
    vi.mocked(executeDurableEmailSend).mockResolvedValue({
      status: "applied",
      result: { messageId: "sent-message", threadId: "thread" },
    });
    await processScheduledEmail("id", logger, now);
    expect(prisma.scheduledEmail.updateMany).toHaveBeenCalledTimes(2);
    expect(executeDurableEmailSend).toHaveBeenCalledTimes(1);
  });

  describe.each(["google", "microsoft"])("%s due reminders", (providerName) => {
    beforeEach(() => {
      prisma.scheduledEmail.findMany.mockResolvedValue([
        row({
          status: "SENT",
          sentAt: new Date(now.getTime() - 60_000),
          remindAt: now,
          reminderStatus: "PENDING",
        }),
      ]);
      prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 1 });
      prisma.emailAccount.findUniqueOrThrow.mockResolvedValue({
        email: "me@example.com",
        account: { provider: providerName },
      } as never);
    });

    it("returns an unanswered conversation to the inbox", async () => {
      const provider = createMockEmailProvider({
        getThreadMessages: vi.fn().mockResolvedValue([]),
      });
      vi.mocked(createEmailProvider).mockResolvedValue(provider);
      await processDueScheduledEmails(logger, now);
      expect(provider.unarchiveThread).toHaveBeenCalledWith("thread");
      expect(prisma.scheduledEmail.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: { reminderStatus: "COMPLETED" },
        }),
      );
      expect(executeDurableEmailSend).not.toHaveBeenCalled();
    });

    it("completes without restoring when a reply arrived", async () => {
      const provider = createMockEmailProvider({
        getThreadMessages: vi.fn().mockResolvedValue([
          {
            headers: { from: "person@example.com", date: now.toISOString() },
            labelIds: ["INBOX"],
          },
        ]),
      });
      vi.mocked(createEmailProvider).mockResolvedValue(provider);
      await processDueScheduledEmails(logger, now);
      expect(provider.unarchiveThread).not.toHaveBeenCalled();
      expect(prisma.scheduledEmail.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: { reminderStatus: "COMPLETED" },
        }),
      );
    });

    it("does not restore when reply lookup fails", async () => {
      const provider = createMockEmailProvider({
        getThreadMessages: vi
          .fn()
          .mockRejectedValue(new Error("provider unavailable")),
      });
      vi.mocked(createEmailProvider).mockResolvedValue(provider);
      await processDueScheduledEmails(logger, now);
      expect(provider.unarchiveThread).not.toHaveBeenCalled();
      expect(prisma.scheduledEmail.updateMany).toHaveBeenCalledTimes(1);
    });

    it("does nothing after losing the reminder claim", async () => {
      prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 0 });
      await processDueScheduledEmails(logger, now);
      expect(createEmailProvider).not.toHaveBeenCalled();
    });
  });

  it("settles a reminder for a send that never recorded a thread", async () => {
    prisma.scheduledEmail.findMany.mockResolvedValue([
      row({
        status: "SENT",
        threadId: null,
        sentAt: new Date(now.getTime() - 60_000),
        remindAt: now,
        reminderStatus: "PENDING",
      }),
    ]);
    prisma.scheduledEmail.updateMany.mockResolvedValue({ count: 1 });

    await processDueScheduledEmails(logger, now);

    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(prisma.scheduledEmail.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: { reminderStatus: "COMPLETED" } }),
    );
  });

  it("uses provider receipt time over a skewed sender Date header", () => {
    const receivedAt = new Date(now.getTime() + 60_000);
    const message = {
      internalDate: String(receivedAt.getTime()),
      headers: { from: "person@example.com", date: "2020-01-01T00:00:00Z" },
      labelIds: ["INBOX"],
    } as ParsedMessage;
    expect(hasReplySince([message], "me@example.com", now)).toBe(true);
    expect(
      hasReplySince(
        [
          {
            ...message,
            internalDate: String(now.getTime() - 60_000),
            headers: { ...message.headers, date: "2030-01-01T00:00:00Z" },
          },
        ],
        "me@example.com",
        now,
      ),
    ).toBe(false);
  });

  it("counts only newer incoming non-draft replies", () => {
    const incoming = {
      headers: {
        from: "Person <person@example.com>",
        date: "2026-09-05T11:00:00Z",
      },
      labelIds: ["INBOX"],
    } as ParsedMessage;
    expect(hasReplySince([incoming], "me@example.com", now)).toBe(true);
    expect(
      hasReplySince(
        [{ ...incoming, labelIds: ["DRAFT"] }],
        "me@example.com",
        now,
      ),
    ).toBe(false);
    expect(
      hasReplySince(
        [
          {
            ...incoming,
            headers: { ...incoming.headers, from: "Me <me@example.com>" },
          },
        ],
        "me@example.com",
        now,
      ),
    ).toBe(false);
    expect(
      hasReplySince(
        [incoming],
        "me@example.com",
        new Date("2026-09-05T12:00:00Z"),
      ),
    ).toBe(false);
  });
});

describe("releaseHeldEmail", () => {
  beforeEach(() => vi.resetAllMocks());
  it("leaves a user-scheduled email to its own time and retry", async () => {
    const scheduled = row({ status: "BLOCKED_AUTH", heldForUndo: false });

    await expect(releaseHeldEmail(scheduled, logger, now)).resolves.toBe(
      scheduled,
    );
    expect(prisma.scheduledEmail.updateMany).not.toHaveBeenCalled();
    expect(executeDurableEmailSend).not.toHaveBeenCalled();
  });
});

describe("holdEmailForUndo", () => {
  beforeEach(() => vi.resetAllMocks());
  it.each([
    false,
    true,
  ])("rejects changed content for the same mutation, including a create race (%s)", async (createRace) => {
    const persisted = row({
      payloadHash: createHash("sha256")
        .update(JSON.stringify(input))
        .digest("hex"),
      heldForUndo: true,
    });
    if (createRace) {
      prisma.scheduledEmail.findUnique.mockResolvedValue(null);
      prisma.scheduledEmail.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError("duplicate", {
          code: "P2002",
          clientVersion: "test",
        }),
      );
      prisma.scheduledEmail.findUniqueOrThrow.mockResolvedValue(persisted);
    } else prisma.scheduledEmail.findUnique.mockResolvedValue(persisted);
    await expect(
      holdEmailForUndo({
        emailAccountId: "account",
        input: { ...input, email: { ...input.email, messageHtml: "changed" } },
        sendAt: now,
        logger,
      }),
    ).rejects.toThrow("different email");
    expect(publishToQstashAt).not.toHaveBeenCalled();
  });
  it.each([
    false,
    true,
  ])("keeps an undo-before-send tombstone cancelled, including a create race (%s)", async (createRace) => {
    const cancelled = row({
      status: "CANCELLED",
      payloadHash: "",
      payload: {},
      heldForUndo: true,
    });
    if (createRace) {
      prisma.scheduledEmail.findUnique.mockResolvedValue(null);
      prisma.scheduledEmail.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError("duplicate", {
          code: "P2002",
          clientVersion: "test",
        }),
      );
      prisma.scheduledEmail.findUniqueOrThrow.mockResolvedValue(cancelled);
    } else prisma.scheduledEmail.findUnique.mockResolvedValue(cancelled);
    expect(
      await holdEmailForUndo({
        emailAccountId: "account",
        input,
        sendAt: now,
        logger,
      }),
    ).toBe(cancelled);
    expect(publishToQstashAt).not.toHaveBeenCalled();
    expect(executeDurableEmailSend).not.toHaveBeenCalled();
  });
});

function row(overrides: Partial<ScheduledEmail> = {}): ScheduledEmail {
  return {
    id: "id",
    draftMessageIds: [],
    emailAccountId: "account",
    threadId: "thread",
    clientMutationId: input.clientMutationId,
    payload: input,
    payloadHash: "hash",
    status: "PENDING",
    sendAt: now,
    createdAt: now,
    updatedAt: now,
    processingStartedAt: null,
    executionQueuedAt: null,
    sentAt: null,
    error: null,
    remindAt: null,
    reminderStatus: "NONE",
    reminderStartedAt: null,
    heldForUndo: false,
    cancelOnReply: false,
    cancelledByReplyAt: null,
    ...overrides,
  };
}
