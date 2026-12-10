import { NextResponse } from "next/server";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { processHistoryForUser } from "./process-history";
import {
  getWebhookEmailAccount,
  validateWebhookAccount,
} from "@/utils/webhook/validate-webhook-account";
import { createEmailProvider } from "@/utils/email/provider";
import { redis } from "@/utils/redis";
import { ProviderRateLimitModeError } from "@/utils/email/rate-limit-mode-error";
import { processHistoryItem } from "@/utils/webhook/process-history-item";
import { captureException, markAsHandledUserKeyError } from "@/utils/error";
import { getMockParsedMessage } from "@/__tests__/mocks/email-provider.mock";
import { learnFromOutlookLabelRemoval } from "@/utils/webhook/outlook/learn-label-removal";
import prisma from "@/utils/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { withRateLimitRecording } from "@/utils/email/rate-limit";
import { markOutlookRateLimitCatchUp } from "@/utils/redis/outlook-rate-limit-catch-up";

const logger = createTestLogger();

vi.mock("@/utils/webhook/validate-webhook-account", () => ({
  getWebhookEmailAccount: vi.fn(),
  validateWebhookAccount: vi.fn(),
}));

vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(),
}));

vi.mock("@/utils/redis", () => ({ redis: { set: vi.fn(), eval: vi.fn() } }));

vi.mock("@/utils/webhook/process-history-item", () => ({
  processHistoryItem: vi.fn(),
}));
vi.mock("@/utils/webhook/outlook/learn-label-removal", () => ({
  learnFromOutlookLabelRemoval: vi.fn(),
}));
vi.mock("@/utils/prisma", () => ({
  default: {
    executedRule: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
  },
}));

vi.mock("@/utils/error", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/error")>();
  return {
    ...actual,
    captureException: vi.fn(),
  };
});

vi.mock("@/utils/redis/outlook-rate-limit-catch-up", () => ({
  markOutlookRateLimitCatchUp: vi.fn(),
}));
vi.mock("@/utils/email/rate-limit", () => ({
  withRateLimitRecording: vi.fn(async (_context, operation) => operation()),
}));

describe("Outlook processHistoryForUser - Folder Filtering", () => {
  const mockEmailAccount = {
    id: "account-123",
    email: "user@example.com",
    userId: "user-123",
    account: { provider: "microsoft" },
    rules: [],
  };

  const mockResourceData = {
    id: "message-123",
    "@odata.type": "#Microsoft.Graph.Message",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    const locks = new Map<string, unknown>();
    vi.mocked(redis.set).mockImplementation(async (key, value) => {
      if (locks.has(key)) return null;
      locks.set(key, value);
      return "OK";
    });
    vi.mocked(redis.eval).mockImplementation(async (_script, keys, args) => {
      const key = String(keys[0]);
      if (locks.get(key) !== args[0]) return 0;
      locks.delete(key);
      return 1;
    });

    vi.mocked(getWebhookEmailAccount).mockResolvedValue(
      mockEmailAccount as any,
    );
    vi.mocked(validateWebhookAccount).mockResolvedValue({
      success: true,
      data: {
        emailAccount: mockEmailAccount,
        hasAutomationRules: true,
        hasAiAccess: true,
      },
    } as any);
    vi.mocked(processHistoryItem).mockResolvedValue(undefined);
    vi.mocked(learnFromOutlookLabelRemoval).mockResolvedValue(undefined);
    vi.mocked(prisma.executedRule.findFirst).mockResolvedValue(null);
  });

  it("still checks automation eligibility for a preloaded webhook account", async () => {
    const response = new NextResponse(null, { status: 200 });
    vi.mocked(validateWebhookAccount).mockResolvedValueOnce({
      success: false,
      response,
    });
    const result = await processHistoryForUser({
      subscriptionId: "sub-123",
      preloadedEmailAccount: mockEmailAccount as never,
      resourceData: mockResourceData,
      logger,
    });
    expect(result).toBe(response);
    expect(getWebhookEmailAccount).not.toHaveBeenCalled();
    expect(validateWebhookAccount).toHaveBeenCalledWith(
      mockEmailAccount,
      expect.anything(),
    );
    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(processHistoryItem).not.toHaveBeenCalled();
  });

  it("processes messages in INBOX folder", async () => {
    const inboxMessage = getMockParsedMessage({ labelIds: ["INBOX"] });
    const mockProvider = {
      getMessage: vi.fn().mockResolvedValue(inboxMessage),
    };
    vi.mocked(createEmailProvider).mockResolvedValue(mockProvider as any);

    const result = await processHistoryForUser({
      subscriptionId: "sub-123",
      resourceData: mockResourceData as any,
      logger,
    });

    const jsonResponse = await result.json();
    expect(jsonResponse).toEqual({ ok: true });
    expect(redis.set).toHaveBeenCalled();
    expect(processHistoryItem).toHaveBeenCalledWith(
      { messageId: "message-123", message: inboxMessage },
      expect.any(Object),
    );
    expect(learnFromOutlookLabelRemoval).not.toHaveBeenCalled();
  });

  it.each([
    true,
    false,
    undefined,
  ])("passes arrival eligibility %s without enabling backfills", async (isNewMessage) => {
    const message = getMockParsedMessage({ labelIds: ["INBOX"] });
    vi.mocked(createEmailProvider).mockResolvedValue({
      getMessage: vi.fn().mockResolvedValue(message),
    } as never);
    await processHistoryForUser({
      subscriptionId: "sub-123",
      resourceData: mockResourceData,
      logger,
      isNewMessage,
    });
    expect(processHistoryItem).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ isNewMessage: isNewMessage ?? false }),
    );
  });

  it("looks up the account by email when no subscription ID is provided", async () => {
    const inboxMessage = getMockParsedMessage({ labelIds: ["INBOX"] });
    const mockProvider = {
      getMessage: vi.fn().mockResolvedValue(inboxMessage),
    };
    vi.mocked(createEmailProvider).mockResolvedValue(mockProvider as any);

    await processHistoryForUser({
      emailAddress: "user@example.com",
      resourceData: mockResourceData as any,
      logger,
    });

    expect(getWebhookEmailAccount).toHaveBeenCalledWith(
      { email: "user@example.com" },
      logger,
    );
  });

  it("processes messages in SENT folder", async () => {
    const sentMessage = getMockParsedMessage({ labelIds: ["SENT"] });
    const mockProvider = { getMessage: vi.fn().mockResolvedValue(sentMessage) };
    vi.mocked(createEmailProvider).mockResolvedValue(mockProvider as any);

    const result = await processHistoryForUser({
      subscriptionId: "sub-123",
      resourceData: mockResourceData as any,
      logger,
    });

    const jsonResponse = await result.json();
    expect(jsonResponse).toEqual({ ok: true });
    expect(redis.set).toHaveBeenCalled();
    expect(processHistoryItem).toHaveBeenCalled();
    expect(learnFromOutlookLabelRemoval).not.toHaveBeenCalled();
  });

  it("skips messages in DRAFT folder without acquiring lock", async () => {
    const draftMessage = getMockParsedMessage({ labelIds: ["DRAFT"] });
    const mockProvider = {
      getMessage: vi.fn().mockResolvedValue(draftMessage),
    };
    vi.mocked(createEmailProvider).mockResolvedValue(mockProvider as any);

    const result = await processHistoryForUser({
      subscriptionId: "sub-123",
      resourceData: mockResourceData as any,
      logger,
    });

    const jsonResponse = await result.json();
    expect(jsonResponse).toEqual({ ok: true });
    expect(redis.set).not.toHaveBeenCalled();
    expect(processHistoryItem).not.toHaveBeenCalled();
    expect(learnFromOutlookLabelRemoval).not.toHaveBeenCalled();
  });

  it("skips messages in TRASH folder without acquiring lock", async () => {
    const trashMessage = getMockParsedMessage({ labelIds: ["TRASH"] });
    const mockProvider = {
      getMessage: vi.fn().mockResolvedValue(trashMessage),
    };
    vi.mocked(createEmailProvider).mockResolvedValue(mockProvider as any);

    const result = await processHistoryForUser({
      subscriptionId: "sub-123",
      resourceData: mockResourceData as any,
      logger,
    });

    const jsonResponse = await result.json();
    expect(jsonResponse).toEqual({ ok: true });
    expect(redis.set).not.toHaveBeenCalled();
    expect(processHistoryItem).not.toHaveBeenCalled();
    expect(learnFromOutlookLabelRemoval).not.toHaveBeenCalled();
  });

  it("skips messages with no labelIds without acquiring lock", async () => {
    const noLabelMessage = getMockParsedMessage({ labelIds: undefined });
    const mockProvider = {
      getMessage: vi.fn().mockResolvedValue(noLabelMessage),
    };
    vi.mocked(createEmailProvider).mockResolvedValue(mockProvider as any);

    const result = await processHistoryForUser({
      subscriptionId: "sub-123",
      resourceData: mockResourceData as any,
      logger,
    });

    const jsonResponse = await result.json();
    expect(jsonResponse).toEqual({ ok: true });
    expect(redis.set).not.toHaveBeenCalled();
    expect(processHistoryItem).not.toHaveBeenCalled();
    expect(learnFromOutlookLabelRemoval).not.toHaveBeenCalled();
  });

  it.each([
    new ProviderRateLimitModeError({ provider: "microsoft" }),
    new Error("processing failed"),
  ])("retries a failed message and dedupes its successful replay: %s", async (error) => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getMessage: vi
        .fn()
        .mockResolvedValue(getMockParsedMessage({ labelIds: ["INBOX"] })),
    } as any);
    vi.mocked(processHistoryItem)
      .mockRejectedValueOnce(error)
      .mockResolvedValue(undefined);
    const options = {
      subscriptionId: "sub-123",
      resourceData: mockResourceData,
      logger,
    };
    await processHistoryForUser(options);
    await processHistoryForUser(options);
    await processHistoryForUser(options);
    expect(processHistoryItem).toHaveBeenCalledTimes(2);
  });

  it("skips processing when lock cannot be acquired", async () => {
    const inboxMessage = getMockParsedMessage({ labelIds: ["INBOX"] });
    const mockProvider = {
      getMessage: vi.fn().mockResolvedValue(inboxMessage),
    };
    vi.mocked(createEmailProvider).mockResolvedValue(mockProvider as any);
    vi.mocked(redis.set).mockResolvedValue(null);

    const result = await processHistoryForUser({
      subscriptionId: "sub-123",
      resourceData: mockResourceData as any,
      logger,
    });

    const jsonResponse = await result.json();
    expect(jsonResponse).toEqual({ ok: true });
    expect(redis.set).toHaveBeenCalled();
    expect(processHistoryItem).not.toHaveBeenCalled();
    expect(learnFromOutlookLabelRemoval).not.toHaveBeenCalled();
  });

  it("passes pre-fetched message to processHistoryItem to avoid refetching", async () => {
    const inboxMessage = getMockParsedMessage({
      id: "message-123",
      labelIds: ["INBOX"],
    });
    const mockProvider = {
      getMessage: vi.fn().mockResolvedValue(inboxMessage),
    };
    vi.mocked(createEmailProvider).mockResolvedValue(mockProvider as any);

    await processHistoryForUser({
      subscriptionId: "sub-123",
      resourceData: mockResourceData as any,
      logger,
    });

    expect(processHistoryItem).toHaveBeenCalledWith(
      { messageId: "message-123", message: inboxMessage },
      expect.objectContaining({
        provider: mockProvider,
      }),
    );
  });

  it("learns from Outlook label removal and continues shared processing when rule already exists", async () => {
    const inboxMessage = getMockParsedMessage({
      id: "message-123",
      threadId: "thread-123",
      labelIds: ["INBOX"],
    });
    const mockProvider = {
      getMessage: vi.fn().mockResolvedValue(inboxMessage),
    };
    vi.mocked(createEmailProvider).mockResolvedValue(mockProvider as any);
    vi.mocked(prisma.executedRule.findFirst).mockResolvedValue({
      id: "exec-rule-123",
    } as any);

    const result = await processHistoryForUser({
      subscriptionId: "sub-123",
      resourceData: mockResourceData as any,
      logger,
    });

    const jsonResponse = await result.json();
    expect(jsonResponse).toEqual({ ok: true });
    expect(learnFromOutlookLabelRemoval).toHaveBeenCalledWith({
      message: inboxMessage,
      emailAccountId: "account-123",
      logger: expect.any(Object),
    });
    expect(processHistoryItem).toHaveBeenCalledWith(
      { messageId: "message-123", message: inboxMessage },
      expect.objectContaining({
        provider: mockProvider,
      }),
    );
  });

  describe("error handling", () => {
    it("handles Outlook throttling errors gracefully without Sentry", async () => {
      const error = Object.assign(new Error("Throttled"), {
        code: "ApplicationThrottled",
        statusCode: 429,
      });
      const mockProvider = { getMessage: vi.fn().mockRejectedValue(error) };
      vi.mocked(createEmailProvider).mockResolvedValue(mockProvider as any);

      const result = await processHistoryForUser({
        subscriptionId: "sub-123",
        resourceData: mockResourceData as any,
        logger,
      });

      const jsonResponse = await result.json();
      expect(jsonResponse).toEqual({ ok: true });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("marks the message for catch-up when Microsoft throttles it", async () => {
      const error = Object.assign(new Error("Throttled"), {
        code: "ApplicationThrottled",
        statusCode: 429,
      });
      vi.mocked(withRateLimitRecording).mockImplementationOnce(
        async (context, operation) => {
          try {
            return await operation();
          } catch (operationError) {
            await context.onRateLimitRecorded?.(null, operationError);
            throw operationError;
          }
        },
      );
      const mockProvider = { getMessage: vi.fn().mockRejectedValue(error) };
      vi.mocked(createEmailProvider).mockResolvedValue(mockProvider as any);

      await processHistoryForUser({
        subscriptionId: "sub-123",
        resourceData: mockResourceData as any,
        logger,
      });

      expect(markOutlookRateLimitCatchUp).toHaveBeenCalledWith(
        expect.objectContaining({ emailAccountId: "account-123" }),
      );
    });

    it("handles Outlook access denied errors gracefully without Sentry", async () => {
      const error = Object.assign(
        new Error("Access is denied. Check credentials and try again."),
        {
          code: "ErrorAccessDenied",
        },
      );
      const mockProvider = { getMessage: vi.fn().mockRejectedValue(error) };
      vi.mocked(createEmailProvider).mockResolvedValue(mockProvider as any);

      const result = await processHistoryForUser({
        subscriptionId: "sub-123",
        resourceData: mockResourceData as any,
        logger,
      });

      const jsonResponse = await result.json();
      expect(jsonResponse).toEqual({ ok: true });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("handles Outlook item not found errors gracefully without Sentry", async () => {
      const error = Object.assign(
        new Error("The store ID provided isn't an ID of an item."),
        {
          code: "ErrorItemNotFound",
        },
      );
      const mockProvider = { getMessage: vi.fn().mockRejectedValue(error) };
      vi.mocked(createEmailProvider).mockResolvedValue(mockProvider as any);

      const result = await processHistoryForUser({
        subscriptionId: "sub-123",
        resourceData: mockResourceData as any,
        logger,
      });

      const jsonResponse = await result.json();
      expect(jsonResponse).toEqual({ ok: true });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("handles errors already reported to the user about their AI key without Sentry", async () => {
      const error = new Error("Your prepayment credits are depleted.");
      markAsHandledUserKeyError(error);
      const mockProvider = { getMessage: vi.fn().mockRejectedValue(error) };
      vi.mocked(createEmailProvider).mockResolvedValue(mockProvider as any);

      const result = await processHistoryForUser({
        subscriptionId: "sub-123",
        resourceData: mockResourceData as any,
        logger,
      });

      expect(await result.json()).toEqual({ ok: true });
      expect(captureException).not.toHaveBeenCalled();
    });

    it("captures unknown errors in Sentry", async () => {
      const error = new Error("Something unexpected");
      const mockProvider = { getMessage: vi.fn().mockRejectedValue(error) };
      vi.mocked(createEmailProvider).mockResolvedValue(mockProvider as any);

      const result = await processHistoryForUser({
        subscriptionId: "sub-123",
        resourceData: mockResourceData as any,
        logger,
      });

      const jsonResponse = await result.json();
      expect(jsonResponse).toEqual({ error: true });
      expect(captureException).toHaveBeenCalled();
    });

    it("passes fresh preloaded OAuth tokens to createEmailProvider to avoid a redundant DB read", async () => {
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000);
      const accountWithTokens = {
        ...mockEmailAccount,
        account: {
          provider: "microsoft",
          access_token: "access-tok",
          refresh_token: "refresh-tok",
          expires_at: expiresAt,
        },
      };
      vi.mocked(getWebhookEmailAccount).mockResolvedValue(
        accountWithTokens as any,
      );
      vi.mocked(validateWebhookAccount).mockResolvedValue({
        success: true,
        data: {
          emailAccount: accountWithTokens,
          hasAutomationRules: true,
          hasAiAccess: true,
        },
      } as any);
      vi.mocked(createEmailProvider).mockResolvedValue({
        getMessage: vi.fn().mockResolvedValue(
          getMockParsedMessage({
            id: "message-123",
            labelIds: ["DRAFTS"],
          }),
        ),
      } as any);

      await processHistoryForUser({
        subscriptionId: "sub-123",
        resourceData: mockResourceData as any,
        logger,
      });

      expect(createEmailProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          emailAccountId: "account-123",
          provider: "microsoft",
          tokens: {
            accessToken: "access-tok",
            refreshToken: "refresh-tok",
            expiresAt: expiresAt.getTime(),
          },
        }),
      );
    });

    it("omits preloaded OAuth tokens when expiring soon so refreshed tokens are read from DB", async () => {
      const expiringSoon = new Date(Date.now() + 2 * 60 * 1000);
      const accountWithExpiringTokens = {
        ...mockEmailAccount,
        account: {
          provider: "microsoft",
          access_token: "stale-tok",
          refresh_token: "refresh-tok",
          expires_at: expiringSoon,
        },
      };
      vi.mocked(getWebhookEmailAccount).mockResolvedValue(
        accountWithExpiringTokens as any,
      );
      vi.mocked(validateWebhookAccount).mockResolvedValue({
        success: true,
        data: {
          emailAccount: accountWithExpiringTokens,
          hasAutomationRules: true,
          hasAiAccess: true,
        },
      } as any);
      vi.mocked(createEmailProvider).mockResolvedValue({
        getMessage: vi.fn().mockResolvedValue(
          getMockParsedMessage({
            id: "message-123",
            labelIds: ["DRAFTS"],
          }),
        ),
      } as any);

      await processHistoryForUser({
        subscriptionId: "sub-123",
        resourceData: mockResourceData as any,
        logger,
      });

      const call = vi.mocked(createEmailProvider).mock.calls[0]?.[0];
      expect(call).toBeDefined();
      expect(call).not.toHaveProperty("tokens");
    });
  });
});
