import { describe, it, expect, vi, beforeEach } from "vitest";
import { processHistoryForUser } from "./process-history";
import { cleanupInvalidTokens } from "@/utils/auth/cleanup-invalid-tokens";
import { getHistory } from "@/utils/gmail/history";
import {
  getWebhookEmailAccount,
  validateWebhookAccount,
} from "@/utils/webhook/validate-webhook-account";
import prisma from "@/utils/prisma";
import { getEmailProviderRateLimitState } from "@/utils/email/rate-limit";
import { createTestLogger, getEmailAccount } from "@/__tests__/helpers";
import { processHistoryItem } from "@/utils/webhook/google/process-history-item";
import {
  clearGmailHistoryCatchUp,
  getGmailHistoryCatchUp,
  markGmailHistoryCatchUp,
} from "@/utils/redis/gmail-history-catch-up";
import { handleLabelRemovedEvent } from "@/utils/webhook/google/process-label-removed-event";
import { saveLearnedPattern } from "@/utils/rule/learned-patterns";
import { saveClassificationFeedback } from "@/utils/rule/classification-feedback";
import { SystemType } from "@/generated/prisma/enums";
import type { EmailProvider } from "@/utils/email/types";
import { captureException, SafeError } from "@/utils/error";

const logger = createTestLogger();

vi.mock("@/utils/gmail/client", () => ({
  getGmailClientWithRefresh: vi.fn().mockResolvedValue({}),
}));

vi.mock("@/utils/gmail/history", () => ({
  getHistory: vi.fn(),
}));

vi.mock("@/utils/webhook/validate-webhook-account", () => ({
  getWebhookEmailAccount: vi.fn(),
  validateWebhookAccount: vi.fn(),
}));

vi.mock("@/utils/prisma", () => ({
  default: {
    emailAccount: {
      update: vi.fn().mockResolvedValue({}),
    },
    $executeRaw: vi.fn().mockResolvedValue(1),
    classificationFeedback: { count: vi.fn().mockResolvedValue(0) },
    executedRule: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

vi.mock("@/utils/error", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/error")>()),
  captureException: vi.fn(),
}));

vi.mock("@/utils/auth/cleanup-invalid-tokens", () => ({
  cleanupInvalidTokens: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/email/rate-limit", () => ({
  assertProviderNotRateLimited: vi.fn().mockResolvedValue(undefined),
  getEmailProviderRateLimitState: vi.fn().mockResolvedValue(null),
  withRateLimitRecording: vi.fn(async (context, operation) => {
    try {
      return await operation();
    } catch (error) {
      await context.onRateLimitRecorded?.(null, error);
      throw error;
    }
  }),
}));

vi.mock("@/utils/redis/gmail-history-catch-up", () => ({
  markGmailHistoryCatchUp: vi.fn().mockResolvedValue(undefined),
  getGmailHistoryCatchUp: vi.fn().mockResolvedValue(null),
  clearGmailHistoryCatchUp: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/webhook/google/process-history-item", () => ({
  processHistoryItem: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/rule/learned-patterns", () => ({
  saveLearnedPattern: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/rule/classification-feedback", () => ({
  saveClassificationFeedback: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/webhook/google/fetch-sender-from-message", () => ({
  fetchSenderFromMessage: vi.fn().mockResolvedValue("sender@example.com"),
}));

describe("processHistoryForUser - 404 Handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(processHistoryItem).mockResolvedValue(undefined);
    vi.mocked(prisma.classificationFeedback.count).mockResolvedValue(0);
    vi.mocked(getEmailProviderRateLimitState).mockResolvedValue(null);
  });

  it("should reset lastSyncedHistoryId when Gmail returns 404 (expired historyId)", async () => {
    const email = "user@test.com";
    const historyId = 2000;
    const emailAccount = {
      id: "account-123",
      email,
      lastSyncedHistoryId: "1000",
    };

    vi.mocked(getWebhookEmailAccount).mockResolvedValue(emailAccount as any);
    vi.mocked(validateWebhookAccount).mockResolvedValue({
      success: true,
      data: {
        emailAccount: {
          ...emailAccount,
          account: {
            access_token: "token",
            refresh_token: "refresh",
            expires_at: new Date(Date.now() + 3_600_000),
          },
          rules: [],
        },
        hasAutomationRules: false,
        hasAiAccess: false,
      },
    } as any);

    // Simulate Gmail 404 error
    const error404 = new Error("Requested entity was not found");
    (error404 as any).status = 404;
    vi.mocked(getHistory).mockRejectedValue(error404);

    const result = await processHistoryForUser(
      { emailAddress: email, historyId },
      {},
      logger,
    );

    const jsonResponse = await (result as any).json();
    expect(jsonResponse).toEqual({ ok: true });

    // Verify lastSyncedHistoryId was updated to the current historyId via conditional update
    expect(prisma.$executeRaw).toHaveBeenCalled();
  });

  it("preserves the catch-up token when a stale 404 webhook does not advance the cursor", async () => {
    const email = "user@test.com";
    const emailAccount = {
      id: "account-123",
      email,
      lastSyncedHistoryId: "1000",
    };

    vi.mocked(getWebhookEmailAccount).mockResolvedValue(emailAccount as any);
    vi.mocked(validateWebhookAccount).mockResolvedValue({
      success: true,
      data: {
        emailAccount: {
          ...emailAccount,
          account: {
            access_token: "token",
            refresh_token: "refresh",
            expires_at: new Date(Date.now() + 3_600_000),
          },
          rules: [],
        },
        hasAutomationRules: false,
        hasAiAccess: false,
      },
    } as any);
    vi.mocked(getGmailHistoryCatchUp).mockResolvedValueOnce("catch-up-token");
    vi.mocked(prisma.$executeRaw).mockResolvedValueOnce(0);

    const error404 = new Error("Requested entity was not found");
    (error404 as any).status = 404;
    vi.mocked(getHistory).mockRejectedValueOnce(error404);

    const result = await processHistoryForUser(
      { emailAddress: email, historyId: 1000 },
      {},
      logger,
    );

    expect(await (result as any).json()).toEqual({ ok: true });
    expect(clearGmailHistoryCatchUp).not.toHaveBeenCalled();
  });

  it("processes Gmail history", async () => {
    const email = "user@test.com";
    const emailAccount = {
      id: "account-123",
      email,
      lastSyncedHistoryId: "1000",
    };
    vi.mocked(getWebhookEmailAccount).mockResolvedValue(emailAccount as any);
    vi.mocked(validateWebhookAccount).mockResolvedValue({
      success: true,
      data: {
        emailAccount: {
          ...emailAccount,
          account: {
            access_token: "token",
            refresh_token: "refresh",
            expires_at: new Date(Date.now() + 3_600_000),
          },
          rules: [],
        },
        hasAutomationRules: false,
        hasAiAccess: false,
      },
    } as any);
    vi.mocked(getHistory).mockResolvedValue({
      history: [
        {
          id: "1500",
          messagesAdded: [
            {
              message: { id: "m1", threadId: "t1", labelIds: ["INBOX"] },
            },
          ],
        },
      ],
    } as any);

    const result = await processHistoryForUser(
      { emailAddress: email, historyId: 1500 },
      {},
      logger,
    );

    expect(await (result as any).json()).toEqual({ ok: true });
  });

  it("records bulk cleanup feedback across webhooks without learning sender exclusions", async () => {
    const emailAccount = getEmailAccount({
      id: "account-bulk",
      email: "user@example.com",
      lastSyncedHistoryId: "1000",
    });
    vi.mocked(getWebhookEmailAccount).mockResolvedValue(emailAccount as any);
    vi.mocked(validateWebhookAccount).mockResolvedValue({
      success: true,
      data: {
        emailAccount: {
          ...emailAccount,
          account: {
            access_token: "test-token",
            refresh_token: "test-refresh",
          },
          rules: [],
        },
        hasAutomationRules: true,
        hasAiAccess: true,
      },
    } as any);
    vi.mocked(prisma.executedRule.findMany).mockResolvedValue([
      {
        status: "APPLIED",
        rule: {
          id: "rule-newsletter",
          systemType: SystemType.NEWSLETTER,
          actions: [],
        },
        actionItems: [
          { labelId: "label-newsletter", label: null, executionStatus: null },
        ],
      },
    ] as any);

    let feedbackCount = 0;
    vi.mocked(saveClassificationFeedback).mockImplementation(async () => {
      feedbackCount += 1;
    });
    vi.mocked(prisma.classificationFeedback.count).mockImplementation(
      async () => feedbackCount,
    );
    vi.mocked(processHistoryItem).mockImplementation(async (event) => {
      await handleLabelRemovedEvent(
        event.item,
        {
          emailAccount,
          provider: {} as EmailProvider,
          bulkRemovedLabelIds: event.bulkRemovedLabelIds,
        },
        logger,
      );
    });

    let messageNumber = 0;
    for (const batchSize of [12, 2, 1]) {
      const history = Array.from({ length: batchSize }, () => {
        messageNumber += 1;
        return {
          id: String(1000 + messageNumber),
          labelsRemoved: [
            {
              message: {
                id: `message-${messageNumber}`,
                threadId: `thread-${messageNumber}`,
              },
              labelIds: ["label-newsletter"],
            },
          ],
        };
      });
      vi.mocked(getHistory).mockResolvedValue({ history });

      const response = await processHistoryForUser(
        { emailAddress: emailAccount.email, historyId: 1000 + messageNumber },
        {},
        logger,
      );
      expect(await response.json()).toEqual({ ok: true });
    }

    expect(saveClassificationFeedback).toHaveBeenCalledTimes(15);
    expect(saveLearnedPattern).not.toHaveBeenCalled();
  });

  it("should skip webhook history calls while account is in rate-limit mode", async () => {
    const email = "user@test.com";
    const historyId = 2000;
    const emailAccount = {
      id: "account-123",
      email,
      lastSyncedHistoryId: "1000",
    };

    vi.mocked(getWebhookEmailAccount).mockResolvedValue(emailAccount as any);
    vi.mocked(validateWebhookAccount).mockResolvedValue({
      success: true,
      data: {
        emailAccount: {
          ...emailAccount,
          account: {
            access_token: "token",
            refresh_token: "refresh",
            expires_at: new Date(Date.now() + 3_600_000),
          },
          rules: [],
        },
        hasAutomationRules: false,
        hasAiAccess: false,
      },
    } as any);
    vi.mocked(getEmailProviderRateLimitState).mockResolvedValue({
      provider: "google",
      retryAt: new Date(Date.now() + 60_000),
      source: "test",
    });

    const result = await processHistoryForUser(
      { emailAddress: email, historyId },
      {},
      logger,
    );

    const jsonResponse = await (result as any).json();
    expect(jsonResponse).toEqual({ ok: true });
    expect(getHistory).not.toHaveBeenCalled();
    expect(markGmailHistoryCatchUp).toHaveBeenCalledWith(
      "account-123",
      expect.anything(),
    );
  });

  it("should continue processing when rate-limit state lookup fails", async () => {
    const email = "user@test.com";
    const historyId = 2000;
    const emailAccount = {
      id: "account-123",
      email,
      lastSyncedHistoryId: "1000",
    };

    vi.mocked(getWebhookEmailAccount).mockResolvedValue(emailAccount as any);
    vi.mocked(validateWebhookAccount).mockResolvedValue({
      success: true,
      data: {
        emailAccount: {
          ...emailAccount,
          account: {
            access_token: "token",
            refresh_token: "refresh",
            expires_at: new Date(Date.now() + 3_600_000),
          },
          rules: [],
        },
        hasAutomationRules: false,
        hasAiAccess: false,
      },
    } as any);
    vi.mocked(getEmailProviderRateLimitState).mockRejectedValueOnce(
      new Error("redis unavailable"),
    );
    vi.mocked(getHistory).mockResolvedValue({ history: [] });

    const result = await processHistoryForUser(
      { emailAddress: email, historyId },
      {},
      logger,
    );

    const jsonResponse = await (result as any).json();
    expect(jsonResponse).toEqual({ ok: true });
    expect(getHistory).toHaveBeenCalled();
  });

  it("does not truncate moderate history ID gaps", async () => {
    const email = "user@test.com";
    const historyId = 1819;
    const emailAccount = {
      id: "account-123",
      email,
      lastSyncedHistoryId: "1000",
    };

    vi.mocked(getWebhookEmailAccount).mockResolvedValue(emailAccount as any);
    vi.mocked(validateWebhookAccount).mockResolvedValue({
      success: true,
      data: {
        emailAccount: {
          ...emailAccount,
          account: {
            access_token: "token",
            refresh_token: "refresh",
            expires_at: new Date(Date.now() + 3_600_000),
          },
          rules: [],
        },
        hasAutomationRules: false,
        hasAiAccess: false,
      },
    } as any);

    vi.mocked(getHistory).mockResolvedValue({ history: [] });

    await processHistoryForUser({ emailAddress: email, historyId }, {}, logger);

    expect(getHistory).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ startHistoryId: "1000" }),
      expect.any(Object),
    );
  });

  it("advances cursor when large-gap history is truncated", async () => {
    const email = "user@test.com";
    const historyId = 5000;
    const emailAccount = {
      id: "account-123",
      email,
      lastSyncedHistoryId: "1000",
    };

    vi.mocked(getWebhookEmailAccount).mockResolvedValue(emailAccount as any);
    vi.mocked(validateWebhookAccount).mockResolvedValue({
      success: true,
      data: {
        emailAccount: {
          ...emailAccount,
          account: {
            access_token: "token",
            refresh_token: "refresh",
            expires_at: new Date(Date.now() + 3_600_000),
          },
          rules: [],
        },
        hasAutomationRules: false,
        hasAiAccess: false,
      },
    } as any);

    vi.mocked(getHistory).mockResolvedValue({ history: [] });

    await processHistoryForUser({ emailAddress: email, historyId }, {}, logger);

    expect(getHistory).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ startHistoryId: "2000" }),
      expect.any(Object),
    );
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("catches up on history skipped during a Gmail rate limit", async () => {
    const email = "user@test.com";
    const historyId = 5000;
    const emailAccount = {
      id: "account-123",
      email,
      lastSyncedHistoryId: "1000",
    };

    vi.mocked(getWebhookEmailAccount).mockResolvedValue(emailAccount as any);
    vi.mocked(validateWebhookAccount).mockResolvedValue({
      success: true,
      data: {
        emailAccount: {
          ...emailAccount,
          account: {
            access_token: "token",
            refresh_token: "refresh",
            expires_at: new Date(Date.now() + 3_600_000),
          },
          rules: [],
        },
        hasAutomationRules: false,
        hasAiAccess: false,
      },
    } as any);
    vi.mocked(getGmailHistoryCatchUp).mockResolvedValueOnce("catch-up-token");
    vi.mocked(getHistory).mockResolvedValue({
      history: [{ id: "4900", messagesAdded: [] }],
    });

    await processHistoryForUser({ emailAddress: email, historyId }, {}, logger);

    expect(getHistory).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ startHistoryId: "1000" }),
      expect.any(Object),
    );
    expect(clearGmailHistoryCatchUp).toHaveBeenCalledWith({
      emailAccountId: "account-123",
      token: "catch-up-token",
      logger: expect.anything(),
    });
  });

  it("keeps the cursor before history that Gmail rate limited", async () => {
    const email = "user@test.com";
    const emailAccount = {
      id: "account-123",
      email,
      lastSyncedHistoryId: "1000",
    };

    vi.mocked(getWebhookEmailAccount).mockResolvedValue(emailAccount as any);
    vi.mocked(validateWebhookAccount).mockResolvedValue({
      success: true,
      data: {
        emailAccount: {
          ...emailAccount,
          account: {
            access_token: "token",
            refresh_token: "refresh",
            expires_at: new Date(Date.now() + 3_600_000),
          },
          rules: [],
        },
        hasAutomationRules: false,
        hasAiAccess: false,
      },
    } as any);
    vi.mocked(getGmailHistoryCatchUp).mockResolvedValueOnce("catch-up-token");
    vi.mocked(getHistory).mockResolvedValue({
      history: [
        {
          id: "1100",
          messagesAdded: [
            { message: { id: "m1", threadId: "t1", labelIds: ["INBOX"] } },
          ],
        },
        {
          id: "1200",
          messagesAdded: [
            { message: { id: "m2", threadId: "t2", labelIds: ["INBOX"] } },
          ],
        },
      ],
    } as any);
    vi.mocked(processHistoryItem)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(
        new Error(
          "User-rate limit exceeded.  Retry after 2026-01-01T00:00:00Z",
        ),
      );

    await processHistoryForUser(
      { emailAddress: email, historyId: 1200 },
      {},
      logger,
    );

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(vi.mocked(prisma.$executeRaw).mock.calls[0]).toContain("1100");
    expect(clearGmailHistoryCatchUp).not.toHaveBeenCalled();
    expect(markGmailHistoryCatchUp).toHaveBeenCalledWith(
      "account-123",
      expect.anything(),
    );
  });

  it("uses BigInt math for large Gmail history IDs", async () => {
    const email = "user@test.com";
    const historyId = "90071992547409934000";
    const emailAccount = {
      id: "account-123",
      email,
      lastSyncedHistoryId: "90071992547409930000",
    };

    vi.mocked(getWebhookEmailAccount).mockResolvedValue(emailAccount as any);
    vi.mocked(validateWebhookAccount).mockResolvedValue({
      success: true,
      data: {
        emailAccount: {
          ...emailAccount,
          account: {
            access_token: "token",
            refresh_token: "refresh",
            expires_at: new Date(Date.now() + 3_600_000),
          },
          rules: [],
        },
        hasAutomationRules: false,
        hasAiAccess: false,
      },
    } as any);

    vi.mocked(getHistory).mockResolvedValue({ history: [] });

    await processHistoryForUser({ emailAddress: email, historyId }, {}, logger);

    expect(getHistory).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ startHistoryId: "90071992547409931000" }),
      expect.any(Object),
    );
  });

  it("fetches all Gmail history pages before processing catch-up", async () => {
    const email = "user@test.com";
    const historyId = 2000;
    const emailAccount = {
      id: "account-123",
      email,
      lastSyncedHistoryId: "1000",
    };

    vi.mocked(getWebhookEmailAccount).mockResolvedValue(emailAccount as any);
    vi.mocked(validateWebhookAccount).mockResolvedValue({
      success: true,
      data: {
        emailAccount: {
          ...emailAccount,
          account: {
            access_token: "token",
            refresh_token: "refresh",
            expires_at: new Date(Date.now() + 3_600_000),
          },
          rules: [],
        },
        hasAutomationRules: false,
        hasAiAccess: false,
      },
    } as any);

    vi.mocked(getHistory)
      .mockResolvedValueOnce({
        history: [{ id: "1100", messagesAdded: [] }],
        nextPageToken: "page-2",
      })
      .mockResolvedValueOnce({
        history: [{ id: "1200", messagesAdded: [] }],
      });

    await processHistoryForUser({ emailAddress: email, historyId }, {}, logger);

    expect(getHistory).toHaveBeenCalledTimes(2);
    expect(getHistory).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.objectContaining({
        startHistoryId: "1000",
        maxResults: 500,
        pageToken: undefined,
      }),
      expect.any(Object),
    );
    expect(getHistory).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({
        startHistoryId: "1000",
        maxResults: 500,
        pageToken: "page-2",
      }),
      expect.any(Object),
    );
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });
});

describe("processHistoryForUser - authentication failures", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getEmailProviderRateLimitState).mockResolvedValue(null);
    vi.mocked(cleanupInvalidTokens).mockResolvedValue(undefined);
    vi.mocked(validateWebhookAccount).mockResolvedValue({
      success: true,
      data: {
        emailAccount: {
          id: "account-123",
          email: "user@example.com",
          userId: "user-123",
          lastSyncedHistoryId: "1000",
          account: {
            access_token: "original-access-token",
            refresh_token: "failed-refresh-token",
            expires_at: new Date(Date.now() + 3_600_000),
          },
          rules: [],
        },
        hasAutomationRules: false,
        hasAiAccess: false,
      },
    } as any);
  });

  it.each([
    "invalid_grant",
    "Token refresh failed: invalid_grant",
  ])("cleans up the failed grant before acknowledging %s from a Gmail API call", async (message) => {
    vi.mocked(getHistory).mockRejectedValueOnce(new Error(message));

    const response = await processHistoryForUser(
      { emailAddress: "user@example.com", historyId: 2000 },
      {},
      logger,
    );

    expect(cleanupInvalidTokens).toHaveBeenCalledExactlyOnceWith({
      emailAccountId: "account-123",
      reason: "invalid_grant",
      // Access tokens can rotate during client creation without changing the grant.
      failedRefreshToken: "failed-refresh-token",
      logger: expect.any(Object),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it("acknowledges invalid grants even if cleanup fails", async () => {
    vi.mocked(getHistory).mockRejectedValueOnce(new Error("invalid_grant"));
    vi.mocked(cleanupInvalidTokens).mockRejectedValueOnce(
      new Error("Database unavailable"),
    );

    const response = await processHistoryForUser(
      { emailAddress: "user@example.com", historyId: 2000 },
      {},
      logger,
    );

    expect(cleanupInvalidTokens).toHaveBeenCalledOnce();
    expect(await response.json()).toEqual({ ok: true });
  });

  it.each([
    new SafeError("No refresh token"),
    new Error("invalid_grant"),
  ])("stops processing the remaining history once the account loses its credentials (%s)", async (error) => {
    vi.mocked(getGmailHistoryCatchUp).mockResolvedValueOnce("catch-up-token");
    vi.mocked(getHistory).mockResolvedValueOnce({
      history: [1100, 1200, 1300].map((id) => ({
        id: String(id),
        messagesAdded: [
          {
            message: { id: `m${id}`, threadId: `t${id}`, labelIds: ["INBOX"] },
          },
        ],
      })),
    } as any);
    vi.mocked(processHistoryItem).mockRejectedValue(error);

    const response = await processHistoryForUser(
      { emailAddress: "user@example.com", historyId: 1300 },
      {},
      logger,
    );

    expect(processHistoryItem).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(clearGmailHistoryCatchUp).not.toHaveBeenCalled();
    expect(await response.json()).toEqual({ ok: true });
  });

  it("does not disconnect accounts for transient Gmail API failures", async () => {
    vi.mocked(getHistory).mockRejectedValueOnce(
      new Error("Service unavailable"),
    );

    await processHistoryForUser(
      { emailAddress: "user@example.com", historyId: 2000 },
      {},
      logger,
    );

    expect(cleanupInvalidTokens).not.toHaveBeenCalled();
  });

  it("reuses one provider across history items and avoids trailing cursor rewrite", async () => {
    vi.mocked(processHistoryItem).mockResolvedValue(undefined);
    vi.mocked(getHistory).mockResolvedValueOnce({
      history: [
        {
          id: "1100",
          messagesAdded: [
            { message: { id: "m1", threadId: "t1", labelIds: ["INBOX"] } },
          ],
        },
        {
          id: "1200",
          messagesAdded: [
            { message: { id: "m2", threadId: "t2", labelIds: ["INBOX"] } },
          ],
        },
      ],
    } as any);

    await processHistoryForUser(
      { emailAddress: "user@example.com", historyId: 1200 },
      {},
      logger,
    );

    expect(getEmailProviderRateLimitState).toHaveBeenCalledTimes(1);
    expect(processHistoryItem).toHaveBeenCalledTimes(2);
    const firstProvider =
      vi.mocked(processHistoryItem).mock.calls[0]?.[1].provider;
    const secondProvider =
      vi.mocked(processHistoryItem).mock.calls[1]?.[1].provider;
    expect(firstProvider).toBeDefined();
    expect(secondProvider).toBe(firstProvider);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
  });
});
