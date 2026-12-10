import uniqBy from "lodash/uniqBy";
import { NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { getGmailClientWithRefresh } from "@/utils/gmail/client";
import { cleanupInvalidTokens } from "@/utils/auth/cleanup-invalid-tokens";
import { GmailLabel } from "@/utils/gmail/label";
import {
  captureException,
  isHandledUserKeyError,
  isInvalidGrantError,
  isKnownApiError,
} from "@/utils/error";
import { isEmailProviderRateLimitError } from "@/utils/email/is-provider-rate-limit-error";
import { classifyEmailAccountProviderIssue } from "@/utils/email/provider-health";
import {
  HistoryEventType,
  type ProcessHistoryOptions,
} from "@/utils/webhook/google/types";
import { processHistoryItem } from "@/utils/webhook/google/process-history-item";
import { getHistory } from "@/utils/gmail/history";
import {
  validateWebhookAccount,
  getWebhookEmailAccount,
  type ValidatedWebhookAccountData,
} from "@/utils/webhook/validate-webhook-account";
import {
  type EmailProviderRateLimitState,
  getEmailProviderRateLimitState,
  withRateLimitRecording,
} from "@/utils/email/rate-limit";
import { createEmailProvider } from "@/utils/email/provider";
import prisma from "@/utils/prisma";
import { getBulkRemovedLabelIds } from "@/utils/rule/record-label-removal-learning";
import {
  clearGmailHistoryCatchUp,
  getGmailHistoryCatchUp,
  markGmailHistoryCatchUp,
} from "@/utils/redis/gmail-history-catch-up";
import type { Logger } from "@/utils/logger";
import type { gmail_v1 } from "@googleapis/gmail";

const MAX_GMAIL_HISTORY_ID_GAP = 3000;
// History skipped while Gmail rate limited the account is mail the user is
// still waiting on, so it gets a wider window than a long-disconnected account.
const MAX_GMAIL_CATCH_UP_HISTORY_ID_GAP = 30_000;
const GMAIL_HISTORY_PAGE_SIZE = 500;

export async function processHistoryForUser(
  decodedData: {
    emailAddress: string;
    historyId: number | string;
  },
  options: {
    startHistoryId?: string;
    preloadedEmailAccount?: ValidatedWebhookAccountData | null;
    preloadedRateLimitState?: EmailProviderRateLimitState | null;
  },
  logger: Logger,
) {
  const { emailAddress } = decodedData;
  const historyId = normalizeHistoryId(decodedData.historyId);
  // All emails in the database are stored in lowercase
  // But it's possible that the email address in the webhook is not
  // So we need to convert it to lowercase
  const email = emailAddress.toLowerCase();

  const emailAccount =
    options.preloadedEmailAccount !== undefined
      ? options.preloadedEmailAccount
      : await getWebhookEmailAccount({ email }, logger);

  // biome-ignore lint/style/noParameterAssign: allowed for logging
  logger = logger.with({ email, emailAccountId: emailAccount?.id });

  const validation = await validateWebhookAccount(emailAccount, logger);

  if (!validation.success) {
    return validation.response;
  }

  const {
    emailAccount: validatedEmailAccount,
    hasAutomationRules,
    hasAiAccess: userHasAiAccess,
  } = validation.data;

  // biome-ignore lint/style/noParameterAssign: allowed for logging
  logger = logger.with({ userId: validatedEmailAccount.userId });

  Sentry.setTag("emailAccountId", validatedEmailAccount.id);
  Sentry.setUser({
    id: validatedEmailAccount.userId,
    email: validatedEmailAccount.email,
  });

  if (
    !validatedEmailAccount.account?.access_token ||
    !validatedEmailAccount.account?.refresh_token
  ) {
    logger.error("Missing tokens after validation");
    return NextResponse.json({ error: true });
  }

  const accountAccessToken = validatedEmailAccount.account.access_token;
  const accountRefreshToken = validatedEmailAccount.account.refresh_token;
  const accountProvider = validatedEmailAccount.account.provider || "google";

  try {
    let activeRateLimit: EmailProviderRateLimitState | null = null;
    if (options.preloadedRateLimitState !== undefined) {
      activeRateLimit = options.preloadedRateLimitState;
    } else {
      try {
        activeRateLimit = await getEmailProviderRateLimitState({
          emailAccountId: validatedEmailAccount.id,
          logger,
        });
      } catch (error) {
        logger.warn("Failed to read provider rate-limit state for webhook", {
          error: error instanceof Error ? error.message : error,
        });
      }
    }

    if (activeRateLimit?.provider === "google") {
      await markGmailHistoryCatchUp(validatedEmailAccount.id, logger);
      logger.warn(
        "Skipping webhook processing due to active Gmail rate limit",
        {
          retryAt: activeRateLimit.retryAt.toISOString(),
          rateLimitSource: activeRateLimit.source,
        },
      );
      return NextResponse.json({ ok: true });
    }

    return await withRateLimitRecording(
      {
        emailAccountId: validatedEmailAccount.id,
        provider: "google",
        logger,
        source: "google/webhook",
        onRateLimitRecorded: async (state, error) => {
          if (
            state ||
            isEmailProviderRateLimitError({ error, provider: "google" })
          ) {
            await markGmailHistoryCatchUp(validatedEmailAccount.id, logger);
          }
        },
      },
      async () => {
        const gmail = await getGmailClientWithRefresh({
          accessToken: accountAccessToken,
          refreshToken: accountRefreshToken,
          expiresAt:
            validatedEmailAccount.account.expires_at?.getTime() || null,
          emailAccountId: validatedEmailAccount.id,
          logger,
        });

        const catchUpToken = await getGmailHistoryCatchUp(
          validatedEmailAccount.id,
          logger,
        );
        const maxHistoryIdGap = catchUpToken
          ? MAX_GMAIL_CATCH_UP_HISTORY_ID_GAP
          : MAX_GMAIL_HISTORY_ID_GAP;

        const historyResult = await fetchGmailHistoryResilient({
          gmail,
          emailAccount: validatedEmailAccount,
          webhookHistoryId: historyId,
          maxHistoryIdGap,
          options,
          logger,
        });

        if (historyResult.status === "expired") {
          await updateLastSyncedHistoryId({
            emailAccountId: validatedEmailAccount.id,
            lastSyncedHistoryId: historyId,
          });
          if (catchUpToken) {
            await clearGmailHistoryCatchUp({
              emailAccountId: validatedEmailAccount.id,
              token: catchUpToken,
              logger,
            });
          }
          return NextResponse.json({ ok: true });
        }

        const historyEntries = historyResult.history;

        if (historyEntries.length > 0) {
          logger.info("Processing history", {
            startHistoryId: historyResult.startHistoryId,
            historyIdGap: historyResult.historyIdGap,
            maxHistoryIdGap,
            skippedHistoryIds: historyResult.skippedHistoryIds,
            pageCount: historyResult.pageCount,
            historyItemCount: historyResult.historyItemCount,
          });

          const provider = await createEmailProvider({
            emailAccountId: validatedEmailAccount.id,
            provider: accountProvider,
            logger,
            gmailClient: gmail,
            rateLimitState: activeRateLimit,
          });

          const completed = await processHistory(
            {
              history: historyEntries,
              spamLearnedThreadIds: new Set<string>(),
              gmail,
              provider,
              accessToken: accountAccessToken,
              hasAutomationRules,
              hasAiAccess: userHasAiAccess,
              rules: validatedEmailAccount.rules,
              emailAccount: {
                ...validatedEmailAccount,
                account: {
                  provider: accountProvider,
                },
              },
            },
            logger,
          );
          // Keep the wider catch-up window so the retry reaches the unprocessed mail.
          if (!completed) return NextResponse.json({ ok: true });
        } else {
          // When we truncate a large gap, Gmail can return an empty recent window.
          // We still need to advance to the webhook historyId so we don't stay
          // permanently behind and keep skipping.
          logger.info("No history", {
            startHistoryId: historyResult.startHistoryId,
            historyIdGap: historyResult.historyIdGap,
            maxHistoryIdGap,
            skippedHistoryIds: historyResult.skippedHistoryIds,
            pageCount: historyResult.pageCount,
          });

          // important to save this or we can get into a loop with never receiving history
          await updateLastSyncedHistoryId({
            emailAccountId: validatedEmailAccount.id,
            lastSyncedHistoryId: historyId,
          });
        }

        if (catchUpToken) {
          await clearGmailHistoryCatchUp({
            emailAccountId: validatedEmailAccount.id,
            token: catchUpToken,
            logger,
          });
        }

        return NextResponse.json({ ok: true });
      },
    );
  } catch (error) {
    if (isInvalidGrantError(error)) {
      logger.warn("Invalid grant", { email });
      await cleanupInvalidTokens({
        emailAccountId: validatedEmailAccount.id,
        reason: "invalid_grant",
        // Client creation can rotate the access token while retaining this grant.
        failedRefreshToken: accountRefreshToken,
        logger,
      }).catch((cleanupError) =>
        logger.error("Failed to clean up webhook authentication failure", {
          cleanupError,
        }),
      );
      return NextResponse.json({ ok: true });
    }

    captureException(error, { userEmail: email, extra: { decodedData } });
    logger.error("Error processing webhook", {
      error:
        error instanceof Error
          ? {
              message: error.message,
              stack: error.stack,
              name: error.name,
            }
          : error,
    });
    // returning 200 here, as otherwise PubSub will call the webhook over and over
    return NextResponse.json({ error: true });
  }
}

async function processHistory(
  options: ProcessHistoryOptions,
  logger: Logger,
): Promise<boolean> {
  const { history, emailAccount } = options;
  const { email: userEmail, id: emailAccountId } = emailAccount;

  if (!history?.length) return true;

  // Gmail splits one user action across many history records, so count
  // removals over the whole batch rather than per record.
  const bulkRemovedLabelIds = getBulkRemovedLabelIds(
    history.flatMap((h) => h.labelsRemoved || []),
  );

  let lastWrittenHistoryId: string | null | undefined;

  for (const h of history) {
    const historyMessages = [
      ...(h.messagesAdded || []),
      ...(h.labelsAdded || []),
      ...(h.labelsRemoved || []),
    ];

    if (!historyMessages.length) continue;

    const allEvents = [
      ...(h.messagesAdded || [])
        .filter((m) => {
          const isRelevant = isInboxOrSentMessage(m);
          if (!isRelevant) {
            logger.info("Skipping message not in inbox or sent", {
              messageId: m.message?.id,
              labelIds: m.message?.labelIds,
            });
          }
          return isRelevant;
        })
        .map((m) => ({ type: HistoryEventType.MESSAGE_ADDED, item: m })),
      ...(h.labelsAdded || []).map((m) => ({
        type: HistoryEventType.LABEL_ADDED,
        item: m,
      })),
      ...(h.labelsRemoved || []).map((m) => ({
        type: HistoryEventType.LABEL_REMOVED,
        item: m,
        bulkRemovedLabelIds,
      })),
    ];

    const uniqueEvents = uniqBy(
      allEvents,
      (e) => `${e.type}:${e.item.message?.id}`,
    );

    for (const event of uniqueEvents) {
      const log = logger.with({
        messageId: event.item.message?.id,
        threadId: event.item.message?.threadId,
      });

      try {
        await processHistoryItem(event, options, log);
      } catch (error) {
        // Stop before the cursor passes mail Gmail refused to serve, so the
        // catch-up after the rate limit picks it up again.
        if (isEmailProviderRateLimitError({ error, provider: "google" })) {
          throw error;
        }
        // Every remaining item would fail the same way once the account needs
        // reconnecting or was deleted mid-run, so stop instead of failing each.
        const providerIssue = classifyEmailAccountProviderIssue({
          error,
          provider: "google",
        });
        if (providerIssue) {
          logger.warn("Stopping history processing: account unavailable", {
            reason: providerIssue.reason,
          });
          return false;
        }
        captureException(error, {
          userEmail,
          extra: { messageId: event.item.message?.id },
        });
        if (isKnownApiError(error) || isHandledUserKeyError(error)) {
          logger.warn("Error processing history item", { error });
        } else {
          logger.error("Error processing history item", { error });
        }
      }
    }

    // A catch-up can outlast the function timeout, so keep the progress made.
    await updateLastSyncedHistoryId({
      emailAccountId,
      lastSyncedHistoryId: h.id,
    });
    lastWrittenHistoryId = h.id;
  }

  const lastSyncedHistoryId = history[history.length - 1].id;

  if (lastSyncedHistoryId && lastSyncedHistoryId !== lastWrittenHistoryId) {
    await updateLastSyncedHistoryId({
      emailAccountId,
      lastSyncedHistoryId,
    });
  }

  return true;
}

/**
 * Updates lastSyncedHistoryId using a monotonic/conditional update to prevent
 * race conditions where concurrent webhook processors might regress the pointer.
 * Only updates if the new value is greater than the current value.
 */
async function updateLastSyncedHistoryId({
  emailAccountId,
  lastSyncedHistoryId,
}: {
  emailAccountId: string;
  lastSyncedHistoryId?: string | null;
}) {
  if (!lastSyncedHistoryId) return;

  // Use conditional update: only set if new value > current value (or current is null)
  // This prevents race conditions where slower webhook processors with older
  // history IDs could overwrite progress from faster processors with newer IDs
  await prisma.$executeRaw`
    UPDATE "EmailAccount"
    SET "lastSyncedHistoryId" = ${lastSyncedHistoryId}, "updatedAt" = NOW()
    WHERE id = ${emailAccountId}
    AND (
      "lastSyncedHistoryId" IS NULL
      OR CAST("lastSyncedHistoryId" AS NUMERIC) < CAST(${lastSyncedHistoryId} AS NUMERIC)
    )
  `;
}

const isInboxOrSentMessage = (message: {
  message?: { labelIds?: string[] | null };
}) => {
  const labels = message.message?.labelIds;

  if (!labels) return false;

  if (labels.includes(GmailLabel.INBOX) && !labels.includes(GmailLabel.DRAFT))
    return true;

  if (labels.includes(GmailLabel.SENT)) return true;

  return false;
};

function isHistoryIdExpiredError(error: unknown): boolean {
  // biome-ignore lint/suspicious/noExplicitAny: existing loose external shape
  const err = error as any;
  const statusCode =
    err.response?.data?.error?.code ??
    err.response?.status ??
    err.status ??
    err.code;

  return statusCode === 404;
}

/**
 * Fetches history from Gmail with resilience:
 * 1. Limits how far back we go to avoid processing massive gaps (e.g. if a user is disconnected for months).
 * 2. Handles expired history IDs (404s) by resetting the sync point.
 */
async function fetchGmailHistoryResilient({
  gmail,
  emailAccount,
  webhookHistoryId,
  maxHistoryIdGap,
  options,
  logger,
}: {
  gmail: gmail_v1.Gmail;
  emailAccount: ValidatedWebhookAccountData;
  webhookHistoryId: string;
  maxHistoryIdGap: number;
  options: { startHistoryId?: string };
  logger: Logger;
}): Promise<
  | {
      status: "success";
      startHistoryId: string;
      history: gmail_v1.Schema$History[];
      historyIdGap: number;
      skippedHistoryIds: number;
      pageCount: number;
      historyItemCount: number;
    }
  | { status: "expired" }
> {
  const lastSyncedHistoryId = normalizeHistoryId(
    emailAccount?.lastSyncedHistoryId || "0",
  );
  const lastSyncedHistoryIdBig = BigInt(lastSyncedHistoryId);
  const webhookHistoryIdBig = BigInt(webhookHistoryId);
  const maxGap = BigInt(maxHistoryIdGap);

  const historyIdGap = boundedHistoryCount(
    maxBigInt(BigInt(0), webhookHistoryIdBig - lastSyncedHistoryIdBig),
  );

  // History IDs are not item counts, so keep this window large enough for normal
  // active-account bursts while still bounding old/disconnected-account catch-up.
  const startHistoryIdBig = maxBigInt(
    lastSyncedHistoryIdBig,
    webhookHistoryIdBig - maxGap,
  );
  const startHistoryId = options?.startHistoryId
    ? normalizeHistoryId(options.startHistoryId)
    : startHistoryIdBig.toString();
  const skippedHistoryIds = options?.startHistoryId
    ? 0
    : boundedHistoryCount(
        maxBigInt(BigInt(0), startHistoryIdBig - lastSyncedHistoryIdBig),
      );

  // Log if we are intentionally skipping Gmail history IDs to keep the system stable.
  if (skippedHistoryIds > 0) {
    logger.warn("Skipping Gmail history IDs due to large gap", {
      lastSyncedHistoryId,
      webhookHistoryId,
      historyIdGap,
      maxHistoryIdGap,
      effectiveStartHistoryId: startHistoryId,
      skippedHistoryIds,
    });
  }

  logger.info("Listing history", {
    startHistoryId,
    lastSyncedHistoryId: emailAccount?.lastSyncedHistoryId,
    gmailHistoryId: startHistoryId,
    webhookHistoryId,
    historyIdGap,
    maxHistoryIdGap,
    skippedHistoryIds,
  });

  try {
    const historyEntries: gmail_v1.Schema$History[] = [];
    let pageToken: string | undefined;
    let pageCount = 0;

    do {
      const data = await getHistory(
        gmail,
        {
          startHistoryId,
          historyTypes: ["messageAdded", "labelAdded", "labelRemoved"],
          maxResults: GMAIL_HISTORY_PAGE_SIZE,
          pageToken,
        },
        logger,
      );

      const pageHistory = data.history ?? [];
      historyEntries.push(...pageHistory);
      pageCount += 1;
      pageToken = data.nextPageToken || undefined;

      logger.info("Fetched Gmail history page", {
        startHistoryId,
        pageCount,
        pageHistoryItemCount: pageHistory.length,
        accumulatedHistoryItemCount: historyEntries.length,
        hasNextPage: !!pageToken,
      });
    } while (pageToken);

    return {
      status: "success",
      history: historyEntries,
      startHistoryId,
      historyIdGap,
      skippedHistoryIds,
      pageCount,
      historyItemCount: historyEntries.length,
    };
  } catch (error) {
    // Gmail history IDs are typically valid for ~1 week. If older, Gmail returns a 404.
    // In this case, we reset the sync point to the current history ID.
    if (isHistoryIdExpiredError(error)) {
      logger.warn("HistoryId expired, resetting to current", {
        expiredHistoryId: startHistoryId,
        newHistoryId: webhookHistoryId,
      });
      return { status: "expired" };
    }
    throw error;
  }
}

function normalizeHistoryId(historyId: number | string) {
  const normalized =
    typeof historyId === "number" ? historyId.toString() : historyId.trim();
  if (!/^\d+$/.test(normalized)) throw new Error("Invalid historyId");
  return normalized;
}

function maxBigInt(a: bigint, b: bigint) {
  return a > b ? a : b;
}

function boundedHistoryCount(value: bigint) {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER;
  return Number(value);
}
