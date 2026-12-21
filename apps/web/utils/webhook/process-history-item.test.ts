import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { processHistoryItem } from "@/utils/webhook/process-history-item";
import {
  createMockEmailProvider,
  getMockParsedMessage,
  ErrorProviders,
} from "@/__tests__/mocks/email-provider.mock";
import {
  getEmailAccount,
  getRule,
  createTestLogger,
} from "@/__tests__/helpers";
import { handleOutboundMessage } from "@/utils/reply-tracker/handle-outbound";
import { processAttachmentsForFiling } from "@/utils/drive/process-filing-attachments";
import {
  DraftReplyConfidence,
  ExecutedRuleStatus,
  SystemType,
  NewsletterStatus,
} from "@/generated/prisma/enums";
import prisma from "@/utils/prisma";
import { categorizeSender } from "@/utils/categorize/senders/categorize";
import { sendOtpPushNotification } from "@/utils/otp-push";
import { runRules } from "@/utils/ai/choose-rule/run-rules";
import { sendMobilePushNotification } from "@/utils/mobile-push";
import { processFilingReply } from "@/utils/drive/handle-filing-reply";
import { getFilebotEmail } from "@/utils/filebot/is-filebot-email";
import { SafeError } from "@/utils/error";
import { cancelRemindersAnsweredByReply } from "@/utils/snooze/reply";
import { clearRemindersAnsweredByUser } from "@/utils/snooze/reminder-label";
import { cancelScheduledEmailsOnReply } from "@/utils/scheduled-email/cancel-on-reply";
import { settleAwaitingReplyOnInbound } from "@/utils/follow-up/inbound-reply";

vi.mock("@/utils/prisma", () => ({
  default: {
    executedRule: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
    // The notification mode; null falls back to High priority.
    emailAccount: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    newsletter: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    mutedThread: {
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    splitThreadOverride: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
  },
}));
vi.mock("@/utils/cold-email/is-cold-email", () => ({
  runColdEmailBlocker: vi
    .fn()
    .mockResolvedValue({ isColdEmail: false, reason: "hasPreviousEmail" }),
}));
vi.mock("@/utils/categorize/senders/categorize", () => ({
  categorizeSender: vi.fn(),
}));
vi.mock("@/utils/ai/choose-rule/run-rules", () => ({
  runRules: vi.fn(),
}));
vi.mock("@/utils/reply-tracker/handle-outbound", () => ({
  handleOutboundMessage: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/utils/drive/filing-engine", () => ({
  getFilableAttachments: vi.fn((message) => message.attachments ?? []),
}));
vi.mock("@/utils/drive/process-filing-attachments", () => ({
  processAttachmentsForFiling: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/utils/drive/handle-filing-reply", () => ({
  processFilingReply: vi.fn(),
}));

vi.mock("@/utils/otp-push", () => ({
  sendOtpPushNotification: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/mobile-push", () => ({
  sendMobilePushNotification: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/snooze/reply", () => ({
  cancelRemindersAnsweredByReply: vi.fn().mockResolvedValue({
    cancelledIds: [],
  }),
}));

vi.mock("@/utils/snooze/reminder-label", () => ({
  clearRemindersAnsweredByUser: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/utils/scheduled-email/cancel-on-reply", () => ({
  cancelScheduledEmailsOnReply: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/utils/follow-up/inbound-reply", () => ({
  settleAwaitingReplyOnInbound: vi.fn().mockResolvedValue("none"),
}));

const logger = createTestLogger();

describe("Provider Edge Cases", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-01-01T01:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function getDefaultEmailAccount() {
    return {
      ...getEmailAccount(),
      autoCategorizeSenders: false,
      filingEnabled: false,
      filingPrompt: null,
      filingConfirmationSendEmail: true,
      draftReplyConfidence: DraftReplyConfidence.ALL_EMAILS,
    };
  }

  const baseOptions = {
    hasAutomationRules: false,
    hasAiAccess: false,
    rules: [],
    emailAccount: getDefaultEmailAccount(),
    logger,
  };

  it("keeps new mail in a conversation the user moved to Other out of Important", async () => {
    vi.mocked(prisma.splitThreadOverride.findUnique).mockResolvedValueOnce({
      important: false,
    } as never);
    const message = getMockParsedMessage({
      internalDate: String(Date.now() - 60_000),
      labelIds: ["INBOX", "IMPORTANT"],
    });
    const provider = createMockEmailProvider();

    await processHistoryItem(
      { messageId: message.id, message },
      { ...baseOptions, provider, isNewMessage: true },
    );

    expect(provider.setMessagesImportance).toHaveBeenCalledWith(
      [message.id],
      false,
    );
  });

  it("leaves Outlook updates and the user's sent mail out of a moved conversation's split", async () => {
    vi.mocked(prisma.splitThreadOverride.findUnique).mockResolvedValue({
      important: true,
    } as never);
    const message = getMockParsedMessage({
      internalDate: String(Date.now() - 60_000),
      labelIds: ["INBOX"],
      inboxSection: "other",
    });

    // The user moved the message to Other in Outlook itself.
    const updated = createMockEmailProvider({
      isSentMessage: vi.fn().mockReturnValue(false),
    });
    await processHistoryItem(
      { messageId: message.id, message },
      { ...baseOptions, provider: updated, isNewMessage: false },
    );
    expect(updated.setMessagesImportance).not.toHaveBeenCalled();

    // The user's own reply in the conversation.
    const sent = createMockEmailProvider({
      isSentMessage: vi.fn().mockReturnValue(true),
    });
    await processHistoryItem(
      { messageId: message.id, message },
      { ...baseOptions, provider: sent, isNewMessage: true },
    );
    expect(sent.setMessagesImportance).not.toHaveBeenCalled();
    vi.mocked(prisma.splitThreadOverride.findUnique).mockReset();
  });

  it("cancels scheduled sends on reply without AI access, and survives a failure", async () => {
    const message = getMockParsedMessage({
      internalDate: String(Date.now() - 60_000),
    });
    const provider = createMockEmailProvider();
    vi.mocked(cancelScheduledEmailsOnReply).mockRejectedValueOnce(
      new Error("db down"),
    );
    await processHistoryItem(
      { messageId: message.id, message },
      { ...baseOptions, provider, hasAiAccess: false },
    );
    expect(cancelScheduledEmailsOnReply).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: baseOptions.emailAccount.id,
        ownerEmail: baseOptions.emailAccount.email,
        threadId: message.threadId,
        message,
      }),
    );
    expect(sendOtpPushNotification).toHaveBeenCalledTimes(1);
  });

  it("settles Awaiting Reply on a reply without AI access, telling it the rules will not run", async () => {
    const message = getMockParsedMessage({
      internalDate: String(Date.now() - 60_000),
    });
    const provider = createMockEmailProvider();
    await processHistoryItem(
      { messageId: message.id, message },
      { ...baseOptions, provider, hasAiAccess: false },
    );
    expect(settleAwaitingReplyOnInbound).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: baseOptions.emailAccount.id,
        threadId: message.threadId,
        conversationRulesRun: false,
      }),
    );
  });

  it("tells the settle step when the conversation-status rules run next", async () => {
    const message = getMockParsedMessage({
      internalDate: String(Date.now() - 60_000),
    });
    const provider = createMockEmailProvider();
    await processHistoryItem(
      { messageId: message.id, message },
      {
        ...baseOptions,
        provider,
        hasAiAccess: true,
        hasAutomationRules: true,
      },
    );
    expect(settleAwaitingReplyOnInbound).toHaveBeenCalledWith(
      expect.objectContaining({ conversationRulesRun: true }),
    );
    expect(runRules).toHaveBeenCalledTimes(1);
  });

  it("skips the copy an Outlook reminder put in the Inbox", async () => {
    vi.mocked(settleAwaitingReplyOnInbound).mockResolvedValueOnce(
      "reminder-copy",
    );
    const message = getMockParsedMessage({
      internalDate: String(Date.now() - 60_000),
    });
    const provider = createMockEmailProvider();
    await processHistoryItem(
      { messageId: message.id, message },
      {
        ...baseOptions,
        provider,
        hasAiAccess: true,
        hasAutomationRules: true,
      },
    );
    expect(runRules).not.toHaveBeenCalled();
    expect(sendOtpPushNotification).not.toHaveBeenCalled();
  });

  it.each([
    ["older than 24 hours", -24 * 60 * 60 * 1000 - 1, false],
    ["exactly 24 hours", -24 * 60 * 60 * 1000, true],
    ["recent", -60_000, true],
    ["unknown", undefined, true],
    ["invalid", "invalid", true],
  ])("handles %s inbound mail", async (_description, age, shouldProcess) => {
    const message = getMockParsedMessage({
      internalDate: typeof age === "number" ? String(Date.now() + age) : age,
    });
    const provider = createMockEmailProvider();
    await processHistoryItem(
      { messageId: message.id, message },
      {
        ...baseOptions,
        provider,
        hasAutomationRules: true,
        hasAiAccess: true,
        emailAccount: {
          ...baseOptions.emailAccount,
          filingEnabled: true,
          filingPrompt: "File invoices",
          autoCategorizeSenders: true,
        },
      },
    );
    expect(sendOtpPushNotification).toHaveBeenCalledTimes(
      shouldProcess ? 1 : 0,
    );
    expect(runRules).toHaveBeenCalledTimes(shouldProcess ? 1 : 0);
    expect(cancelScheduledEmailsOnReply).toHaveBeenCalledTimes(
      shouldProcess ? 1 : 0,
    );
    if (!shouldProcess) {
      expect(processAttachmentsForFiling).not.toHaveBeenCalled();
      expect(categorizeSender).not.toHaveBeenCalled();
    }
  });

  describe("muted conversations", () => {
    const mutedAt = new Date("2024-01-01T00:59:30Z");

    it("files away a reply and skips rules and pushes", async () => {
      vi.mocked(prisma.mutedThread.findMany).mockResolvedValueOnce([
        { threadId: "thread-muted", mutedAt } as never,
      ]);
      const message = getMockParsedMessage({
        threadId: "thread-muted",
        labelIds: ["INBOX", "UNREAD"],
        internalDate: String(Date.now() - 1000),
      });
      const provider = createMockEmailProvider({
        getLabelByName: vi
          .fn()
          .mockResolvedValue({ id: "Label_muted", name: "Inbox Zero/Muted" }),
      });
      await processHistoryItem(
        { messageId: message.id, message },
        {
          ...baseOptions,
          provider,
          hasAutomationRules: true,
          hasAiAccess: true,
          isNewMessage: true,
        },
      );
      expect(provider.labelMessage).toHaveBeenCalledWith({
        messageId: message.id,
        labelId: "Label_muted",
        labelName: "Inbox Zero/Muted",
      });
      expect(provider.archiveMessages).toHaveBeenCalledWith([message.id]);
      expect(provider.markMessagesReadState).toHaveBeenCalledWith(
        [message.id],
        true,
      );
      expect(sendOtpPushNotification).not.toHaveBeenCalled();
      expect(runRules).not.toHaveBeenCalled();
    });

    it("leaves a filed reply the user put back alone on an Outlook update", async () => {
      vi.mocked(prisma.mutedThread.findMany).mockResolvedValueOnce([
        { threadId: "thread-muted", mutedAt } as never,
      ]);
      // Outlook reports categories by name when it has no id for them.
      const message = getMockParsedMessage({
        threadId: "thread-muted",
        labelIds: ["INBOX", "UNREAD", "Inbox Zero/Muted"],
        internalDate: String(Date.now() - 1000),
      });
      const provider = createMockEmailProvider({
        name: "microsoft",
        getLabelByName: vi.fn().mockResolvedValue({
          id: "category-muted",
          name: "Inbox Zero/Muted",
        }),
      });
      await processHistoryItem(
        { messageId: message.id, message },
        {
          ...baseOptions,
          provider,
          hasAutomationRules: true,
          hasAiAccess: true,
          isNewMessage: false,
        },
      );
      expect(provider.archiveMessages).not.toHaveBeenCalled();
      expect(provider.markMessagesReadState).not.toHaveBeenCalled();
      expect(provider.labelMessage).not.toHaveBeenCalled();
      // Still a reply to a muted conversation: no rules, no pushes.
      expect(runRules).not.toHaveBeenCalled();
      expect(sendOtpPushNotification).not.toHaveBeenCalled();
    });

    it("processes the mail normally when the mute check fails", async () => {
      vi.mocked(prisma.mutedThread.findMany).mockRejectedValueOnce(
        new Error("database unavailable"),
      );
      const message = getMockParsedMessage({
        internalDate: String(Date.now() - 1000),
      });
      const provider = createMockEmailProvider();
      await processHistoryItem(
        { messageId: message.id, message },
        {
          ...baseOptions,
          provider,
          hasAutomationRules: true,
          hasAiAccess: true,
        },
      );
      expect(runRules).toHaveBeenCalledTimes(1);
    });

    it("leaves mail that arrived before the mute alone", async () => {
      vi.mocked(prisma.mutedThread.findMany).mockResolvedValueOnce([
        { threadId: "thread-muted", mutedAt } as never,
      ]);
      const message = getMockParsedMessage({
        threadId: "thread-muted",
        labelIds: ["INBOX"],
        internalDate: String(mutedAt.getTime() - 1000),
      });
      const provider = createMockEmailProvider();
      await processHistoryItem(
        { messageId: message.id, message },
        {
          ...baseOptions,
          provider,
          hasAutomationRules: true,
          hasAiAccess: true,
        },
      );
      expect(provider.archiveMessages).not.toHaveBeenCalled();
      expect(runRules).toHaveBeenCalledTimes(1);
    });
  });

  it("still handles old filebot replies", async () => {
    const message = getMockParsedMessage({
      internalDate: String(Date.now() - 48 * 60 * 60 * 1000),
    });
    message.headers.to = getFilebotEmail({
      userEmail: baseOptions.emailAccount.email,
    });
    await processHistoryItem(
      { messageId: message.id, message },
      { ...baseOptions, provider: createMockEmailProvider() },
    );
    expect(processFilingReply).toHaveBeenCalled();
  });

  it("still handles old sent messages", async () => {
    const message = getMockParsedMessage({
      internalDate: String(Date.now() - 48 * 60 * 60 * 1000),
    });
    const provider = createMockEmailProvider({
      isSentMessage: vi.fn().mockReturnValue(true),
    });
    await processHistoryItem(
      { messageId: message.id, message },
      { ...baseOptions, provider },
    );
    expect(handleOutboundMessage).toHaveBeenCalled();
  });

  describe("Remind me", () => {
    it("cancels only-if-no-reply reminders when someone else replies, even without AI", async () => {
      const message = getMockParsedMessage({
        internalDate: String(Date.now() - 60_000),
      });
      const provider = createMockEmailProvider({
        isSentMessage: vi.fn().mockReturnValue(false),
      });

      await processHistoryItem(
        { messageId: message.id, message },
        { ...baseOptions, provider, hasAiAccess: false },
      );

      expect(cancelRemindersAnsweredByReply).toHaveBeenCalledWith(
        expect.objectContaining({
          emailAccountId: baseOptions.emailAccount.id,
          threadId: message.threadId,
          receivedAt: new Date(Date.now() - 60_000),
        }),
      );
      expect(clearRemindersAnsweredByUser).not.toHaveBeenCalled();
    });

    it("still cancels them for a reply caught up after a day", async () => {
      const message = getMockParsedMessage({
        internalDate: String(Date.now() - 48 * 60 * 60 * 1000),
      });
      const provider = createMockEmailProvider({
        isSentMessage: vi.fn().mockReturnValue(false),
      });

      await processHistoryItem(
        { messageId: message.id, message },
        { ...baseOptions, provider },
      );

      expect(cancelRemindersAnsweredByReply).toHaveBeenCalled();
    });

    it("keeps processing when cancelling a reminder fails", async () => {
      vi.mocked(cancelRemindersAnsweredByReply).mockRejectedValueOnce(
        new Error("db down"),
      );
      const message = getMockParsedMessage({
        internalDate: String(Date.now() - 60_000),
      });
      const provider = createMockEmailProvider({
        isSentMessage: vi.fn().mockReturnValue(false),
      });

      await processHistoryItem(
        { messageId: message.id, message },
        { ...baseOptions, provider },
      );

      expect(sendOtpPushNotification).toHaveBeenCalled();
    });

    it("clears the Reminder mark when the user replies, and keeps the reminder", async () => {
      const message = getMockParsedMessage({
        internalDate: String(Date.now() - 60_000),
      });
      const provider = createMockEmailProvider({
        isSentMessage: vi.fn().mockReturnValue(true),
      });

      await processHistoryItem(
        { messageId: message.id, message },
        { ...baseOptions, provider },
      );

      expect(clearRemindersAnsweredByUser).toHaveBeenCalledWith(
        expect.objectContaining({
          emailAccountId: baseOptions.emailAccount.id,
          threadId: message.threadId,
          sentAt: new Date(Number(message.internalDate)),
        }),
      );
      expect(cancelRemindersAnsweredByReply).not.toHaveBeenCalled();
      expect(handleOutboundMessage).toHaveBeenCalled();
    });

    it("fences an 'updated' delivery of an earlier sent message on its send time", async () => {
      // On Outlook, labelling the user's own sent message as the reminder
      // returns fires an "updated" notification for that message. Its send
      // time is before the return, so the mark it just got must stay.
      const sentBeforeReturn = Date.now() - 2 * 60 * 60 * 1000;
      const message = getMockParsedMessage({
        internalDate: String(sentBeforeReturn),
        labelIds: ["SENT", "label-reminder"],
      });
      const provider = createMockEmailProvider({
        isSentMessage: vi.fn().mockReturnValue(true),
      });

      await processHistoryItem(
        { messageId: message.id, message },
        { ...baseOptions, provider, isNewMessage: false },
      );

      expect(clearRemindersAnsweredByUser).toHaveBeenCalledWith(
        expect.objectContaining({ sentAt: new Date(sentBeforeReturn) }),
      );
    });
  });

  describe("To Reply arrival alerts", () => {
    beforeEach(() => {
      vi.mocked(prisma.executedRule.findFirst).mockResolvedValue(null);
      vi.mocked(sendMobilePushNotification).mockResolvedValue(undefined);
      vi.mocked(runRules).mockResolvedValue([
        {
          rule: { ...getRule("Reply needed"), systemType: SystemType.TO_REPLY },
          status: ExecutedRuleStatus.APPLIED,
          createdAt: new Date(),
        },
      ]);
    });

    async function processArrival({
      isNewMessage = true,
      old = false,
      outbound = false,
      self = false,
    } = {}) {
      const message = getMockParsedMessage({
        id: "arrival-message",
        threadId: "provider-conversation",
        internalDate: String(Date.now() - (old ? 16 * 60_000 : 60_000)),
        subject: "Can you review this?",
        headers: {
          from: self
            ? baseOptions.emailAccount.email
            : "Alex Example <alex@example.com>",
          to: baseOptions.emailAccount.email,
          subject: "Can you review this?",
          date: new Date().toISOString(),
        },
      });
      const provider = createMockEmailProvider({
        isSentMessage: vi.fn().mockReturnValue(outbound),
      });
      await processHistoryItem(
        { messageId: message.id, message },
        {
          ...baseOptions,
          provider,
          hasAutomationRules: true,
          hasAiAccess: true,
          isNewMessage,
        },
      );
    }

    it("sends an alert with the provider thread id for a newly matched To Reply rule", async () => {
      await processArrival();
      expect(sendMobilePushNotification).toHaveBeenCalledExactlyOnceWith({
        userId: baseOptions.emailAccount.userId,
        deduplicationKey: `to-reply:${baseOptions.emailAccount.id}:arrival-message`,
        notification: {
          title: "Alex Example",
          subtitle: "Can you review this?",
          body: "Hello World",
          sound: "default",
          data: {
            threadId: "provider-conversation",
            emailAccountId: baseOptions.emailAccount.id,
            messageId: "arrival-message",
            type: "to_reply",
          },
        },
        logger,
      });
    });

    it.each([
      SystemType.FYI,
      null,
    ])("does not alert for system type %s", async (systemType) => {
      vi.mocked(runRules).mockResolvedValue([
        {
          rule: { ...getRule("Other rule"), systemType },
          status: ExecutedRuleStatus.APPLIED,
          createdAt: new Date(),
        },
      ]);
      await processArrival();
      expect(sendMobilePushNotification).not.toHaveBeenCalled();
    });

    it("does not alert outside the arrival path", async () => {
      await processArrival({ isNewMessage: false });
      expect(sendMobilePushNotification).not.toHaveBeenCalled();
    });

    it("defaults to no alert when arrival eligibility is omitted", async () => {
      const message = getMockParsedMessage({
        internalDate: String(Date.now() - 60_000),
      });
      await processHistoryItem(
        { messageId: message.id, message },
        {
          ...baseOptions,
          provider: createMockEmailProvider(),
          hasAutomationRules: true,
          hasAiAccess: true,
        },
      );
      expect(runRules).toHaveBeenCalledOnce();
      expect(sendMobilePushNotification).not.toHaveBeenCalled();
    });

    it("does not alert for old messages", async () => {
      await processArrival({ old: true });
      expect(sendMobilePushNotification).not.toHaveBeenCalled();
    });

    it("does not alert for outbound messages", async () => {
      await processArrival({ outbound: true });
      expect(sendMobilePushNotification).not.toHaveBeenCalled();
      expect(runRules).not.toHaveBeenCalled();
    });

    it("does not alert for self-sent mail even without a SENT label", async () => {
      await processArrival({ self: true });
      expect(sendMobilePushNotification).not.toHaveBeenCalled();
    });

    it("does not alert when the message already has an executed rule", async () => {
      vi.mocked(prisma.executedRule.findFirst).mockResolvedValue({
        id: "existing",
      } as never);
      await processArrival();
      expect(sendMobilePushNotification).not.toHaveBeenCalled();
      expect(runRules).not.toHaveBeenCalled();
    });

    it("alerts for any new email in All, even without AI access", async () => {
      vi.mocked(prisma.emailAccount.findUnique).mockResolvedValueOnce({
        mailNotificationMode: "ALL",
        mailSplits: [],
      } as never);
      const message = getMockParsedMessage({
        id: "plain-arrival",
        threadId: "provider-conversation",
        labelIds: ["INBOX", "UNREAD"],
        internalDate: String(Date.now() - 60_000),
      });
      await processHistoryItem(
        { messageId: message.id, message },
        {
          ...baseOptions,
          provider: createMockEmailProvider({
            isSentMessage: vi.fn().mockReturnValue(false),
          }),
          hasAutomationRules: true,
          hasAiAccess: false,
          isNewMessage: true,
        },
      );
      expect(runRules).not.toHaveBeenCalled();
      expect(sendMobilePushNotification).toHaveBeenCalledOnce();
      expect(
        vi.mocked(sendMobilePushNotification).mock.calls[0][0].notification.data
          ?.type,
      ).toBe("new_mail");
    });

    it("alerts once in All for an account with no rules, running nothing else", async () => {
      vi.mocked(prisma.emailAccount.findUnique).mockResolvedValueOnce({
        mailNotificationMode: "ALL",
        mailSplits: [],
      } as never);
      const message = getMockParsedMessage({
        id: "no-rules-arrival",
        threadId: "provider-conversation",
        labelIds: ["INBOX", "UNREAD"],
        internalDate: String(Date.now() - 60_000),
      });
      await processHistoryItem(
        { messageId: message.id, message },
        {
          ...baseOptions,
          emailAccount: {
            ...getDefaultEmailAccount(),
            autoCategorizeSenders: true,
          },
          provider: createMockEmailProvider({
            isSentMessage: vi.fn().mockReturnValue(false),
          }),
          hasAutomationRules: false,
          hasAiAccess: true,
          notifyOnly: true,
          isNewMessage: true,
        },
      );
      expect(runRules).not.toHaveBeenCalled();
      expect(categorizeSender).not.toHaveBeenCalled();
      expect(sendMobilePushNotification).toHaveBeenCalledOnce();
    });

    it("leaves sent mail alone for an account watched only for notifications", async () => {
      const message = getMockParsedMessage({
        internalDate: String(Date.now() - 60_000),
      });
      await processHistoryItem(
        { messageId: message.id, message },
        {
          ...baseOptions,
          provider: createMockEmailProvider({
            isSentMessage: vi.fn().mockReturnValue(true),
          }),
          hasAiAccess: true,
          notifyOnly: true,
          isNewMessage: true,
        },
      );
      expect(handleOutboundMessage).not.toHaveBeenCalled();
      expect(sendMobilePushNotification).not.toHaveBeenCalled();
      // A reminder the account returned is still cleared by the user's reply.
      expect(clearRemindersAnsweredByUser).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: message.threadId }),
      );
    });

    it("sends no To Reply alert when notifications are off", async () => {
      vi.mocked(prisma.emailAccount.findUnique).mockResolvedValueOnce({
        mailNotificationMode: "OFF",
        mailSplits: [],
      } as never);
      await processArrival();
      expect(runRules).toHaveBeenCalledOnce();
      expect(sendMobilePushNotification).not.toHaveBeenCalled();
    });

    it("continues processing when push delivery throws", async () => {
      vi.mocked(sendMobilePushNotification).mockRejectedValue(
        new Error("Push unavailable"),
      );
      await expect(processArrival()).resolves.toBeUndefined();
      expect(sendMobilePushNotification).toHaveBeenCalledOnce();
    });
  });

  describe("Gmail-specific errors", () => {
    it("handles Gmail 'not found' error gracefully (message was deleted)", async () => {
      const provider = ErrorProviders.gmailNotFound();

      // Should not throw - the error is caught and logged
      await expect(
        processHistoryItem(
          { messageId: "deleted-msg", threadId: "thread-123" },
          { ...baseOptions, provider },
        ),
      ).resolves.toBeUndefined();
    });

    it("throws on Gmail rate limit errors (to be caught by webhook handler)", async () => {
      const provider = ErrorProviders.gmailRateLimit();

      await expect(
        processHistoryItem(
          { messageId: "msg-123", threadId: "thread-123" },
          { ...baseOptions, provider },
        ),
      ).rejects.toThrow("Rate limit exceeded");
    });

    it("throws on Gmail quota exceeded errors", async () => {
      const provider = ErrorProviders.gmailQuotaExceeded();

      await expect(
        processHistoryItem(
          { messageId: "msg-123", threadId: "thread-123" },
          { ...baseOptions, provider },
        ),
      ).rejects.toThrow("Quota exceeded");
    });
  });

  describe("Outlook-specific errors", () => {
    it("handles Outlook ErrorItemNotFound gracefully", async () => {
      const provider = ErrorProviders.outlookNotFound();

      // Should not throw - similar to Gmail not found
      await expect(
        processHistoryItem(
          { messageId: "deleted-msg", threadId: "thread-123" },
          { ...baseOptions, provider },
        ),
      ).resolves.toBeUndefined();
    });

    it("throws on Outlook throttling errors", async () => {
      const provider = ErrorProviders.outlookThrottling();

      await expect(
        processHistoryItem(
          { messageId: "msg-123", threadId: "thread-123" },
          { ...baseOptions, provider },
        ),
      ).rejects.toThrow("Too many requests");
    });
  });

  describe("OAuth/Auth errors", () => {
    it("throws on invalid_grant errors (caught higher up)", async () => {
      const provider = ErrorProviders.invalidGrant();

      await expect(
        processHistoryItem(
          { messageId: "msg-123", threadId: "thread-123" },
          { ...baseOptions, provider },
        ),
      ).rejects.toThrow("invalid_grant");
    });
  });

  describe("Known processing errors", () => {
    it("handles safe errors without forwarding them to webhook error handlers", async () => {
      const provider = createMockEmailProvider({
        getMessage: vi.fn().mockResolvedValue(
          getMockParsedMessage({
            labelIds: ["INBOX"],
          }),
        ),
        isSentMessage: vi.fn().mockReturnValue(false),
      });
      vi.mocked(runRules).mockRejectedValueOnce(
        new SafeError("Expected processing limitation"),
      );

      await expect(
        processHistoryItem(
          { messageId: "msg-123", threadId: "thread-123" },
          {
            ...baseOptions,
            provider,
            hasAutomationRules: true,
            hasAiAccess: true,
          },
        ),
      ).resolves.toBeUndefined();
      expect(runRules).toHaveBeenCalledOnce();
    });
  });

  describe("Network errors", () => {
    it("throws on network errors (to trigger retry logic)", async () => {
      const provider = ErrorProviders.networkError();

      await expect(
        processHistoryItem(
          { messageId: "msg-123", threadId: "thread-123" },
          { ...baseOptions, provider },
        ),
      ).rejects.toThrow("fetch failed");
    });
  });

  describe("Message processing", () => {
    it("blocks unsubscribed senders when the provider changes address casing", async () => {
      vi.mocked(prisma.newsletter.findFirst).mockResolvedValueOnce({
        id: "newsletter-1",
      } as any);
      const provider = createMockEmailProvider({
        getMessage: vi.fn().mockResolvedValue(
          getMockParsedMessage({
            labelIds: ["INBOX"],
            headers: {
              from: "Sender <Sender@Example.COM>",
              to: "user@test.com",
              subject: "Test",
              date: "2024-01-01",
            },
          }),
        ),
        isSentMessage: vi.fn().mockReturnValue(false),
      });

      await processHistoryItem(
        { messageId: "msg-123", threadId: "thread-123" },
        { ...baseOptions, provider },
      );

      expect(prisma.newsletter.findFirst).toHaveBeenCalledWith({
        where: {
          emailAccountId: baseOptions.emailAccount.id,
          email: {
            equals: "sender@example.com",
            mode: "insensitive",
          },
          status: NewsletterStatus.UNSUBSCRIBED,
        },
      });
      expect(provider.blockUnsubscribedEmail).toHaveBeenCalledWith("msg-123");
      expect(sendOtpPushNotification).not.toHaveBeenCalled();
    });

    it("sends OTP notifications after the unsubscribe check passes", async () => {
      const parsedMessage = getMockParsedMessage({
        labelIds: ["INBOX"],
        headers: {
          from: "Security <security@example.com>",
          to: "user@test.com",
          subject: "Your verification code is 123456",
          date: "2026-07-31T12:00:00.000Z",
        },
      });
      const provider = createMockEmailProvider({
        getMessage: vi.fn().mockResolvedValue(parsedMessage),
        isSentMessage: vi.fn().mockReturnValue(false),
      });

      await processHistoryItem(
        { messageId: parsedMessage.id, threadId: parsedMessage.threadId },
        { ...baseOptions, provider },
      );

      expect(sendOtpPushNotification).toHaveBeenCalledWith({
        emailAccountId: baseOptions.emailAccount.id,
        userId: baseOptions.emailAccount.userId,
        message: parsedMessage,
        logger,
      });
    });

    it("sends OTP notifications for pre-fetched Outlook inbox arrivals", async () => {
      const message = getMockParsedMessage({
        labelIds: ["INBOX"],
        subject: "Your verification code is 123456",
        internalDate: String(Date.now()),
      });
      const provider = createMockEmailProvider({
        isSentMessage: vi.fn().mockReturnValue(false),
      });
      const emailAccount = {
        ...baseOptions.emailAccount,
        account: { provider: "microsoft" },
      };

      await processHistoryItem(
        { messageId: message.id, message },
        { ...baseOptions, provider, emailAccount, isNewMessage: true },
      );

      expect(provider.getMessage).not.toHaveBeenCalled();
      expect(sendOtpPushNotification).toHaveBeenCalledWith({
        emailAccountId: emailAccount.id,
        userId: emailAccount.userId,
        message,
        logger,
      });
    });

    it("does not store an address-only header as the sender display name", async () => {
      const provider = createMockEmailProvider({
        getMessage: vi.fn().mockResolvedValue(
          getMockParsedMessage({
            labelIds: ["INBOX"],
            headers: {
              from: "Sender@Example.COM",
              to: "user@test.com",
              subject: "Test",
              date: "2024-01-01",
            },
          }),
        ),
        isSentMessage: vi.fn().mockReturnValue(false),
      });
      const emailAccount = {
        ...getDefaultEmailAccount(),
        autoCategorizeSenders: true,
      };

      await processHistoryItem(
        { messageId: "msg-123", threadId: "thread-123" },
        {
          ...baseOptions,
          emailAccount,
          hasAiAccess: true,
          provider,
        },
      );

      expect(categorizeSender).toHaveBeenCalledWith(
        "sender@example.com",
        emailAccount,
        provider,
        undefined,
        undefined,
      );
    });

    it("still runs rules when the sender address cannot be parsed", async () => {
      const provider = createMockEmailProvider({
        getMessage: vi.fn().mockResolvedValue(
          getMockParsedMessage({
            labelIds: ["INBOX"],
            headers: {
              from: "",
              to: "user@test.com",
              subject: "Test",
              date: "2024-01-01",
            },
          }),
        ),
        isSentMessage: vi.fn().mockReturnValue(false),
      });

      await processHistoryItem(
        { messageId: "msg-123", threadId: "thread-123" },
        {
          ...baseOptions,
          emailAccount: {
            ...getDefaultEmailAccount(),
            autoCategorizeSenders: true,
          },
          hasAiAccess: true,
          hasAutomationRules: true,
          provider,
        },
      );

      expect(categorizeSender).not.toHaveBeenCalled();
      expect(runRules).toHaveBeenCalledOnce();
    });

    it("categorizes when any sender casing variant has no category", async () => {
      vi.mocked(prisma.newsletter.findFirst).mockResolvedValueOnce(null);
      vi.mocked(prisma.newsletter.findMany).mockResolvedValue([
        { categoryId: "category-1" },
        { categoryId: null },
      ] as any);
      const provider = createMockEmailProvider({
        getMessage: vi.fn().mockResolvedValue(
          getMockParsedMessage({
            labelIds: ["INBOX"],
            headers: {
              from: "Sender <Sender@Example.COM>",
              to: "user@test.com",
              subject: "Test",
              date: "2024-01-01",
            },
          }),
        ),
        isSentMessage: vi.fn().mockReturnValue(false),
      });

      await processHistoryItem(
        { messageId: "msg-123", threadId: "thread-123" },
        {
          ...baseOptions,
          emailAccount: {
            ...getDefaultEmailAccount(),
            autoCategorizeSenders: true,
          },
          hasAiAccess: true,
          provider,
        },
      );

      expect(prisma.newsletter.findMany).toHaveBeenCalledOnce();
      expect(categorizeSender).toHaveBeenCalledOnce();
    });

    it("processes inbox messages correctly", async () => {
      const provider = createMockEmailProvider({
        getMessage: vi.fn().mockResolvedValue(
          getMockParsedMessage({
            labelIds: ["INBOX"],
          }),
        ),
        isSentMessage: vi.fn().mockReturnValue(false),
      });

      await processHistoryItem(
        { messageId: "msg-123", threadId: "thread-123" },
        { ...baseOptions, provider },
      );

      expect(provider.getMessage).toHaveBeenCalledWith("msg-123");
    });

    it("handles sent messages via handleOutboundMessage", async () => {
      const provider = createMockEmailProvider({
        getMessage: vi.fn().mockResolvedValue(
          getMockParsedMessage({
            labelIds: ["SENT"],
            headers: {
              from: "user@test.com",
              to: "recipient@example.com",
              subject: "Test",
              date: "2024-01-01",
            },
          }),
        ),
        isSentMessage: vi.fn().mockReturnValue(true),
      });

      await processHistoryItem(
        { messageId: "msg-123", threadId: "thread-123" },
        { ...baseOptions, provider },
      );

      expect(handleOutboundMessage).toHaveBeenCalled();
    });

    it("skips outbound handling for filebot notification messages", async () => {
      const provider = createMockEmailProvider({
        getMessage: vi.fn().mockResolvedValue(
          getMockParsedMessage({
            labelIds: ["SENT"],
            headers: {
              from: "Inbox Zero Assistant <user@test.com>",
              to: "user@test.com",
              "reply-to": "Inbox Zero Assistant <user+ai@test.com>",
              subject: "Filed your document",
              date: "2024-01-01",
            },
          }),
        ),
        isSentMessage: vi.fn().mockReturnValue(true),
      });

      await processHistoryItem(
        { messageId: "msg-123", threadId: "thread-123" },
        { ...baseOptions, provider },
      );

      expect(handleOutboundMessage).not.toHaveBeenCalled();
    });
  });

  describe("Error message detection", () => {
    it("handles Outlook ResourceNotFound error", async () => {
      const provider = createMockEmailProvider({
        getMessage: vi
          .fn()
          .mockRejectedValue(new Error("ResourceNotFound: Item not found")),
      });

      await expect(
        processHistoryItem(
          { messageId: "msg-123", threadId: "thread-123" },
          { ...baseOptions, provider },
        ),
      ).resolves.toBeUndefined();
    });

    it("handles Outlook 'not found in the store' error", async () => {
      const provider = createMockEmailProvider({
        getMessage: vi
          .fn()
          .mockRejectedValue(new Error("The item was not found in the store")),
      });

      await expect(
        processHistoryItem(
          { messageId: "msg-123", threadId: "thread-123" },
          { ...baseOptions, provider },
        ),
      ).resolves.toBeUndefined();
    });

    it("handles Outlook itemNotFound code", async () => {
      const provider = createMockEmailProvider({
        getMessage: vi.fn().mockRejectedValue(
          Object.assign(new Error("Not found"), {
            code: "itemNotFound",
          }),
        ),
      });

      await expect(
        processHistoryItem(
          { messageId: "msg-123", threadId: "thread-123" },
          { ...baseOptions, provider },
        ),
      ).resolves.toBeUndefined();
    });
  });

  describe("Pre-fetched message support", () => {
    it("uses pre-fetched message when provided instead of fetching", async () => {
      const preFetchedMessage = getMockParsedMessage({
        id: "pre-fetched-msg",
        labelIds: ["INBOX"],
      });

      const provider = createMockEmailProvider({
        getMessage: vi
          .fn()
          .mockResolvedValue(
            getMockParsedMessage({ id: "should-not-be-used" }),
          ),
        isSentMessage: vi.fn().mockReturnValue(false),
      });

      await processHistoryItem(
        {
          messageId: "pre-fetched-msg",
          threadId: "thread-123",
          message: preFetchedMessage,
        },
        { ...baseOptions, provider },
      );

      // getMessage should NOT be called since we passed a pre-fetched message
      expect(provider.getMessage).not.toHaveBeenCalled();
    });

    it("fetches message when not pre-fetched", async () => {
      const provider = createMockEmailProvider({
        getMessage: vi.fn().mockResolvedValue(
          getMockParsedMessage({
            labelIds: ["INBOX"],
          }),
        ),
        isSentMessage: vi.fn().mockReturnValue(false),
      });

      await processHistoryItem(
        { messageId: "msg-123", threadId: "thread-123" },
        { ...baseOptions, provider },
      );

      // getMessage should be called since no message was pre-fetched
      expect(provider.getMessage).toHaveBeenCalledWith("msg-123");
    });

    it("processes pre-fetched sent message correctly", async () => {
      const preFetchedMessage = getMockParsedMessage({
        id: "sent-msg",
        labelIds: ["SENT"],
        headers: {
          from: "user@test.com",
          to: "recipient@example.com",
          subject: "Test",
          date: "2024-01-01",
        },
      });

      const provider = createMockEmailProvider({
        getMessage: vi.fn(),
        isSentMessage: vi.fn().mockReturnValue(true),
      });

      await processHistoryItem(
        {
          messageId: "sent-msg",
          threadId: "thread-123",
          message: preFetchedMessage,
        },
        { ...baseOptions, provider },
      );

      expect(provider.getMessage).not.toHaveBeenCalled();
      expect(handleOutboundMessage).toHaveBeenCalled();
    });

    it("still processes attachments when rules were already run for the message", async () => {
      vi.mocked(prisma.executedRule.findFirst).mockResolvedValue({
        id: "executed-rule-1",
      } as any);

      const attachment = {
        attachmentId: "attachment-1",
        headers: {
          "content-description": "invoice",
          "content-id": "attachment-1",
          "content-transfer-encoding": "base64",
          "content-type": "application/pdf",
        },
        filename: "invoice.pdf",
        mimeType: "application/pdf",
        size: 123,
      };
      const message = getMockParsedMessage({
        id: "msg-123",
        threadId: "thread-123",
        labelIds: ["INBOX"],
        attachments: [attachment],
      });
      const provider = createMockEmailProvider({
        getMessage: vi.fn().mockResolvedValue(message),
        isSentMessage: vi.fn().mockReturnValue(false),
      });
      const emailAccount = {
        ...getDefaultEmailAccount(),
        filingEnabled: true,
        filingPrompt: "File invoices",
      };

      await processHistoryItem(
        { messageId: "msg-123", threadId: "thread-123" },
        {
          ...baseOptions,
          provider,
          hasAiAccess: true,
          hasAutomationRules: true,
          emailAccount,
        },
      );

      expect(processAttachmentsForFiling).toHaveBeenCalledWith(
        expect.objectContaining({
          attachments: [attachment],
          emailProvider: provider,
          message,
        }),
      );
    });
  });
});
