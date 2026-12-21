import { after, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import {
  captureException,
  checkCommonErrors,
  isHandledUserKeyError,
  isInvalidGrantError,
} from "@/utils/error";
import { createEmailProvider } from "@/utils/email/provider";
import type { OutlookResourceData } from "@/utils/webhook/outlook/types";
import { processHistoryItem } from "@/utils/webhook/process-history-item";
import { withMessageProcessingLock } from "@/utils/redis/message-processing";
import {
  validateWebhookAccount,
  getWebhookEmailAccount,
} from "@/utils/webhook/validate-webhook-account";
import type { Logger } from "@/utils/logger";
import { logErrorWithDedupe } from "@/utils/log-error-with-dedupe";
import { learnFromOutlookLabelRemoval } from "@/utils/webhook/outlook/learn-label-removal";
import prisma from "@/utils/prisma";
import { runWithBackgroundLoggerFlush } from "@/utils/logger-flush";
import { withRateLimitRecording } from "@/utils/email/rate-limit";
import { isEmailProviderRateLimitError } from "@/utils/email/is-provider-rate-limit-error";
import { markOutlookRateLimitCatchUp } from "@/utils/redis/outlook-rate-limit-catch-up";
export async function processHistoryForUser({
  preloadedEmailAccount,
  subscriptionId,
  emailAddress,
  resourceData,
  isNewMessage = false,
  logger,
}: {
  preloadedEmailAccount?: Awaited<
    ReturnType<typeof getWebhookEmailAccount>
  > | null;
  subscriptionId?: string;
  emailAddress?: string;
  resourceData: OutlookResourceData;
  isNewMessage?: boolean;
  logger: Logger;
}) {
  let emailAccount = preloadedEmailAccount ?? null;

  if (preloadedEmailAccount === undefined && subscriptionId) {
    emailAccount = await getWebhookEmailAccount(
      {
        watchEmailsSubscriptionId: subscriptionId,
      },
      logger,
    );
  }

  if (!emailAccount && emailAddress) {
    emailAccount = await getWebhookEmailAccount(
      {
        email: emailAddress.toLowerCase(),
      },
      logger,
    );
  }

  logger = logger.with({
    emailAddress,
    email: emailAccount?.email,
    emailAccountId: emailAccount?.id,
    subscriptionId,
  });

  const validation = await validateWebhookAccount(emailAccount, logger);

  if (!validation.success) {
    // Validation function already logs the specific reason for failure
    return validation.response;
  }

  const {
    emailAccount: validatedEmailAccount,
    hasAutomationRules,
    hasAiAccess: userHasAiAccess,
    notifyOnly,
  } = validation.data;

  Sentry.setTag("emailAccountId", validatedEmailAccount.id);
  Sentry.setUser({
    id: validatedEmailAccount.userId,
    email: validatedEmailAccount.email,
  });

  const accountProvider =
    validatedEmailAccount.account?.provider || "microsoft";

  const account = validatedEmailAccount.account;
  const expiresAtMs = account?.expires_at?.getTime() ?? null;
  // Only forward preloaded tokens when they are outside Outlook's 10-minute
  // refresh window so a batch-cached account never reuses a stale rotated token.
  const hasFreshToken =
    Boolean(account?.access_token) &&
    expiresAtMs !== null &&
    expiresAtMs > Date.now() + 10 * 60 * 1000;
  const tokens =
    hasFreshToken && account
      ? {
          accessToken: account.access_token,
          refreshToken: account.refresh_token,
          expiresAt: expiresAtMs,
        }
      : undefined;

  const provider = await createEmailProvider({
    emailAccountId: validatedEmailAccount.id,
    provider: accountProvider,
    logger,
    ...(tokens ? { tokens } : {}),
  });

  try {
    return await withRateLimitRecording(
      {
        emailAccountId: validatedEmailAccount.id,
        provider: accountProvider,
        logger,
        source: "outlook/webhook",
        onRateLimitRecorded: async (state, error) => {
          if (
            state ||
            isEmailProviderRateLimitError({ error, provider: "microsoft" })
          ) {
            await markOutlookRateLimitCatchUp({
              emailAccountId: validatedEmailAccount.id,
              since: new Date(),
              logger,
            });
          }
        },
      },
      async () => {
        // Outlook: Fetch message first to check folder before acquiring lock
        // This allows draft→sent transitions to be processed (draft webhook doesn't hold lock)
        const message = await provider.getMessage(resourceData.id);

        // Skip messages not in inbox or sent items folders (e.g., drafts, trash)
        const isInInbox = message.labelIds?.includes("INBOX") || false;
        const isInSentItems = message.labelIds?.includes("SENT") || false;

        if (!isInInbox && !isInSentItems) {
          logger.info("Skipping message not in inbox or sent items", {
            labelIds: message.labelIds,
            from: message.headers.from,
            to: message.headers.to,
            subject: message.subject,
          });
          return NextResponse.json({ ok: true });
        }

        const result = await withMessageProcessingLock(
          {
            userEmail: validatedEmailAccount.email,
            messageId: resourceData.id,
          },
          async () => {
            const hasExistingRule = message.threadId
              ? await prisma.executedRule.findFirst({
                  where: {
                    emailAccountId: validatedEmailAccount.id,
                    threadId: message.threadId,
                    messageId: message.id,
                  },
                  select: { id: true },
                })
              : null;

            if (hasExistingRule && !notifyOnly) {
              after(() =>
                runWithBackgroundLoggerFlush({
                  logger,
                  task: async () => {
                    try {
                      await learnFromOutlookLabelRemoval({
                        message,
                        emailAccountId: validatedEmailAccount.id,
                        logger,
                      });
                    } catch (error) {
                      await logErrorWithDedupe({
                        logger,
                        message: "Error learning from Outlook label removal",
                        error,
                        context: {
                          messageId: message.id,
                          threadId: message.threadId,
                        },
                        dedupeKeyParts: {
                          scope: "outlook/webhook",
                          operation: "learn-label-removal",
                          emailAccountId: validatedEmailAccount.id,
                        },
                      });
                    }
                  },
                  extra: { operation: "learn-outlook-label-removal" },
                }),
              );
              logger.info("Skipping rules. Rule already exists.");
            }

            // Pass pre-fetched message to avoid refetching
            await processHistoryItem(
              { messageId: resourceData.id, message },
              {
                provider,
                isNewMessage,
                emailAccount: {
                  ...validatedEmailAccount,
                  account: { provider: accountProvider },
                },
                hasAutomationRules,
                hasAiAccess: userHasAiAccess,
                notifyOnly,
                rules: validatedEmailAccount.rules,
                logger,
              },
            );
          },
        );
        if (result.skipped)
          logger.info("Skipping. Message already being processed.");

        return NextResponse.json({ ok: true });
      },
    );
  } catch (error) {
    if (isInvalidGrantError(error)) {
      logger.warn("Invalid grant");
      return NextResponse.json({ ok: true });
    }

    const apiError = checkCommonErrors(error, "/api/outlook/webhook", logger);
    if (apiError) {
      return NextResponse.json({ ok: true });
    }

    // The user was already told to fix their own AI key, model or billing.
    if (isHandledUserKeyError(error)) {
      logger.warn("Error processing webhook with user AI key", { error });
      return NextResponse.json({ ok: true });
    }

    captureException(error, {
      emailAccountId: validatedEmailAccount.id,
      userEmail: validatedEmailAccount.email,
      extra: { emailAddress, subscriptionId, resourceData },
    });
    await logErrorWithDedupe({
      logger,
      message: "Error processing webhook",
      error,
      context: {
        resourceData,
      },
      dedupeKeyParts: {
        scope: "outlook/webhook",
        emailAccountId: validatedEmailAccount.id,
        operation: "process-history-for-user",
      },
    });
    // returning 200 here, as otherwise Microsoft will keep retrying
    return NextResponse.json({ error: true });
  }
}
