import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import { captureException } from "@/utils/error";
import { sendActionRequiredEmail } from "@inboxzero/transactional-email";
import { env } from "@/env";
import { createUnsubscribeToken } from "@/utils/unsubscribe";
import { Prisma } from "@/generated/prisma/client";

// Used to store error messages for a user which we display in the UI

export const ErrorType = {
  INCORRECT_API_KEY: "Incorrect API key",
  INVALID_AI_MODEL: "Invalid AI model",
  API_KEY_DEACTIVATED: "API key deactivated",
  AI_QUOTA_ERROR: "AI quota error",
  INSUFFICIENT_CREDITS: "Insufficient AI credits",
  TRIAL_AI_LIMIT_REACHED: "Trial AI limit reached",
  ACCOUNT_DISCONNECTED: "Account disconnected",
  EMAIL_WATCH_LAPSED: "Email automation stopped",
  MAILBOX_FULL: "Mailbox full",
  // Legacy keys kept for clearing old stored errors
  INCORRECT_OPENAI_API_KEY: "Incorrect OpenAI API key",
  OPENAI_API_KEY_DEACTIVATED: "OpenAI API key deactivated",
  ANTHROPIC_INSUFFICIENT_BALANCE: "Anthropic insufficient balance",
} as const;

const EMAIL_CLAIM_MS = 10 * 60_000;

type ErrorMessageEntry = {
  message: string;
  timestamp: string;
  emailSentAt?: string;
  disconnectedAt?: string;
  emailClaim?: { id: string; expiresAt: number };
  actionUrl?: string;
  actionLabel?: string;
};

type ErrorMessages = Record<string, ErrorMessageEntry>;
type ErrorTypeValue = (typeof ErrorType)[keyof typeof ErrorType];
export type PersistedErrorType = Exclude<
  ErrorTypeValue,
  typeof ErrorType.TRIAL_AI_LIMIT_REACHED
>;

// A user can have several accounts, so EMAIL_WATCH_LAPSED is keyed per account
// rather than per errorType.
export function watchLapsedErrorKey(emailAccountId: string) {
  return `${ErrorType.EMAIL_WATCH_LAPSED}:${emailAccountId}` as const;
}

export function mailboxFullErrorKey(emailAccountId: string) {
  return `${ErrorType.MAILBOX_FULL}:${emailAccountId}` as const;
}

export async function getUserErrorMessages(
  userId: string,
): Promise<ErrorMessages | null> {
  const messages = await updateErrorMessages({ id: userId }, (current) => {
    if (!current[ErrorType.TRIAL_AI_LIMIT_REACHED]) return;
    const next = { ...current };
    delete next[ErrorType.TRIAL_AI_LIMIT_REACHED];
    return next;
  });
  if (!messages || !Object.keys(messages).length) return null;
  return addLegacyAccountRecoveryAction(userId, messages);
}

export function getAccountRecoveryAction(emailAccountId: string) {
  return {
    actionUrl: `/${emailAccountId}/permissions/consent`,
    actionLabel: "Reconnect account",
  };
}

export async function addUserErrorMessage(
  userId: string,
  errorKey: PersistedErrorType | ReturnType<typeof mailboxFullErrorKey>,
  errorMessage: string,
  logger: Logger,
): Promise<void> {
  const result = await updateErrorMessages({ id: userId }, (current) => ({
    ...current,
    [errorKey]: {
      ...current[errorKey],
      message: errorMessage,
      timestamp: new Date().toISOString(),
    },
  }));
  if (!result) logger.warn("User not found");
}

export async function clearUserErrorMessages({
  userId,
  logger,
}: {
  userId: string;
  logger: Logger;
}): Promise<void> {
  try {
    await prisma.user.update({
      where: { id: userId },
      data: { errorMessages: {} },
    });
  } catch (error) {
    logger.error("Error clearing user error messages:", { error });
    captureException(error, { extra: { userId } });
  }
}

export async function clearSpecificErrorMessages({
  userId,
  errorTypes,
  logger,
}: {
  userId: string;
  errorTypes: string[];
  logger: Logger;
}): Promise<void> {
  try {
    await updateErrorMessages({ id: userId }, (current) => {
      if (!errorTypes.some((key) => Object.hasOwn(current, key))) return;
      const next = { ...current };
      for (const key of errorTypes) delete next[key];
      return next;
    });
  } catch (error) {
    logger.error("Error clearing specific error messages:", {
      userId,
      errorTypes,
      error,
    });
    captureException(error, { extra: { userId, errorTypes } });
  }
}

export async function clearAccountDisconnectedErrorIfResolved({
  userId,
  logger,
}: {
  userId: string;
  logger: Logger;
}): Promise<void> {
  try {
    await updateErrorMessages({ id: userId }, async (current) => {
      const keys = Object.keys(current).filter(
        (key) =>
          key === ErrorType.ACCOUNT_DISCONNECTED ||
          key.startsWith(`${ErrorType.ACCOUNT_DISCONNECTED}:`),
      );
      if (!keys.length) return;
      const accounts = await prisma.emailAccount.findMany({
        where: { userId },
        select: {
          id: true,
          email: true,
          account: { select: { disconnectedAt: true } },
        },
      });
      const activeKeys = new Set(
        accounts
          .filter(({ account }) => account?.disconnectedAt)
          .map(({ id }) => disconnectedErrorKey(id)),
      );
      const legacy = current[ErrorType.ACCOUNT_DISCONNECTED];
      if (legacy && activeKeys.size) {
        const matches = accounts.filter(({ id, email }) =>
          matchesLegacyDisconnect(legacy, id, email),
        );
        // Keep ambiguous legacy warnings until all mailboxes have recovered.
        if (matches.length !== 1 || matches[0].account?.disconnectedAt)
          activeKeys.add(ErrorType.ACCOUNT_DISCONNECTED);
      }
      const next = { ...current };
      let changed = false;
      for (const key of keys) {
        if (activeKeys.has(key)) continue;
        delete next[key];
        changed = true;
      }
      if (changed) return next;
    });
  } catch (error) {
    logger.error("Error checking account disconnected errors:", {
      userId,
      error,
    });
    captureException(error, { extra: { userId } });
  }
}

// Callers must confirm the account's watch is healthy before calling this.
export async function clearWatchErrorsIfResolved({
  userId,
  emailAccountId,
  logger,
}: {
  userId: string;
  emailAccountId: string;
  logger: Logger;
}): Promise<void> {
  await clearSpecificErrorMessages({
    userId,
    errorTypes: [
      watchLapsedErrorKey(emailAccountId),
      mailboxFullErrorKey(emailAccountId),
    ],
    logger,
  });
}

const errorTypeConfig: Record<
  PersistedErrorType,
  { label: string; actionUrl: string; actionLabel: string }
> = {
  [ErrorType.INCORRECT_API_KEY]: {
    label: "API Key Issue",
    actionUrl: "/settings",
    actionLabel: "Update API Key",
  },
  [ErrorType.INVALID_AI_MODEL]: {
    label: "Invalid AI Model",
    actionUrl: "/settings",
    actionLabel: "Update Settings",
  },
  [ErrorType.API_KEY_DEACTIVATED]: {
    label: "API Key Deactivated",
    actionUrl: "/settings",
    actionLabel: "Update API Key",
  },
  [ErrorType.AI_QUOTA_ERROR]: {
    label: "AI Rate Limited",
    actionUrl: "/settings",
    actionLabel: "Update Settings",
  },
  [ErrorType.INSUFFICIENT_CREDITS]: {
    label: "Insufficient Credits",
    actionUrl: "/settings",
    actionLabel: "Update Settings",
  },
  [ErrorType.ACCOUNT_DISCONNECTED]: {
    label: "Account Disconnected",
    actionUrl: "/accounts",
    actionLabel: "Reconnect Account",
  },
  [ErrorType.EMAIL_WATCH_LAPSED]: {
    label: "Email Automation Stopped",
    actionUrl: "/accounts",
    actionLabel: "Reconnect Account",
  },
  [ErrorType.MAILBOX_FULL]: {
    label: "Mailbox Full",
    actionUrl: "/accounts",
    actionLabel: "Manage Accounts",
  },
  // Legacy keys — only needed so old stored errors can still render
  [ErrorType.INCORRECT_OPENAI_API_KEY]: {
    label: "API Key Issue",
    actionUrl: "/settings",
    actionLabel: "Update API Key",
  },
  [ErrorType.OPENAI_API_KEY_DEACTIVATED]: {
    label: "API Key Deactivated",
    actionUrl: "/settings",
    actionLabel: "Update API Key",
  },
  [ErrorType.ANTHROPIC_INSUFFICIENT_BALANCE]: {
    label: "Insufficient Credits",
    actionUrl: "/settings",
    actionLabel: "Update Settings",
  },
};

export async function addUserErrorMessageWithNotification({
  userId,
  userEmail,
  emailAccountId,
  errorType,
  errorMessage,
  storageKey = errorType === ErrorType.ACCOUNT_DISCONNECTED
    ? disconnectedErrorKey(emailAccountId)
    : errorType,
  alreadyNotified = false,
  disconnectedAt,
  actionUrl,
  actionLabel,
  logger,
}: {
  userId: string;
  userEmail: string;
  emailAccountId: string;
  errorType: PersistedErrorType;
  errorMessage: string;
  storageKey?: string;
  alreadyNotified?: boolean;
  disconnectedAt?: Date;
  actionUrl?: string;
  actionLabel?: string;
  logger: Logger;
}): Promise<void> {
  try {
    const config = errorTypeConfig[errorType];
    const isAccountRecoveryError =
      errorType === ErrorType.ACCOUNT_DISCONNECTED ||
      errorType === ErrorType.EMAIL_WATCH_LAPSED;
    const defaultAction = isAccountRecoveryError
      ? getAccountRecoveryAction(emailAccountId)
      : config;
    const resolvedActionUrl = actionUrl ?? defaultAction.actionUrl;
    const resolvedActionLabel = actionLabel ?? defaultAction.actionLabel;

    const matchesNotification = (entry: ErrorMessageEntry | undefined) =>
      entry?.message === errorMessage &&
      entry.actionUrl === resolvedActionUrl &&
      entry.actionLabel === resolvedActionLabel;
    const incident = disconnectedAt?.toISOString();
    // A reconnect or reassignment can finish while credential cleanup is still running.
    const where = {
      id: userId,
      ...(disconnectedAt && {
        emailAccounts: {
          some: { id: emailAccountId, account: { disconnectedAt } },
        },
      }),
    };
    const claimId = crypto.randomUUID();
    const messages = await updateErrorMessages(where, (current) => {
      const legacy = current[ErrorType.ACCOUNT_DISCONNECTED];
      const migrateLegacy =
        errorType === ErrorType.ACCOUNT_DISCONNECTED &&
        storageKey === disconnectedErrorKey(emailAccountId) &&
        legacy &&
        matchesLegacyDisconnect(legacy, emailAccountId, userEmail);
      const previous =
        current[storageKey] ?? (migrateLegacy ? legacy : undefined);
      // Only the transition from connected to disconnected supplies a new incident.
      if (
        incident &&
        previous?.disconnectedAt &&
        previous.disconnectedAt > incident
      )
        return;
      const entry =
        incident && previous?.disconnectedAt !== incident
          ? undefined
          : previous;
      const sentAt = entry?.emailSentAt;
      const canClaim =
        !alreadyNotified &&
        !sentAt &&
        !(entry?.emailClaim && entry.emailClaim.expiresAt > Date.now());
      if (
        !migrateLegacy &&
        !canClaim &&
        matchesNotification(entry) &&
        (!alreadyNotified || sentAt)
      )
        return;
      const next = { ...current };
      if (migrateLegacy) delete next[ErrorType.ACCOUNT_DISCONNECTED];
      next[storageKey] = {
        ...(alreadyNotified || sentAt
          ? { emailSentAt: sentAt ?? new Date().toISOString() }
          : entry),
        ...(incident && { disconnectedAt: incident }),
        message: errorMessage,
        timestamp: new Date().toISOString(),
        actionUrl: resolvedActionUrl,
        actionLabel: resolvedActionLabel,
        // Allow a later attempt to recover if the worker exits during delivery.
        ...(canClaim && {
          emailClaim: { id: claimId, expiresAt: Date.now() + EMAIL_CLAIM_MS },
        }),
      };
      return next;
    });
    if (!messages) {
      if (!disconnectedAt) logger.warn("User not found");
      return;
    }
    if (messages[storageKey]?.emailClaim?.id !== claimId) return;
    let emailSentAt: string | undefined;
    try {
      const unsubscribeToken = await createUnsubscribeToken({
        emailAccountId,
      });

      // Token creation can outlast the lease or race with a cleared warning.
      const latest = await updateErrorMessages(where, (current) => {
        const entry = current[storageKey];
        const claim = entry?.emailClaim;
        if (
          claim?.id !== claimId ||
          claim.expiresAt > Date.now() + EMAIL_CLAIM_MS / 2
        )
          return;
        return {
          ...current,
          [storageKey]: {
            ...entry,
            emailClaim: {
              id: claimId,
              expiresAt: Date.now() + EMAIL_CLAIM_MS,
            },
          },
        };
      });
      const pending = latest?.[storageKey];
      const claim = pending?.emailClaim;
      if (claim?.id !== claimId || claim.expiresAt <= Date.now()) return;
      if (matchesNotification(pending)) {
        await sendActionRequiredEmail({
          from: env.RESEND_FROM_EMAIL,
          to: userEmail,
          emailProps: {
            baseUrl: env.NEXT_PUBLIC_BASE_URL,
            email: userEmail,
            unsubscribeToken,
            errorType: config.label,
            errorMessage,
            actionUrl: resolvedActionUrl,
            actionLabel: resolvedActionLabel,
          },
        });

        emailSentAt = new Date().toISOString();
        logger.info("Sent action required email", { errorType });
      }
    } catch (error) {
      logger.error("Failed to send action required email", { error });
    }
    await updateErrorMessages(where, (current) => {
      const entry = current[storageKey];
      if (entry?.emailClaim?.id !== claimId) return;
      const { emailClaim, ...rest } = entry;
      return {
        ...current,
        [storageKey]: {
          ...rest,
          ...(emailSentAt && matchesNotification(entry) && { emailSentAt }),
        },
      };
    });
  } catch (error) {
    logger.error("Error in addUserErrorMessageWithNotification", { error });
    captureException(error, { extra: { userId, errorType } });
  }
}

async function addLegacyAccountRecoveryAction(
  userId: string,
  errorMessages: ErrorMessages | null,
): Promise<ErrorMessages | null> {
  const accountError = errorMessages?.[ErrorType.ACCOUNT_DISCONNECTED];
  if (!accountError || accountError.actionUrl) return errorMessages;

  const disconnectedAccounts = await prisma.emailAccount.findMany({
    where: {
      userId,
      account: { disconnectedAt: { not: null } },
    },
    select: { id: true, email: true },
  });

  const matchingDisconnectedAccounts = disconnectedAccounts.filter(
    ({ id, email }) => matchesLegacyDisconnect(accountError, id, email),
  );
  const action =
    matchingDisconnectedAccounts.length === 1
      ? getAccountRecoveryAction(matchingDisconnectedAccounts[0].id)
      : { actionUrl: "/accounts", actionLabel: "Manage accounts" };
  const updatedErrorMessages = {
    ...errorMessages,
    [ErrorType.ACCOUNT_DISCONNECTED]: {
      ...accountError,
      ...action,
    },
  };

  const updateResult = await prisma.user.updateMany({
    where: {
      id: userId,
      errorMessages: { equals: errorMessages as Prisma.InputJsonValue },
    },
    data: { errorMessages: updatedErrorMessages },
  });

  if (updateResult.count === 0) {
    const latestUser = await prisma.user.findUnique({
      where: { id: userId },
      select: { errorMessages: true },
    });

    return (latestUser?.errorMessages as ErrorMessages) || null;
  }

  return updatedErrorMessages;
}

function matchesLegacyDisconnect(
  entry: ErrorMessageEntry,
  emailAccountId: string,
  email: string,
) {
  if (entry.actionUrl && entry.actionUrl !== "/accounts")
    return (
      entry.actionUrl === getAccountRecoveryAction(emailAccountId).actionUrl
    );
  // Older warnings identify the affected mailbox only in the displayed message.
  return entry.message
    .split(/\s+/)
    .some(
      (word) =>
        word.replace(/[.,:;]$/, "").toLowerCase() === email.toLowerCase(),
    );
}

function disconnectedErrorKey(emailAccountId: string) {
  return `${ErrorType.ACCOUNT_DISCONNECTED}:${emailAccountId}`;
}

// Only retry side-effect-free edits. Sending mail must stay outside the retry loop.
async function updateErrorMessages(
  where: { id: string; emailAccounts?: Prisma.UserWhereInput["emailAccounts"] },
  edit: (
    current: ErrorMessages,
  ) => ErrorMessages | undefined | Promise<ErrorMessages | undefined>,
) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const user = await prisma.user.findUnique({
      where,
      select: { errorMessages: true },
    });
    if (!user) return null;
    const current = (user.errorMessages ?? {}) as ErrorMessages;
    const next = await edit(current);
    if (!next) return current;
    const result = await prisma.user.updateMany({
      where: {
        ...where,
        errorMessages: { equals: user.errorMessages ?? Prisma.AnyNull },
      },
      data: { errorMessages: next },
    });
    if (result.count) return next;
  }
  throw new Error("Concurrent updates prevented saving user error messages");
}
