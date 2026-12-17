import prisma from "@/utils/prisma";
import {
  getPremiumUserFilter,
  getUserTier,
  hasAiAccess,
  premiumEntitlementSelect,
} from "@/utils/premium";
import type { Logger } from "@/utils/logger";
import { createEmailProvider } from "@/utils/email/provider";
import { captureException, isInvalidGrantError } from "@/utils/error";
import { cleanupInvalidTokens } from "@/utils/auth/cleanup-invalid-tokens";
import type { EmailProvider } from "@/utils/email/types";
import { createManagedOutlookSubscription } from "@/utils/outlook/subscription-manager";
import {
  isGoogleProvider,
  isMicrosoftProvider,
} from "@/utils/email/provider-types";
import { logErrorWithDedupe } from "@/utils/log-error-with-dedupe";
import { pushNotifiesWithoutRules } from "@/utils/notifications/new-mail-notification";
import {
  clearWatchErrorsIfResolved,
  mailboxFullErrorKey,
} from "@/utils/error-messages";
import { syncGoogleEmailFromProfile } from "@/utils/auth/rename-email";
import { classifyEmailAccountProviderIssue } from "@/utils/email/provider-health";
import {
  extractErrorInfo,
  isExistingGmailPushClientError,
  isRetryableError,
} from "@/utils/gmail/retry";

export type WatchEmailAccountResult =
  | {
      emailAccountId: string;
      status: "success";
      expirationDate: Date;
    }
  | {
      emailAccountId: string;
      status: "error";
      message: string;
      errorDetails?: string;
    };

export async function ensureEmailAccountsWatched({
  userIds,
  logger,
}: {
  userIds: string[] | null;
  logger: Logger;
}): Promise<WatchEmailAccountResult[]> {
  const emailAccounts = await getEmailAccountsToWatch(userIds);
  return await watchEmailAccounts(emailAccounts, logger);
}

const WATCH_RENEWAL_WINDOW_MS = 24 * 60 * 60 * 1000;

async function getEmailAccountsToWatch(userIds: string[] | null) {
  return prisma.emailAccount.findMany({
    where: {
      ...(userIds
        ? { userId: { in: userIds } }
        : {
            OR: [
              { watchEmailsExpirationDate: null },
              {
                watchEmailsExpirationDate: {
                  lte: new Date(Date.now() + WATCH_RENEWAL_WINDOW_MS),
                },
              },
            ],
          }),
      ...getPremiumUserFilter(),
      account: { disconnectedAt: null },
    },
    select: {
      id: true,
      email: true,
      watchEmailsExpirationDate: true,
      watchEmailsSubscriptionId: true,
      mailNotificationMode: true,
      userId: true,
      accountId: true,
      account: {
        select: {
          provider: true,
          providerAccountId: true,
          access_token: true,
          refresh_token: true,
          expires_at: true,
          disconnectedAt: true,
        },
      },
      user: {
        select: {
          id: true,
          email: true,
          aiApiKey: true,
          errorMessages: true,
          premium: {
            select: premiumEntitlementSelect,
          },
        },
      },
    },
    orderBy: {
      watchEmailsExpirationDate: { sort: "asc", nulls: "first" },
    },
  });
}

async function watchEmailAccounts(
  emailAccounts: Awaited<ReturnType<typeof getEmailAccountsToWatch>>,
  logger: Logger,
): Promise<WatchEmailAccountResult[]> {
  if (!emailAccounts.length) return [];

  logger.info("Watching email accounts", { count: emailAccounts.length });

  const results: WatchEmailAccountResult[] = [];

  for (const emailAccount of emailAccounts) {
    try {
      const log = logger.with({
        emailAccountId: emailAccount.id,
        email: emailAccount.email,
        provider: emailAccount.account.provider,
      });
      const result = await watchEmailAccount(emailAccount, log);
      if (result) results.push(result);
    } catch (error) {
      if (error instanceof Error) {
        const warn = [
          "Mail service not enabled",
          "Insufficient Permission",
          "AADSTS7000215", // Raw Azure AD error for invalid client secret (old tokens after secret rotation)
        ];

        if (
          isInvalidGrantError(error) ||
          warn.some((w) => error.message.includes(w))
        ) {
          logger.warn("Not watching emails for user", {
            email: emailAccount.email,
            error,
          });
          continue;
        }
      }

      logger.error("Error for user", { error });
      results.push({
        emailAccountId: emailAccount.id,
        status: "error",
        message:
          "An unexpected error occurred while setting up watch for this account.",
        errorDetails: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return results;
}

async function watchEmailAccount(
  emailAccount: Awaited<ReturnType<typeof getEmailAccountsToWatch>>[number],
  logger: Logger,
): Promise<WatchEmailAccountResult | null> {
  const { account, user, watchEmailsExpirationDate } = emailAccount;

  const userHasAiAccess = hasAiAccess(
    getUserTier(user.premium),
    !!user.aiApiKey,
  );

  // All and Split notify about new mail without AI, so those accounts stay
  // watched.
  if (
    !userHasAiAccess &&
    !pushNotifiesWithoutRules(emailAccount.mailNotificationMode)
  ) {
    logger.info("User does not have access to AI or cold email");

    if (
      watchEmailsExpirationDate &&
      new Date(watchEmailsExpirationDate) < new Date()
    ) {
      await prisma.emailAccount.updateMany({
        where: { id: emailAccount.id },
        data: {
          watchEmailsExpirationDate: null,
          watchEmailsSubscriptionId: null,
        },
      });
    }

    return null;
  }

  if (!account?.access_token || !account?.refresh_token) {
    logger.info("User has no access token or refresh token");

    return {
      emailAccountId: emailAccount.id,
      status: "error",
      message: "Missing authentication tokens.",
    };
  }

  logger.info("Watching emails for account");

  const provider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: account.provider,
    logger,
  });

  const result = await watchEmails({
    emailAccountId: emailAccount.id,
    provider,
    logger,
  });

  if (!result.success) {
    await logErrorWithDedupe({
      logger,
      message: "Failed to watch emails for account",
      error: result.error,
      dedupeKeyParts: {
        scope: "watch/all",
        emailAccountId: emailAccount.id,
        operation: "watch-email-account",
      },
      ttlSeconds: 15 * 60,
      summaryIntervalSeconds: 5 * 60,
      level: result.expected ? "warn" : "error",
    });

    return {
      emailAccountId: emailAccount.id,
      status: "error",
      message: "Failed to set up watch for this account.",
      errorDetails:
        result.error instanceof Error
          ? result.error.message
          : String(result.error),
    };
  }

  if (isGoogleProvider(account.provider)) {
    try {
      const renamed = await syncGoogleEmailFromProfile({
        account: {
          id: emailAccount.accountId,
          userId: emailAccount.userId,
          providerId: account.provider,
          accountId: account.providerAccountId,
        },
        mailbox: { id: emailAccount.id, email: emailAccount.email },
        userEmail: user.email,
        accessToken: provider.getAccessToken(),
      });
      if (renamed) logger.info("Synced renamed Google mailbox address");
    } catch (error) {
      logger.warn("Failed to sync Google mailbox address", { error });
    }
  }

  const wasLapsed =
    !watchEmailsExpirationDate ||
    new Date(watchEmailsExpirationDate) < new Date();

  // A full mailbox doesn't always lapse the watch, so check for its banner too.
  const hasMailboxFullError = Boolean(
    (user.errorMessages as Record<string, unknown> | null)?.[
      mailboxFullErrorKey(emailAccount.id)
    ],
  );

  if (wasLapsed || hasMailboxFullError) {
    // The watch is healthy again, so clear its lapse and mailbox-full errors.
    // This lets us notify again if the account lapses in the future.
    await clearWatchErrorsIfResolved({
      userId: user.id,
      emailAccountId: emailAccount.id,
      logger,
    });
  }

  return {
    emailAccountId: emailAccount.id,
    status: "success",
    expirationDate: result.expirationDate,
  };
}

async function watchEmails({
  emailAccountId,
  provider,
  logger,
}: {
  emailAccountId: string;
  provider: EmailProvider;
  logger: Logger;
}): Promise<
  | { success: true; expirationDate: Date }
  | { success: false; error: unknown; expected: boolean }
> {
  logger.info("Watching emails");
  let failedAccessToken: string | undefined;

  try {
    try {
      failedAccessToken = provider.getAccessToken();
    } catch {
      // The watch request may still refresh a missing cached access token.
    }
    if (isMicrosoftProvider(provider.name)) {
      const result = await createManagedOutlookSubscription({
        emailAccountId,
        logger,
      });

      if (result)
        return { success: true, expirationDate: result.expirationDate };
    } else {
      const result = await provider.watchEmails();

      if (result) {
        await prisma.emailAccount.update({
          where: { id: emailAccountId },
          data: { watchEmailsExpirationDate: result.expirationDate },
        });
        return { success: true, expirationDate: result.expirationDate };
      }
    }

    // The Outlook subscription manager already logged the underlying cause.
    const error = new Error("Provider returned no result for watch setup");
    return { success: false, error, expected: true };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    const isInsufficientPermissions = errorMessage.includes(
      "Request had insufficient authentication scopes.",
    );
    const isInvalidGrant = isInvalidGrantError(error);

    if (isInsufficientPermissions || isInvalidGrant) {
      logger.warn("Auth failure while watching inbox - cleaning up tokens", {
        error,
      });
      await cleanupInvalidTokens({
        emailAccountId,
        reason: isInvalidGrant ? "invalid_grant" : "insufficient_permissions",
        failedAccessToken,
        logger,
      }).catch((cleanupError) =>
        logger.warn("Failed to clean up watch authentication failure", {
          cleanupError,
        }),
      );
      return { success: false, error, expected: true };
    }

    if (isExpectedWatchFailure(error, provider.name)) {
      return { success: false, error, expected: true };
    }

    captureException(error, { emailAccountId });
    return { success: false, error, expected: false };
  }
}

export async function stopWatchingEmailAccount({
  emailAccountId,
  provider,
  subscriptionId,
  logger,
}: {
  emailAccountId: string;
  provider: string;
  subscriptionId: string | null;
  logger: Logger;
}) {
  let emailProvider: EmailProvider;
  try {
    emailProvider = await createEmailProvider({
      emailAccountId,
      provider,
      logger,
    });
  } catch (error) {
    logger.warn("Could not create provider to unwatch account", {
      emailAccountId,
      error,
    });
    return;
  }

  await unwatchEmails({
    emailAccountId,
    provider: emailProvider,
    subscriptionId,
    logger,
  });
}

export async function unwatchEmails({
  emailAccountId,
  provider,
  subscriptionId,
  logger,
}: {
  emailAccountId: string;
  provider: EmailProvider;
  subscriptionId?: string | null;
  logger: Logger;
}) {
  try {
    logger.info("Unwatching emails");

    await provider.unwatchEmails(subscriptionId || undefined);
  } catch (error) {
    if (isInvalidGrantError(error)) {
      logger.warn("Error unwatching emails, invalid grant");
    } else {
      logger.error("Error unwatching emails", { error });
      captureException(error, { emailAccountId });
    }
  }

  // Clear the watch data regardless of provider
  await prisma.emailAccount.updateMany({
    where: { id: emailAccountId },
    data: {
      watchEmailsExpirationDate: null,
      watchEmailsSubscriptionId: null,
    },
  });
}

// Account-level issues are recorded by the provider wrapper (which disconnects
// the account), and transient Google errors clear up on the next cron run.
function isExpectedWatchFailure(error: unknown, providerName: string) {
  const provider = isMicrosoftProvider(providerName) ? "microsoft" : "google";
  if (classifyEmailAccountProviderIssue({ error, provider })) return true;
  if (provider !== "google") return false;

  const errorInfo = extractErrorInfo(error);
  return (
    isRetryableError(errorInfo).retryable ||
    isExistingGmailPushClientError(errorInfo)
  );
}
