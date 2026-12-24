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

vi.mock("@/utils/prisma", () => ({
  default: {
    executedRule: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
    newsletter: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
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
    if (!shouldProcess) {
      expect(processAttachmentsForFiling).not.toHaveBeenCalled();
      expect(categorizeSender).not.toHaveBeenCalled();
    }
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
      vi.mocked(prisma.newsletter.findMany).mockResolvedValueOnce([
        {
          id: "newsletter-1",
          status: NewsletterStatus.UNSUBSCRIBED,
          categoryId: null,
        },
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
        { ...baseOptions, provider },
      );

      expect(prisma.newsletter.findMany).toHaveBeenCalledWith({
        where: {
          emailAccountId: baseOptions.emailAccount.id,
          email: {
            equals: "sender@example.com",
            mode: "insensitive",
          },
        },
        select: {
          id: true,
          status: true,
          categoryId: true,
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

      expect(prisma.newsletter.findMany).not.toHaveBeenCalled();
      expect(categorizeSender).not.toHaveBeenCalled();
      expect(runRules).toHaveBeenCalledOnce();
    });

    it("categorizes when any sender casing variant has no category", async () => {
      vi.mocked(prisma.newsletter.findMany).mockResolvedValueOnce([
        { id: "newsletter-1", status: null, categoryId: "category-1" },
        { id: "newsletter-2", status: null, categoryId: null },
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

      expect(prisma.newsletter.findFirst).not.toHaveBeenCalled();
      expect(prisma.newsletter.findMany).toHaveBeenCalledOnce();
      expect(categorizeSender).toHaveBeenCalledOnce();
    });

    it("reuses the single newsletter lookup and skips categorization when all variants are categorized", async () => {
      vi.mocked(prisma.newsletter.findMany).mockResolvedValueOnce([
        {
          id: "newsletter-1",
          status: NewsletterStatus.APPROVED,
          categoryId: "category-1",
        },
      ] as any);
      const provider = createMockEmailProvider({
        getMessage: vi.fn().mockResolvedValue(
          getMockParsedMessage({
            labelIds: ["INBOX"],
            headers: {
              from: "Sender <sender@example.com>",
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

      expect(prisma.newsletter.findFirst).not.toHaveBeenCalled();
      expect(prisma.newsletter.findMany).toHaveBeenCalledOnce();
      expect(prisma.executedRule.findFirst).toHaveBeenCalledOnce();
      expect(categorizeSender).not.toHaveBeenCalled();
      expect(runRules).toHaveBeenCalledOnce();
    });

    it("fetches newsletter and executedRule concurrently on inbound messages", async () => {
      let resolveNewsletter!: (value: any) => void;
      let resolveExecutedRule!: (value: any) => void;
      const newsletterPromise = new Promise((resolve) => {
        resolveNewsletter = resolve;
      });
      const executedRulePromise = new Promise((resolve) => {
        resolveExecutedRule = resolve;
      });

      vi.mocked(prisma.newsletter.findMany).mockReturnValueOnce(
        newsletterPromise as any,
      );
      vi.mocked(prisma.executedRule.findFirst).mockReturnValueOnce(
        executedRulePromise as any,
      );

      const message = getMockParsedMessage({
        id: "msg-parallel",
        threadId: "thread-parallel",
        labelIds: ["INBOX"],
      });
      const provider = createMockEmailProvider({
        isSentMessage: vi.fn().mockReturnValue(false),
      });

      const runPromise = processHistoryItem(
        { messageId: message.id, threadId: message.threadId, message },
        {
          ...baseOptions,
          hasAiAccess: true,
          hasAutomationRules: true,
          provider,
        },
      );

      // Both queries should be in flight before either resolves
      expect(prisma.newsletter.findMany).toHaveBeenCalledOnce();
      expect(prisma.executedRule.findFirst).toHaveBeenCalledOnce();

      resolveNewsletter([]);
      resolveExecutedRule(null);
      await runPromise;

      expect(runRules).toHaveBeenCalledOnce();
    });

    it("skips DB lookups on outbound, filebot, and stale messages", async () => {
      const sentMessage = getMockParsedMessage({
        id: "msg-sent",
        threadId: "thread-sent",
        labelIds: ["SENT"],
      });
      await processHistoryItem(
        { messageId: sentMessage.id, message: sentMessage },
        {
          ...baseOptions,
          hasAiAccess: true,
          hasAutomationRules: true,
          provider: createMockEmailProvider({
            isSentMessage: vi.fn().mockReturnValue(true),
          }),
        },
      );

      const filebotMessage = getMockParsedMessage({
        id: "msg-filebot",
        threadId: "thread-filebot",
      });
      filebotMessage.headers.to = getFilebotEmail({
        userEmail: baseOptions.emailAccount.email,
      });
      await processHistoryItem(
        { messageId: filebotMessage.id, message: filebotMessage },
        {
          ...baseOptions,
          hasAiAccess: true,
          hasAutomationRules: true,
          provider: createMockEmailProvider(),
        },
      );

      const staleMessage = getMockParsedMessage({
        id: "msg-stale",
        threadId: "thread-stale",
        internalDate: String(Date.now() - 48 * 60 * 60 * 1000),
      });
      await processHistoryItem(
        { messageId: staleMessage.id, message: staleMessage },
        {
          ...baseOptions,
          hasAiAccess: true,
          hasAutomationRules: true,
          provider: createMockEmailProvider(),
        },
      );

      expect(prisma.executedRule.findFirst).not.toHaveBeenCalled();
      expect(prisma.newsletter.findMany).not.toHaveBeenCalled();
      expect(prisma.newsletter.findFirst).not.toHaveBeenCalled();
    });

    it("skips executedRule lookup when automation rules or AI access are disabled", async () => {
      const message = getMockParsedMessage({
        id: "msg-no-rules",
        threadId: "thread-no-rules",
      });

      await processHistoryItem(
        { messageId: message.id, message },
        {
          ...baseOptions,
          hasAiAccess: false,
          hasAutomationRules: true,
          provider: createMockEmailProvider(),
        },
      );

      await processHistoryItem(
        { messageId: message.id, message },
        {
          ...baseOptions,
          hasAiAccess: true,
          hasAutomationRules: false,
          provider: createMockEmailProvider(),
        },
      );

      expect(prisma.executedRule.findFirst).not.toHaveBeenCalled();
      expect(prisma.newsletter.findMany).toHaveBeenCalledTimes(2);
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
