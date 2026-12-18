import prisma from "@/utils/prisma";
import { getPremiumUserFilter } from "@/utils/premium";
import { createEmailProvider } from "@/utils/email/provider";
import { isEmailProviderRateLimitError } from "@/utils/email/is-provider-rate-limit-error";
import {
  applyFollowUpLabel,
  getOrCreateFollowUpLabel,
} from "@/utils/follow-up/labels";
import { generateFollowUpDraft } from "@/utils/follow-up/generate-draft";
import {
  getFollowUpNotificationChannels,
  sendFollowUpNotification,
  type FollowUpNotificationChannel,
} from "@/utils/follow-up/send-follow-up-notification";
import { parseFollowUpNotificationDeliveries } from "@/utils/follow-up/notification-deliveries";
import {
  type FollowUpReminderMode,
  ThreadTrackerType,
  SystemType,
} from "@/generated/prisma/enums";
import {
  isWeekendForUser,
  MAX_REMINDER_RETURN_ATTEMPTS,
  returnsToInbox,
  returnThreadToInbox,
} from "@/utils/follow-up/auto-reminders";
import { isDraftRepliesEnabled } from "@/utils/rule/draft-replies";
import {
  cacheProcessedFollowUpHistoryIds,
  getCachedProcessedFollowUpHistoryIds,
} from "@/utils/redis/follow-up-processed";
import type { EmailProvider, EmailLabel } from "@/utils/email/types";
import type { ParsedMessage } from "@/utils/types";
import type { Logger } from "@/utils/logger";
import { captureException, SafeError } from "@/utils/error";
import {
  getProviderRateLimitDelayMs,
  withRateLimitRecording,
} from "@/utils/email/rate-limit";
import {
  isProviderRateLimitModeError,
  toRateLimitProvider,
} from "@/utils/email/rate-limit-mode-error";
import type { EmailAccountWithAI } from "@/utils/llms/types";
import {
  getLabelsFromDb,
  type LabelIds,
} from "@/utils/reply-tracker/label-helpers";
import { getRuleLabel } from "@/utils/rule/consts";
import {
  getElapsedBusinessDaysForDisplay,
  hasElapsedBusinessDays,
  internalDateToDate,
} from "@/utils/date";
import {
  extractEmailAddress,
  extractNameFromEmail,
  isSameEmailAddress,
} from "@/utils/email";
import { emailToContent } from "@/utils/mail";
import { isDuplicateError } from "@/utils/prisma-helpers";
import {
  getEmailUrlForOptionalMessage,
  getOpenInMailboxLabel,
} from "@/utils/url";
import { env } from "@/env";

const FOLLOW_UP_ELIGIBILITY_WINDOW_MINUTES = 15;
const FOLLOW_UP_THREAD_SCAN_LIMIT = 50;
// Completed candidates don't use up the scan limit, so a large labeled backlog
// would otherwise be re-read in full every run. Each scanned thread is a
// provider read, and an unbounded scan exceeds Gmail's per-user quota.
const FOLLOW_UP_MAX_SCANNED_THREADS = 250;
// Avoid carrying an entire email through channel fan-out beyond any preview limit.
const FOLLOW_UP_SNIPPET_SOURCE_MAX_CHARS = 3000;

const followUpReminderAccountSelect = {
  id: true,
  email: true,
  about: true,
  userId: true,
  multiRuleSelectionEnabled: true,
  sensitiveDataPolicy: true,
  timezone: true,
  calendarBookingLink: true,
  followUpAwaitingReplyDays: true,
  followUpNeedsReplyDays: true,
  followUpAutoDraftEnabled: true,
  followUpReminderMode: true,
  user: {
    select: {
      aiProvider: true,
      aiModel: true,
      aiApiKey: true,
    },
  },
  account: {
    select: {
      provider: true,
    },
  },
} as const;

type FollowUpReminderAccount = EmailAccountWithAI & {
  followUpAwaitingReplyDays: number | null;
  followUpNeedsReplyDays: number | null;
  followUpAutoDraftEnabled: boolean;
  /** Older callers that predate Auto Reminders leave it out: off. */
  followUpReminderMode?: FollowUpReminderMode;
};

type FollowUpReminderAccountResult =
  | "success"
  | "error"
  | "rate-limited"
  | "not-eligible";

export async function getEligibleFollowUpReminderEmailAccountIds() {
  const emailAccounts = await prisma.emailAccount.findMany({
    where: getFollowUpReminderEligibilityWhere(),
    select: { id: true },
  });

  return emailAccounts.map((emailAccount) => emailAccount.id);
}

export async function processAllFollowUpReminders(logger: Logger) {
  logger.info("Processing follow-up reminders for all users");
  const startTime = Date.now();

  const emailAccounts = await prisma.emailAccount.findMany({
    where: getFollowUpReminderEligibilityWhere(),
    select: followUpReminderAccountSelect,
  });

  logger.info("Found eligible accounts", { count: emailAccounts.length });

  let successCount = 0;
  let errorCount = 0;
  let rateLimitedCount = 0;

  for (const emailAccount of emailAccounts) {
    const accountLogger = logger.with({
      emailAccountId: emailAccount.id,
    });
    const status = await processLoadedFollowUpReminderAccount({
      emailAccount,
      logger: accountLogger,
    });

    if (status === "success") {
      successCount++;
      continue;
    }

    if (status === "rate-limited") {
      rateLimitedCount++;
      continue;
    }

    if (status === "error") {
      errorCount++;
    }
  }

  logger.info("Completed processing follow-up reminders", {
    total: emailAccounts.length,
    success: successCount,
    errors: errorCount,
    rateLimited: rateLimitedCount,
    processingTimeMs: Date.now() - startTime,
  });

  return {
    total: emailAccounts.length,
    success: successCount,
    errors: errorCount,
    rateLimited: rateLimitedCount,
  };
}

export async function processFollowUpRemindersForEmailAccountId({
  emailAccountId,
  logger,
}: {
  emailAccountId: string;
  logger: Logger;
}): Promise<FollowUpReminderAccountResult> {
  const accountLogger = logger.with({ emailAccountId });
  const emailAccount = await prisma.emailAccount.findFirst({
    where: {
      id: emailAccountId,
      ...getFollowUpReminderEligibilityWhere(),
    },
    select: followUpReminderAccountSelect,
  });

  if (!emailAccount) {
    accountLogger.info("Skipping account that is no longer eligible");
    return "not-eligible";
  }

  return processLoadedFollowUpReminderAccount({
    emailAccount,
    logger: accountLogger,
  });
}

export async function processAccountFollowUps({
  emailAccount,
  logger,
}: {
  emailAccount: FollowUpReminderAccount;
  logger: Logger;
}) {
  const now = new Date();
  const emailAccountId = emailAccount.id;

  logger.info("Processing follow-ups for account");

  if (!emailAccount.account?.provider) {
    logger.warn("Skipping account with no provider");
    return;
  }

  const providerName = emailAccount.account.provider;
  const provider = await createEmailProvider({
    emailAccountId,
    provider: providerName,
    logger,
  });

  const [dbLabels, providerLabels, notificationChannels] = await Promise.all([
    getLabelsFromDb(emailAccountId),
    provider.getLabels({ includeHidden: true }),
    getFollowUpNotificationChannels(emailAccountId),
  ]);

  logger.info("Loaded follow-up reminder prerequisites", {
    providerName,
    providerLabelCount: providerLabels.length,
    notificationChannelCount: notificationChannels.length,
  });

  const followUpLabel = await getOrCreateFollowUpLabel(
    provider,
    providerLabels,
  );

  await processFollowUpsForType({
    systemType: SystemType.AWAITING_REPLY,
    thresholdDays: emailAccount.followUpAwaitingReplyDays,
    generateDraft: await shouldGenerateFollowUpDrafts(emailAccount),
    returnToInbox: returnsToInbox(emailAccount.followUpReminderMode),
    skipAnsweredAwaiting: emailAccount.followUpReminderMode === "EXTERNAL",
    emailAccount,
    provider,
    providerName,
    followUpLabelId: followUpLabel.id,
    dbLabels,
    providerLabels,
    notificationChannels,
    now,
    logger,
  });

  await processFollowUpsForType({
    systemType: SystemType.TO_REPLY,
    thresholdDays: emailAccount.followUpNeedsReplyDays,
    generateDraft: false,
    returnToInbox: false,
    emailAccount,
    provider,
    providerName,
    followUpLabelId: followUpLabel.id,
    dbLabels,
    providerLabels,
    notificationChannels,
    now,
    logger,
  });

  // Draft cleanup temporarily disabled to avoid deleting old drafts.
  // Wrapped in try/catch since it's non-critical
  // try {
  //   await cleanupStaleDrafts({
  //     emailAccountId,
  //     provider,
  //     logger,
  //   });
  // } catch (error) {
  //   logger.error("Failed to cleanup stale drafts", { error });
  //   captureException(error);
  // }

  logger.info("Finished processing follow-ups for account");
}

function getRetryAtFromRateLimitError(
  error: unknown,
  provider?: string | null,
): Date | undefined {
  if (isProviderRateLimitModeError(error) && error.retryAt) {
    const retryAt = new Date(error.retryAt);
    if (!Number.isNaN(retryAt.getTime())) return retryAt;
  }

  const rateLimitProvider = toRateLimitProvider(provider);
  if (!rateLimitProvider) return;

  const delayMs = getProviderRateLimitDelayMs({
    error,
    provider: rateLimitProvider,
    attemptNumber: 1,
  });
  if (!delayMs) return;
  return new Date(Date.now() + delayMs);
}

async function processFollowUpsForType({
  systemType,
  thresholdDays,
  generateDraft,
  returnToInbox = false,
  skipAnsweredAwaiting = false,
  emailAccount,
  provider,
  providerName,
  followUpLabelId,
  dbLabels,
  providerLabels,
  notificationChannels,
  now,
  logger,
}: {
  systemType: SystemType;
  thresholdDays: number | null;
  generateDraft: boolean;
  /** Auto Reminders: bring the conversation back to the inbox, unread. */
  returnToInbox?: boolean;
  /**
   * Auto Reminders on "all external recipients" track sent mail without the
   * AI, so a latest message from someone else means they answered.
   */
  skipAnsweredAwaiting?: boolean;
  emailAccount: EmailAccountWithAI;
  provider: EmailProvider;
  providerName: string;
  followUpLabelId: string;
  dbLabels: LabelIds;
  providerLabels: EmailLabel[];
  notificationChannels: FollowUpNotificationChannel[];
  now: Date;
  logger: Logger;
}) {
  if (thresholdDays === null) return;
  // Auto Reminders come back on weekdays only: Monday's run picks these up.
  if (returnToInbox && isWeekendForUser(now, emailAccount.timezone)) {
    logger.info("Holding auto reminders until a weekday", { systemType });
    return;
  }

  const dbLabelInfo = dbLabels[systemType as keyof LabelIds];
  const providerLabelIds = new Set(providerLabels.map((l) => l.id));

  let labelId: string;

  if (dbLabelInfo?.labelId && providerLabelIds.has(dbLabelInfo.labelId)) {
    labelId = dbLabelInfo.labelId;
  } else {
    const found = providerLabels.find(
      (l) => l.name === getRuleLabel(systemType),
    );
    if (!found) {
      logger.info("Label not found, skipping", { systemType });
      return;
    }
    labelId = found.id;
  }

  const trackerType =
    systemType === SystemType.AWAITING_REPLY
      ? ThreadTrackerType.AWAITING
      : ThreadTrackerType.NEEDS_REPLY;

  let processedCount = 0;
  let skippedAlreadyProcessedCount = 0;
  let skippedNoLatestMessageCount = 0;
  let skippedTooRecentCount = 0;
  let skippedAnsweredCount = 0;
  let skippedMutedCount = 0;
  let retriedReturnCount = 0;
  let errorCount = 0;
  const skippedAlreadyProcessedThreadIds = new Set<string>();

  const scannedThreadIds = new Set<string>();
  const seenPageTokens = new Set<string>();
  let pageToken: string | undefined;

  // Labels can survive a failed tracker write or cleanup. Only the ledger can
  // identify completed candidates that should not consume this run's budget.
  do {
    const page = await provider.getThreadsWithQuery({
      query: { labelId },
      maxResults: Math.min(
        FOLLOW_UP_THREAD_SCAN_LIMIT -
          (scannedThreadIds.size -
            skippedAlreadyProcessedCount -
            skippedMutedCount),
        FOLLOW_UP_MAX_SCANNED_THREADS - scannedThreadIds.size,
      ),
      pageToken,
      // Bodies for a page of labeled threads can be megabytes, and Graph
      // sometimes ends such responses mid-body. The latest message is resolved
      // per thread below; Outlook loads it in full there, while Gmail bodies
      // are only fetched when a notification needs one.
      messageFormat: "metadata",
      skipParticipantMessages: true,
      filterThreadsBeforeHydration: async (candidates) => {
        const candidatesWithHistory = candidates.filter(
          (candidate): candidate is { id: string; historyId: string } =>
            Boolean(candidate.historyId) && !scannedThreadIds.has(candidate.id),
        );
        const cachedHistoryIds = await getCachedProcessedFollowUpHistoryIds({
          emailAccountId: emailAccount.id,
          systemType,
          threadIds: candidatesWithHistory.map((candidate) => candidate.id),
          logger,
        });

        const idsToHydrate = new Set<string>();
        for (const candidate of candidates) {
          if (scannedThreadIds.has(candidate.id)) continue;
          const cachedHistoryId = cachedHistoryIds.get(candidate.id);
          if (
            candidate.historyId &&
            cachedHistoryId &&
            cachedHistoryId === candidate.historyId
          ) {
            scannedThreadIds.add(candidate.id);
            skippedAlreadyProcessedCount++;
            skippedAlreadyProcessedThreadIds.add(candidate.id);
            continue;
          }
          idsToHydrate.add(candidate.id);
        }
        return idsToHydrate;
      },
    });
    const threads = page.threads.filter((thread) => {
      if (scannedThreadIds.has(thread.id)) return false;
      scannedThreadIds.add(thread.id);
      return true;
    });
    pageToken = page.nextPageToken;
    const processedHistoryEntriesToCache: Array<{
      threadId: string;
      historyId: string;
    }> = [];

    logger.info("Found threads with label", {
      systemType,
      count: threads.length,
    });

    const threadIds = threads.map((t) => t.id);
    const processedLedger = await getProcessedFollowUpLedger({
      emailAccountId: emailAccount.id,
      threadIds,
    });
    const processedLedgerStats =
      summarizeProcessedFollowUpLedger(processedLedger);
    // A muted conversation keeps its Awaiting Reply label but is never
    // labelled, drafted for or put back in the inbox.
    const mutedThreadIds = await getMutedThreadIds({
      emailAccountId: emailAccount.id,
      threadIds,
    });

    logger.info("Loaded processed follow-up ledger", {
      systemType,
      candidateThreadCount: threadIds.length,
      ledgerThreadCount: processedLedgerStats.threadCount,
      ledgerMessageIdCount: processedLedgerStats.messageIdCount,
      ledgerSentAtCount: processedLedgerStats.sentAtCount,
    });

    for (const thread of threads) {
      const threadLogger = logger.with({ threadId: thread.id });

      if (mutedThreadIds.has(thread.id)) {
        skippedMutedCount++;
        continue;
      }

      try {
        const lastMessage = await provider.getLatestMessageFromThreadSnapshot({
          id: thread.id,
          messages: thread.messages,
        });
        if (!lastMessage) {
          skippedNoLatestMessageCount++;
          continue;
        }

        const messageDate = internalDateToDate(lastMessage.internalDate);
        if (
          !hasElapsedBusinessDays({
            start: messageDate,
            end: now,
            days: thresholdDays,
            windowMinutes: FOLLOW_UP_ELIGIBILITY_WINDOW_MINUTES,
            timezone: emailAccount.timezone,
          })
        ) {
          skippedTooRecentCount++;
          continue;
        }

        const ledgerEntry = processedLedger.get(thread.id);
        const processedReason = getFollowUpProcessedReason({
          processedLedger,
          threadId: thread.id,
          messageId: lastMessage.id,
          sentAt: messageDate,
        });

        if (processedReason) {
          // A reminder whose return failed on an earlier run gets another go,
          // without the label, draft and notifications it already had.
          const pendingReturn = returnToInbox
            ? ledgerEntry?.pendingReturn
            : undefined;
          if (
            pendingReturn &&
            isMessageFromUser(lastMessage, emailAccount.email)
          ) {
            retriedReturnCount++;
            await attemptReminderReturn({
              provider,
              providerName,
              threadId: thread.id,
              trackerId: pendingReturn.trackerId,
              now,
              logger: threadLogger,
            });
          }
          skippedAlreadyProcessedCount++;
          skippedAlreadyProcessedThreadIds.add(thread.id);
          if (thread.historyId) {
            processedHistoryEntriesToCache.push({
              threadId: thread.id,
              historyId: thread.historyId,
            });
          }
          threadLogger.info("Skipping already-processed follow-up candidate", {
            systemType,
            messageId: lastMessage.id,
            sentAt: messageDate.toISOString(),
            processedReason,
            ledgerMessageIdCount: ledgerEntry?.messageIds.size ?? 0,
            ledgerSentAtCount: ledgerEntry?.sentAtTimes.size ?? 0,
          });
          continue;
        }

        if (
          skipAnsweredAwaiting &&
          systemType === SystemType.AWAITING_REPLY &&
          !isMessageFromUser(lastMessage, emailAccount.email) &&
          !(await isAwaitingTrackedMessage({
            emailAccountId: emailAccount.id,
            threadId: thread.id,
            messageId: lastMessage.id,
          }))
        ) {
          skippedAnsweredCount++;
          threadLogger.info("Skipping awaiting thread the other side answered");
          await settleAnsweredAwaitingThread({
            emailAccountId: emailAccount.id,
            threadId: thread.id,
            awaitingLabelId: labelId,
            provider,
            providerName,
            logger: threadLogger,
          });
          continue;
        }

        threadLogger.info("Follow-up candidate missing from processed ledger", {
          systemType,
          messageId: lastMessage.id,
          sentAt: messageDate.toISOString(),
          trackerType,
          ledgerThreadKnown: Boolean(ledgerEntry),
          ledgerMessageIdCount: ledgerEntry?.messageIds.size ?? 0,
          ledgerSentAtCount: ledgerEntry?.sentAtTimes.size ?? 0,
        });

        await applyFollowUpLabel({
          provider,
          threadId: thread.id,
          messageId: lastMessage.id,
          labelId: followUpLabelId,
          logger: threadLogger,
        });

        const existingTracker = await prisma.threadTracker.findFirst({
          where: {
            emailAccountId: emailAccount.id,
            threadId: thread.id,
            type: trackerType,
            resolved: false,
          },
          orderBy: { createdAt: "desc" },
        });

        let tracker: { id: string; followUpNotifications: unknown };
        let trackerWritePath: string;
        if (existingTracker) {
          try {
            tracker = await prisma.threadTracker.update({
              where: { id: existingTracker.id },
              data: {
                messageId: lastMessage.id,
                sentAt: messageDate,
                followUpAppliedAt: now,
              },
            });
            trackerWritePath = "updated-existing";
          } catch (error) {
            if (isDuplicateError(error)) {
              tracker = await prisma.threadTracker.update({
                where: {
                  emailAccountId_threadId_messageId: {
                    emailAccountId: emailAccount.id,
                    threadId: thread.id,
                    messageId: lastMessage.id,
                  },
                },
                data: {
                  resolved: false,
                  type: trackerType,
                  sentAt: messageDate,
                  followUpAppliedAt: now,
                },
              });
              trackerWritePath = "updated-duplicate";
            } else {
              throw error;
            }
          }
        } else {
          try {
            tracker = await prisma.threadTracker.create({
              data: {
                emailAccountId: emailAccount.id,
                threadId: thread.id,
                messageId: lastMessage.id,
                type: trackerType,
                sentAt: messageDate,
                followUpAppliedAt: now,
              },
            });
            trackerWritePath = "created";
          } catch (error) {
            if (isDuplicateError(error)) {
              tracker = await prisma.threadTracker.update({
                where: {
                  emailAccountId_threadId_messageId: {
                    emailAccountId: emailAccount.id,
                    threadId: thread.id,
                    messageId: lastMessage.id,
                  },
                },
                data: {
                  resolved: false,
                  type: trackerType,
                  sentAt: messageDate,
                  followUpAppliedAt: now,
                },
              });
              trackerWritePath = "created-duplicate-updated";
            } else {
              throw error;
            }
          }
        }

        threadLogger.info("Stored follow-up tracker state", {
          trackerId: tracker.id,
          messageId: lastMessage.id,
          sentAt: messageDate.toISOString(),
          trackerType,
          trackerWritePath,
        });

        if (
          returnToInbox &&
          isMessageFromUser(lastMessage, emailAccount.email)
        ) {
          await attemptReminderReturn({
            provider,
            providerName,
            threadId: thread.id,
            trackerId: tracker.id,
            now,
            logger: threadLogger,
          });
        }

        let draftCreated = false;
        if (generateDraft) {
          if (isMessageFromUser(lastMessage, emailAccount.email)) {
            try {
              await generateFollowUpDraft({
                emailAccount,
                threadId: thread.id,
                messageId: lastMessage.id,
                trackerId: tracker.id,
                provider,
                logger: threadLogger,
              });
              draftCreated = true;
            } catch (draftError) {
              threadLogger.error(
                "Draft generation failed, label still applied",
                {
                  error: draftError,
                },
              );
              captureException(draftError);
            }
          } else {
            threadLogger.info(
              "Skipping follow-up draft because latest message was not sent by the user",
              { messageId: lastMessage.id },
            );
          }
        }

        if (notificationChannels.length > 0) {
          // Fire-and-forget: we try once per (threadId, messageId) and rely on
          // the ledger to skip next run. Retrying would burn provider rate
          // limits (Gmail re-labeling, Slack API) if a channel is misconfigured.
          try {
            const notificationMessage = await getNotificationMessage({
              provider,
              message: lastMessage,
              logger: threadLogger,
            });
            const { name: counterpartyName, email: counterpartyEmail } =
              resolveFollowUpCounterparty({
                trackerType,
                fromHeader: lastMessage.headers.from,
                toHeader: lastMessage.headers.to,
              });
            const notificationDeliveries = await sendFollowUpNotification({
              channels: notificationChannels,
              subject: lastMessage.subject || "(no subject)",
              counterpartyName,
              counterpartyEmail,
              trackerType,
              daysSinceSent: getElapsedBusinessDaysForDisplay({
                start: messageDate,
                end: now,
                timezone: emailAccount.timezone,
              }),
              // Provider previews are pre-truncated with no indicator; the full
              // parsed body lets each channel truncate with an ellipsis instead.
              snippet:
                emailToContent(notificationMessage, {
                  maxLength: FOLLOW_UP_SNIPPET_SOURCE_MAX_CHARS,
                  extractReply: true,
                }) ||
                lastMessage.snippet ||
                undefined,
              threadLink:
                getEmailUrlForOptionalMessage({
                  messageId: lastMessage.id,
                  threadId: thread.id,
                  emailAddress: emailAccount.email,
                  provider: providerName,
                  externalUrl: lastMessage.externalUrl,
                }) ?? undefined,
              threadLinkLabel: getOpenInMailboxLabel(providerName) ?? undefined,
              trackerId: tracker.id,
              logger: threadLogger,
            });
            if (notificationDeliveries.length > 0) {
              await prisma.threadTracker.update({
                where: { id: tracker.id },
                data: {
                  followUpNotifications: [
                    ...parseFollowUpNotificationDeliveries(
                      tracker.followUpNotifications,
                    ),
                    ...notificationDeliveries,
                  ],
                },
              });
            }
            threadLogger.info(
              "Follow-up notification delivery attempt finished",
              {
                trackerId: tracker.id,
                configuredChannelCount: notificationChannels.length,
                deliveryCount: notificationDeliveries.length,
              },
            );
          } catch (notifyError) {
            threadLogger.error(
              "Follow-up notification failed, label still applied",
              { error: notifyError },
            );
            captureException(notifyError);
          }
        }

        threadLogger.info("Processed follow-up", { draftCreated });
        processedCount++;
      } catch (error) {
        // Throttling applies to the whole mailbox: later threads would fail
        // the same way. Let the account-level rate-limit recording handle it.
        if (isEmailProviderRateLimitError({ error, provider: providerName })) {
          throw error;
        }
        errorCount++;
        threadLogger.error("Failed to process thread", { error });
        captureException(error);
      }
    }

    if (processedHistoryEntriesToCache.length > 0) {
      await cacheProcessedFollowUpHistoryIds({
        emailAccountId: emailAccount.id,
        systemType,
        entries: processedHistoryEntriesToCache,
        logger,
      });
    }

    if (pageToken) {
      if (seenPageTokens.has(pageToken)) {
        logger.warn("Stopping follow-up scan after repeated page token", {
          systemType,
        });
        break;
      }
      seenPageTokens.add(pageToken);
    }
  } while (
    pageToken &&
    scannedThreadIds.size < FOLLOW_UP_MAX_SCANNED_THREADS &&
    scannedThreadIds.size - skippedAlreadyProcessedCount - skippedMutedCount <
      FOLLOW_UP_THREAD_SCAN_LIMIT
  );

  if (pageToken && scannedThreadIds.size >= FOLLOW_UP_MAX_SCANNED_THREADS) {
    logger.warn("Stopped follow-up scan at the thread limit", {
      systemType,
      scanned: scannedThreadIds.size,
      skippedAlreadyProcessed: skippedAlreadyProcessedCount,
    });
  }

  const skippedCount =
    skippedAlreadyProcessedCount +
    skippedNoLatestMessageCount +
    skippedTooRecentCount +
    skippedAnsweredCount +
    skippedMutedCount;

  if (skippedAlreadyProcessedThreadIds.size > 0) {
    logger.info("Skipping already-processed threads", {
      systemType,
      skipped: skippedAlreadyProcessedThreadIds.size,
    });
    logger.trace("Skipped thread IDs for already-processed threads", {
      systemType,
      skippedThreadIds: [...skippedAlreadyProcessedThreadIds],
    });
  }

  logger.info("Finished processing follow-ups", {
    systemType,
    processed: processedCount,
    skipped: skippedCount,
    total: scannedThreadIds.size,
    skippedAlreadyProcessed: skippedAlreadyProcessedCount,
    skippedNoLatestMessage: skippedNoLatestMessageCount,
    skippedTooRecent: skippedTooRecentCount,
    skippedMuted: skippedMutedCount,
    ...(skipAnsweredAwaiting && { skippedAnswered: skippedAnsweredCount }),
    ...(returnToInbox && { retriedReminderReturns: retriedReturnCount }),
    errors: errorCount,
    eligibilityWindowMinutes: FOLLOW_UP_ELIGIBILITY_WINDOW_MINUTES,
    thresholdDays,
  });
}

type ProcessedFollowUpLedger = Map<
  string,
  {
    messageIds: Set<string>;
    sentAtTimes: Set<number>;
    /** An Auto Reminder whose return to the inbox failed and may retry. */
    pendingReturn?: { trackerId: string };
  }
>;

async function getProcessedFollowUpLedger({
  emailAccountId,
  threadIds,
}: {
  emailAccountId: string;
  threadIds: string[];
}): Promise<ProcessedFollowUpLedger> {
  if (threadIds.length === 0) return new Map();

  const existingTrackers = await prisma.threadTracker.findMany({
    where: {
      emailAccountId,
      threadId: { in: threadIds },
      OR: [
        { followUpAppliedAt: { not: null } },
        { followUpDraftId: { not: null } },
      ],
    },
    select: {
      id: true,
      threadId: true,
      messageId: true,
      sentAt: true,
      type: true,
      resolved: true,
      followUpAppliedAt: true,
      reminderReturnedAt: true,
      reminderReturnAttempts: true,
    },
  });

  const processedLedger: ProcessedFollowUpLedger = new Map();

  for (const tracker of existingTrackers) {
    const processed = processedLedger.get(tracker.threadId) ?? {
      messageIds: new Set<string>(),
      sentAtTimes: new Set<number>(),
    };
    processed.messageIds.add(tracker.messageId);
    if (tracker.sentAt) {
      processed.sentAtTimes.add(tracker.sentAt.getTime());
    }
    if (isPendingReminderReturn(tracker)) {
      processed.pendingReturn = { trackerId: tracker.id };
    }
    processedLedger.set(tracker.threadId, processed);
  }

  return processedLedger;
}

/**
 * A reminder that was tried and did not reach the inbox. Trackers with no
 * attempt (follow-ups from before Auto Reminders were on) never qualify, so
 * turning the setting on does not pull old conversations back.
 */
export function isPendingReminderReturn(tracker: {
  type: ThreadTrackerType;
  resolved: boolean;
  followUpAppliedAt: Date | null;
  reminderReturnedAt: Date | null;
  reminderReturnAttempts: number;
}) {
  return (
    tracker.type === ThreadTrackerType.AWAITING &&
    !tracker.resolved &&
    tracker.followUpAppliedAt !== null &&
    tracker.reminderReturnedAt === null &&
    tracker.reminderReturnAttempts >= 1 &&
    tracker.reminderReturnAttempts < MAX_REMINDER_RETURN_ATTEMPTS
  );
}

/**
 * One try at bringing a reminder back to the inbox. The tracker records the
 * attempt, and reminderReturnedAt only once something reached the inbox, so
 * a failed return is retried by later runs (isPendingReminderReturn).
 */
async function attemptReminderReturn({
  provider,
  providerName,
  threadId,
  trackerId,
  now,
  logger,
}: {
  provider: EmailProvider;
  providerName: string;
  threadId: string;
  trackerId: string;
  now: Date;
  logger: Logger;
}) {
  let surfaced = false;
  let failure: unknown;
  try {
    const result = await returnThreadToInbox({ provider, threadId, logger });
    surfaced = result.surfaced;
    if (surfaced)
      logger.info("Auto reminder returned thread to the inbox", {
        method: result.method,
      });
  } catch (error) {
    failure = error;
  }

  try {
    await prisma.threadTracker.update({
      where: { id: trackerId },
      data: {
        reminderReturnAttempts: { increment: 1 },
        ...(surfaced && { reminderReturnedAt: now }),
      },
    });
  } catch (error) {
    logger.error("Could not record the auto reminder attempt", { error });
    captureException(error);
  }

  if (failure === undefined) return;
  // Throttling stops the whole account run; the next run retries the return.
  if (isEmailProviderRateLimitError({ error: failure, provider: providerName }))
    throw failure;
  logger.error("Auto reminder could not return thread; a later run retries", {
    error: failure,
  });
  captureException(failure);
}

/** Whether the AI marked this very message as awaiting a reply. */
async function isAwaitingTrackedMessage({
  emailAccountId,
  threadId,
  messageId,
}: {
  emailAccountId: string;
  threadId: string;
  messageId: string;
}) {
  const tracker = await prisma.threadTracker.findFirst({
    where: {
      emailAccountId,
      threadId,
      messageId,
      type: ThreadTrackerType.AWAITING,
      resolved: false,
    },
    select: { id: true },
  });
  return Boolean(tracker);
}

/**
 * The other side answered a conversation that still carries Awaiting Reply:
 * drop the label and resolve the trackers so the next run skips it.
 */
async function settleAnsweredAwaitingThread({
  emailAccountId,
  threadId,
  awaitingLabelId,
  provider,
  providerName,
  logger,
}: {
  emailAccountId: string;
  threadId: string;
  awaitingLabelId: string;
  provider: EmailProvider;
  providerName: string;
  logger: Logger;
}) {
  await prisma.threadTracker.updateMany({
    where: {
      emailAccountId,
      threadId,
      type: ThreadTrackerType.AWAITING,
      resolved: false,
    },
    data: { resolved: true },
  });
  try {
    await provider.removeThreadLabel(threadId, awaitingLabelId);
  } catch (error) {
    if (isEmailProviderRateLimitError({ error, provider: providerName }))
      throw error;
    logger.warn("Could not remove Awaiting Reply from an answered thread", {
      error,
    });
  }
}

function summarizeProcessedFollowUpLedger(ledger: ProcessedFollowUpLedger) {
  let messageIdCount = 0;
  let sentAtCount = 0;

  for (const processed of ledger.values()) {
    messageIdCount += processed.messageIds.size;
    sentAtCount += processed.sentAtTimes.size;
  }

  return {
    threadCount: ledger.size,
    messageIdCount,
    sentAtCount,
  };
}

type FollowUpProcessedReason = "message-id" | "sent-at";

// sentAt is checked because Outlook can return a different provider message ID
// for the same sent message across runs, including after Mark done. The ledger
// only includes rows that already have follow-up history, so ordinary Reply Zero
// trackers still receive their first follow-up.
function getFollowUpProcessedReason({
  processedLedger,
  threadId,
  messageId,
  sentAt,
}: {
  processedLedger: ProcessedFollowUpLedger;
  threadId: string;
  messageId: string;
  sentAt: Date;
}): FollowUpProcessedReason | null {
  const processed = processedLedger.get(threadId);
  if (!processed) return null;

  if (processed.messageIds.has(messageId)) return "message-id";
  if (processed.sentAtTimes.has(sentAt.getTime())) return "sent-at";
  return null;
}

async function processLoadedFollowUpReminderAccount({
  emailAccount,
  logger,
}: {
  emailAccount: FollowUpReminderAccount;
  logger: Logger;
}): Promise<Exclude<FollowUpReminderAccountResult, "not-eligible">> {
  let recordedRetryAt: Date | undefined;
  const provider = emailAccount.account?.provider;

  try {
    await withRateLimitRecording(
      {
        emailAccountId: emailAccount.id,
        provider,
        logger,
        source: "follow-up-reminders",
        onRateLimitRecorded: (state) => {
          recordedRetryAt = state?.retryAt;
        },
      },
      async () =>
        processAccountFollowUps({
          emailAccount,
          logger,
        }),
    );
    return "success";
  } catch (error) {
    const retryAtFromError = getRetryAtFromRateLimitError(error, provider);
    const retryAt = recordedRetryAt || retryAtFromError;

    if (retryAt) {
      logger.warn(
        "Skipping follow-up reminders while provider rate limit is active",
        {
          retryAt: retryAt.toISOString(),
        },
      );
      return "rate-limited";
    }

    if (error instanceof SafeError && error.message === "No refresh token") {
      logger.warn(
        "Skipping follow-up reminders for account without refresh token",
      );
      return "error";
    }

    logger.error("Failed to process follow-up reminders for user", {
      error,
    });
    captureException(error);
    return "error";
  }
}

function getFollowUpReminderEligibilityWhere() {
  return {
    OR: [
      { followUpAwaitingReplyDays: { not: null } },
      { followUpNeedsReplyDays: { not: null } },
    ],
    ...getPremiumUserFilter(),
  };
}

function isMessageFromUser(
  message: { headers: { from: string } },
  userEmail: string,
) {
  return isSameEmailAddress(message.headers.from, userEmail);
}

function resolveFollowUpCounterparty({
  trackerType,
  fromHeader,
  toHeader,
}: {
  trackerType: ThreadTrackerType;
  fromHeader: string;
  toHeader: string;
}): { name: string; email: string } {
  // AWAITING: user emailed someone — return the recipient.
  // NEEDS_REPLY: someone emailed the user — return the sender.
  const header =
    trackerType === ThreadTrackerType.AWAITING ? toHeader : fromHeader;
  const email = extractEmailAddress(header || "") || header || "";
  const name = extractNameFromEmail(header || "") || email || "someone";
  return { name, email };
}

async function getNotificationMessage({
  provider,
  message,
  logger,
}: {
  provider: EmailProvider;
  message: ParsedMessage;
  logger: Logger;
}): Promise<ParsedMessage> {
  if (message.textPlain || message.textHtml) return message;

  // The tracker is already recorded, so the ledger skips this message on later
  // runs. A failed body fetch must not cost the notification; the provider
  // snippet is still a usable preview.
  try {
    return await provider.getMessage(message.id);
  } catch (error) {
    logger.warn("Failed to fetch follow-up notification body", { error });
    return message;
  }
}

async function shouldGenerateFollowUpDrafts(
  emailAccount: FollowUpReminderAccount,
) {
  if (env.NEXT_PUBLIC_AUTO_DRAFT_DISABLED) return false;
  if (!emailAccount.followUpAutoDraftEnabled) return false;

  const toReplyRule = await prisma.rule.findUnique({
    where: {
      emailAccountId_systemType: {
        emailAccountId: emailAccount.id,
        systemType: SystemType.TO_REPLY,
      },
    },
    select: { enabled: true, actions: { select: { type: true } } },
  });

  return isDraftRepliesEnabled(toReplyRule);
}

async function getMutedThreadIds({
  emailAccountId,
  threadIds,
}: {
  emailAccountId: string;
  threadIds: string[];
}): Promise<Set<string>> {
  if (!threadIds.length) return new Set();
  const muted = await prisma.mutedThread.findMany({
    where: { emailAccountId, threadId: { in: threadIds } },
    select: { threadId: true },
  });
  return new Set(muted.map((row) => row.threadId));
}
