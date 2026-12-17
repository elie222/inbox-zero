import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { NewsletterStatus } from "@/generated/prisma/enums";
import { executeDurableEmailSend } from "@/utils/email/durable-email-send";
import { createEmailProvider } from "@/utils/email/provider";
import { ensureEmailSendingEnabled } from "@/utils/mail";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import prisma from "@/utils/__mocks__/prisma";
import {
  cancelScheduledEmail,
  listUpcomingScheduledEmails,
  scheduleEmail,
} from "@/utils/scheduled-email/service";
import { getSenderEmailStats } from "@/utils/sender-stats";
import {
  setSenderStatusWithAutoArchive,
  unsubscribeSenderAndMark,
} from "@/utils/senders/unsubscribe";
import { snoozeThreads } from "@/utils/snooze/snooze";
import { unsnoozeThreads } from "@/utils/snooze/unsnooze";
import { getComments, postComment } from "@/utils/team-comments/comments";
import {
  cancelScheduledEmailForMcp,
  commentOnThreadForMcp,
  listSendersForMcp,
  listScheduledEmailsForMcp,
  listSnoozedThreadsForMcp,
  listThreadCommentsForMcp,
  manageSenderForMcp,
  scheduleEmailForMcp,
  sendEmailForMcp,
  snoozeThreadsForMcp,
  unsnoozeThreadsForMcp,
} from "./workflow-tools";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider");
vi.mock("@/utils/email/durable-email-send", () => ({
  executeDurableEmailSend: vi.fn(),
}));
vi.mock("@/utils/mail", () => ({
  ensureEmailSendingEnabled: vi.fn(),
}));
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/scheduled-email/service", () => ({
  scheduleEmail: vi.fn(),
  cancelScheduledEmail: vi.fn(),
  listUpcomingScheduledEmails: vi.fn(),
}));
vi.mock("@/utils/sender-stats", async (importActual) => {
  const actual = await importActual<typeof import("@/utils/sender-stats")>();
  return {
    ...actual,
    getSenderEmailStats: vi.fn(),
  };
});
vi.mock("@/utils/senders/unsubscribe", () => ({
  setSenderStatusWithAutoArchive: vi.fn(),
  unsubscribeSenderAndMark: vi.fn(),
}));
vi.mock("@/utils/snooze/snooze", () => ({
  snoozeThreads: vi.fn(),
}));
vi.mock("@/utils/snooze/unsnooze", () => ({
  unsnoozeThreads: vi.fn(),
}));
vi.mock("@/utils/team-comments/comments", () => ({
  getComments: vi.fn(),
  postComment: vi.fn(),
}));

const logger = createTestLogger();
const emailAccount = {
  id: "account_1",
  email: "owner@example.com",
  name: null,
  provider: "google",
};

describe("MCP workflow tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount);
  });

  it("snoozes, lists, and unsnoozes threads", async () => {
    const provider = { name: "google" } as never;
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(snoozeThreads).mockResolvedValue({
      succeededThreadIds: ["thread_1"],
      failedThreadIds: [],
    });
    vi.mocked(unsnoozeThreads).mockResolvedValue({
      unsnoozedThreadIds: ["thread_1"],
      failedThreadIds: [],
    });
    prisma.snoozedThread.findMany.mockResolvedValue([
      {
        id: "snooze_1",
        threadId: "thread_1",
        scheduledFor: new Date("2030-01-01T09:00:00.000Z"),
        status: "PENDING",
      },
    ] as never);

    await expect(
      snoozeThreadsForMcp({
        userId: "user_1",
        threadIds: ["thread_1"],
        snoozedUntil: "2020-01-01T00:00:00.000Z",
        logger,
      }),
    ).rejects.toThrow("future ISO-8601");

    const snoozed = await snoozeThreadsForMcp({
      userId: "user_1",
      threadIds: ["thread_1"],
      snoozedUntil: "2030-01-01T09:00:00.000Z",
      logger,
    });
    expect(snoozed.succeededThreadIds).toEqual(["thread_1"]);
    expect(snoozeThreads).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "account_1",
        provider,
        threadIds: ["thread_1"],
        snoozedUntil: new Date("2030-01-01T09:00:00.000Z"),
      }),
    );

    const listed = await listSnoozedThreadsForMcp({ userId: "user_1" });
    expect(listed.threads[0]?.threadId).toBe("thread_1");

    const unsnoozed = await unsnoozeThreadsForMcp({
      userId: "user_1",
      threadIds: ["thread_1"],
      logger,
    });
    expect(unsnoozed.unsnoozedThreadIds).toEqual(["thread_1"]);
  });

  it("snoozes with a mode and lists each reminder's mode", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      name: "google",
    } as never);
    vi.mocked(snoozeThreads).mockResolvedValue({
      succeededThreadIds: ["thread_1"],
      failedThreadIds: [],
    });

    const someday = await snoozeThreadsForMcp({
      userId: "user_1",
      threadIds: ["thread_1"],
      mode: "someday",
      logger,
    });
    expect(someday).toMatchObject({ mode: "someday", snoozedUntil: null });
    expect(snoozeThreads).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "SOMEDAY", snoozedUntil: null }),
    );

    await snoozeThreadsForMcp({
      userId: "user_1",
      threadIds: ["thread_1"],
      snoozedUntil: "2030-01-01T09:00:00.000Z",
      mode: "if_no_reply",
      logger,
    });
    expect(snoozeThreads).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: "IF_NO_REPLY",
        snoozedUntil: new Date("2030-01-01T09:00:00.000Z"),
      }),
    );

    await expect(
      snoozeThreadsForMcp({
        userId: "user_1",
        threadIds: ["thread_1"],
        mode: "if_no_reply",
        logger,
      }),
    ).rejects.toThrow("snoozedUntil is required");

    prisma.snoozedThread.findMany.mockResolvedValue([
      {
        id: "snooze_2",
        threadId: "thread_2",
        scheduledFor: null,
        status: "PENDING",
        mode: "SOMEDAY",
      },
    ] as never);
    const listed = await listSnoozedThreadsForMcp({ userId: "user_1" });
    expect(listed.threads).toEqual([
      expect.objectContaining({
        threadId: "thread_2",
        scheduledFor: null,
        mode: "someday",
      }),
    ]);
  });

  it("schedules a reply that a recipient's reply cancels", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getMessage: vi.fn().mockResolvedValue({
        id: "msg_1",
        threadId: "thread_1",
        headers: { "message-id": "<m1@example.com>" },
      }),
    } as never);
    vi.mocked(scheduleEmail).mockResolvedValue({
      id: "sched_2",
      status: "PENDING",
      sendAt: new Date("2030-02-01T10:00:00.000Z"),
      remindAt: null,
      cancelOnReply: true,
    } as never);

    await expect(
      scheduleEmailForMcp({
        userId: "user_1",
        to: "alice@example.com",
        subject: "Later",
        body: "Hello later",
        sendAt: "2030-02-01T10:00:00.000Z",
        cancelIfReply: true,
        logger,
      }),
    ).rejects.toThrow("cancelIfReply works on replies only");
    expect(scheduleEmail).not.toHaveBeenCalled();

    const scheduled = await scheduleEmailForMcp({
      userId: "user_1",
      to: "alice@example.com",
      subject: "Re: Plan",
      body: "Following up",
      sendAt: "2030-02-01T10:00:00.000Z",
      replyToMessageId: "msg_1",
      cancelIfReply: true,
      logger,
    });
    expect(scheduled.cancelIfReply).toBe(true);
    expect(scheduleEmail).toHaveBeenCalledWith(
      "account_1",
      expect.objectContaining({ threadId: "thread_1", cancelOnReply: true }),
    );

    vi.mocked(listUpcomingScheduledEmails).mockResolvedValue({
      scheduledEmails: [
        {
          id: "sched_2",
          status: "CANCELLED",
          sendAt: new Date("2030-02-01T10:00:00.000Z"),
          threadId: "thread_1",
          error: null,
          to: "alice@example.com",
          subject: "Re: Plan",
          draftMessageIds: [],
          cancelOnReply: true,
          cancelledByReplyAt: new Date("2030-01-31T08:00:00.000Z"),
        },
      ],
    });
    const listed = await listScheduledEmailsForMcp({ userId: "user_1" });
    expect(listed.scheduledEmails[0]).toMatchObject({
      id: "sched_2",
      cancelIfReply: true,
      cancelledBecauseTheyReplied: true,
      cancelledAt: "2030-01-31T08:00:00.000Z",
    });
  });

  it("tells the agent which threads it could not unsnooze", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      name: "google",
    } as never);
    vi.mocked(unsnoozeThreads).mockResolvedValue({
      unsnoozedThreadIds: [],
      failedThreadIds: ["thread_1"],
    });

    const unsnoozed = await unsnoozeThreadsForMcp({
      userId: "user_1",
      threadIds: ["thread_1"],
      logger,
    });

    expect(unsnoozed).toMatchObject({
      unsnoozedThreadIds: [],
      failedThreadIds: ["thread_1"],
    });
  });

  it("removes only the reminders the agent names", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      name: "google",
    } as never);
    vi.mocked(unsnoozeThreads).mockResolvedValue({
      unsnoozedThreadIds: [],
      failedThreadIds: [],
    });

    await unsnoozeThreadsForMcp({
      userId: "user_1",
      threadIds: ["thread_1"],
      snoozedThreadIds: ["reminder_1"],
      logger,
    });

    expect(unsnoozeThreads).toHaveBeenCalledWith(
      expect.objectContaining({
        threadIds: ["thread_1"],
        snoozedThreadIds: ["reminder_1"],
      }),
    );
  });

  it("lists and manages senders", async () => {
    const bulkArchiveSenderOrThrow = vi.fn().mockResolvedValue(14);
    vi.mocked(createEmailProvider).mockResolvedValue({
      bulkArchiveSenderOrThrow,
      name: "google",
      getFiltersList: vi.fn().mockResolvedValue([
        {
          id: "archive",
          criteria: { from: "News@example.com OR other@example.com" },
          action: { removeLabelIds: ["INBOX"] },
        },
      ]),
    } as never);
    vi.mocked(getSenderEmailStats).mockResolvedValue({
      senders: [
        {
          from: "News@Example.com",
          fromName: "Daily News",
          minFromName: "Daily News",
          count: 42,
          inboxEmails: 14,
          readEmails: 3,
          lastEmailAt: "2026-06-01T00:00:00.000Z",
          unsubscribeLink: "https://example.com/unsub",
        },
      ],
      nextCursor: null,
    } as never);
    prisma.newsletter.findMany.mockResolvedValue([
      { email: "NEWS@example.com", status: NewsletterStatus.AUTO_ARCHIVED },
    ] as never);
    vi.mocked(unsubscribeSenderAndMark).mockResolvedValue({
      success: true,
    } as never);
    vi.mocked(setSenderStatusWithAutoArchive).mockResolvedValue({
      senderEmail: "news@example.com",
      status: NewsletterStatus.AUTO_ARCHIVED,
      autoArchived: true,
    });

    const listed = await listSendersForMcp({
      userId: "user_1",
      logger,
    });
    expect(listed.senders[0]).toMatchObject({
      senderEmail: "news@example.com",
      count: 42,
      autoArchived: true,
      status: NewsletterStatus.AUTO_ARCHIVED,
      unsubscribeLink: "https://example.com/unsub",
    });

    await manageSenderForMcp({
      userId: "user_1",
      senderEmail: "news@example.com",
      action: "unsubscribe",
      unsubscribeLink: "https://example.com/unsub",
      logger,
    });
    expect(unsubscribeSenderAndMark).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "account_1",
        senderEmail: "news@example.com",
      }),
    );

    await manageSenderForMcp({
      userId: "user_1",
      senderEmail: "news@example.com",
      action: "auto_archive",
      logger,
    });
    expect(setSenderStatusWithAutoArchive).toHaveBeenCalledWith(
      expect.objectContaining({
        status: NewsletterStatus.AUTO_ARCHIVED,
      }),
    );

    const archived = await manageSenderForMcp({
      userId: "user_1",
      senderEmail: "news@example.com",
      action: "bulk_archive",
      logger,
    });
    expect(archived).toMatchObject({ archivedCount: 14 });
    expect(bulkArchiveSenderOrThrow).toHaveBeenCalledWith(
      "news@example.com",
      "owner@example.com",
      "account_1",
    );
  });

  it("bulk-archives only the single sender address, never raw search syntax", async () => {
    const bulkArchiveSenderOrThrow = vi.fn().mockResolvedValue(1);
    vi.mocked(createEmailProvider).mockResolvedValue({
      bulkArchiveSenderOrThrow,
    } as never);

    await manageSenderForMcp({
      userId: "user_1",
      senderEmail: "news@example.com OR from:boss@example.com",
      action: "bulk_archive",
      logger,
    });
    expect(bulkArchiveSenderOrThrow).toHaveBeenCalledWith(
      "news@example.com",
      "owner@example.com",
      "account_1",
    );

    await expect(
      manageSenderForMcp({
        userId: "user_1",
        senderEmail: "from:anyone",
        action: "bulk_archive",
        logger,
      }),
    ).rejects.toThrow("Invalid sender email address");
    expect(bulkArchiveSenderOrThrow).toHaveBeenCalledTimes(1);
  });

  it("sends, schedules, lists, and cancels scheduled emails", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getMessage: vi.fn(),
    } as never);
    vi.mocked(executeDurableEmailSend).mockResolvedValue({
      status: "sent",
      messageId: "sent_1",
      threadId: "thread_1",
    } as never);
    vi.mocked(scheduleEmail).mockResolvedValue({
      id: "sched_1",
      status: "PENDING",
      sendAt: new Date("2030-02-01T10:00:00.000Z"),
      remindAt: null,
    } as never);
    prisma.scheduledEmail.findMany.mockResolvedValue([
      {
        id: "sched_1",
        status: "PENDING",
        sendAt: new Date("2030-02-01T10:00:00.000Z"),
        remindAt: null,
        reminderStatus: "NONE",
        sentAt: null,
        error: null,
      },
    ] as never);

    await expect(
      sendEmailForMcp({
        userId: "user_1",
        to: "not-an-email",
        subject: "Hi",
        body: "Hello",
        logger,
      }),
    ).rejects.toThrow("valid recipient");

    const sent = await sendEmailForMcp({
      userId: "user_1",
      to: "alice@example.com",
      subject: "Hi",
      body: "Hello",
      logger,
    });
    expect(ensureEmailSendingEnabled).toHaveBeenCalled();
    expect(sent).toMatchObject({ status: "sent", messageId: "sent_1" });
    expect(executeDurableEmailSend).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "account_1",
        input: expect.objectContaining({
          email: expect.objectContaining({
            to: "alice@example.com",
            subject: "Hi",
            messageHtml: "<p>Hello</p>",
          }),
        }),
      }),
    );

    const scheduled = await scheduleEmailForMcp({
      userId: "user_1",
      to: "alice@example.com",
      subject: "Later",
      body: "Hello later",
      sendAt: "2030-02-01T10:00:00.000Z",
      logger,
    });
    expect(scheduled.id).toBe("sched_1");
    expect(scheduleEmail).toHaveBeenCalledWith(
      "account_1",
      expect.objectContaining({
        sendAt: "2030-02-01T10:00:00.000Z",
        email: expect.objectContaining({
          to: "alice@example.com",
          subject: "Later",
        }),
      }),
    );

    const listed = await listScheduledEmailsForMcp({
      userId: "user_1",
      threadId: "thread_1",
    });
    expect(listed.scheduledEmails[0]?.id).toBe("sched_1");

    const cancelled = await cancelScheduledEmailForMcp({
      userId: "user_1",
      id: "sched_1",
    });
    expect(cancelScheduledEmail).toHaveBeenCalledWith("account_1", "sched_1");
    expect(cancelled.cancelled).toBe(true);
  });

  it("replays an identical retried send and rejects reuse for different content", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getMessage: vi.fn(),
    } as never);
    const mutationId = "7f1c2a9e-3b4d-4c5e-8f6a-1b2c3d4e5f60";
    vi.mocked(executeDurableEmailSend).mockResolvedValue({
      status: "applied",
      result: { messageId: "sent_1" },
    } as never);
    const request = {
      userId: "user_1",
      to: "alice@example.com",
      subject: "Hi",
      body: "Hello",
      mutationId,
      logger,
    };

    prisma.emailSendOperation.findFirst.mockResolvedValue(null);
    await sendEmailForMcp(request);
    const storedId = vi.mocked(executeDurableEmailSend).mock.calls[0]?.[0].input
      .mutationId;
    expect(storedId?.startsWith(`${mutationId}:`)).toBe(true);

    prisma.emailSendOperation.findFirst.mockResolvedValue({
      clientMutationId: storedId,
      status: "SENT",
      result: { messageId: "sent_1" },
    } as never);
    const retried = await sendEmailForMcp(request);
    expect(retried).toMatchObject({
      mutationId,
      status: "already_applied",
      result: { messageId: "sent_1" },
    });

    await expect(
      sendEmailForMcp({ ...request, body: "A different message" }),
    ).rejects.toThrow("already used for a different email");
    expect(executeDurableEmailSend).toHaveBeenCalledTimes(1);
  });

  it("lists and posts team comments by threadId", async () => {
    prisma.member.findFirst.mockResolvedValue({
      id: "member_1",
      organizationId: "org_1",
    } as never);
    prisma.conversation.findFirst.mockResolvedValue({
      id: "conv_1",
    } as never);
    vi.mocked(getComments).mockResolvedValue({
      comments: [{ id: "comment_1", body: "Following up" }],
      revision: 1,
      nextCursor: null,
    } as never);
    vi.mocked(postComment).mockResolvedValue({
      id: "comment_2",
      body: "I'll take this one",
    } as never);

    const listed = await listThreadCommentsForMcp({
      userId: "user_1",
      threadId: "thread_1",
    });
    expect(listed.conversationId).toBe("conv_1");
    expect(listed.comments).toHaveLength(1);

    const posted = await commentOnThreadForMcp({
      userId: "user_1",
      threadId: "thread_1",
      body: "I'll take this one",
      logger,
    });
    expect(posted.comment).toMatchObject({ id: "comment_2" });
  });
});
