import { after } from "next/server";
import prisma from "@/utils/prisma";
import { runRules } from "@/utils/ai/choose-rule/run-rules";
import { categorizeSender } from "@/utils/categorize/senders/categorize";
import {
  isFilebotEmail,
  isFilebotNotificationMessage,
} from "@/utils/filebot/is-filebot-email";
import { processFilingReply } from "@/utils/drive/handle-filing-reply";
import { getFilableAttachments } from "@/utils/drive/filing-engine";
import { processAttachmentsForFiling } from "@/utils/drive/process-filing-attachments";
import { handleOutboundMessage } from "@/utils/reply-tracker/handle-outbound";
import { cleanupThreadAIDrafts } from "@/utils/reply-tracker/draft-tracking";
import { clearFollowUpLabel } from "@/utils/follow-up/labels";
import { NewsletterStatus } from "@/generated/prisma/enums";
import type { EmailAccount } from "@/generated/prisma/client";
import { canonicalizeEmailAddress, extractNameFromEmail } from "@/utils/email";
import { isIgnoredSender } from "@/utils/filter-ignored-senders";
import type { EmailProvider } from "@/utils/email/types";
import type { ParsedMessage, RuleWithActions } from "@/utils/types";
import type { EmailAccountForDrafting } from "@/utils/ai/choose-rule/choose-args";
import type { Logger } from "@/utils/logger";
import { runWithBackgroundLoggerFlush } from "@/utils/logger-flush";
import {
  captureException,
  isHandledUserKeyError,
  isKnownApiError,
  SafeError,
} from "@/utils/error";
import { logErrorWithDedupe } from "@/utils/log-error-with-dedupe";
import { sendNewMailPushNotification } from "@/utils/to-reply-push";
import type { RunRulesResult } from "@/utils/ai/choose-rule/run-rules";
import { sendOtpPushNotification } from "@/utils/otp-push";
import { internalDateToDate } from "@/utils/date";
import { muteIncomingMessages } from "@/utils/mute/mute";
import { cancelRemindersAnsweredByReply } from "@/utils/snooze/reply";
import { clearRemindersAnsweredByUser } from "@/utils/snooze/reminder-label";
import { applyThreadSplitOverride } from "@/utils/split-inbox/thread-overrides";
import { cancelScheduledEmailsOnReply } from "@/utils/scheduled-email/cancel-on-reply";
import {
  type InboundAwaitingOutcome,
  settleAwaitingReplyOnInbound,
} from "@/utils/follow-up/inbound-reply";

const MAX_WEBHOOK_MESSAGE_AGE_MS = 24 * 60 * 60 * 1000;

export type SharedProcessHistoryOptions = {
  provider: EmailProvider;
  isNewMessage?: boolean;
  rules: RuleWithActions[];
  hasAutomationRules: boolean;
  hasAiAccess: boolean;
  /**
   * The account is watched only for its All or Split notifications: no rules,
   * filing, reply tracking or learning run, only the new-mail notification.
   */
  notifyOnly?: boolean;
  emailAccount: EmailAccountForDrafting &
    Pick<
      EmailAccount,
      | "autoCategorizeSenders"
      | "filingEnabled"
      | "filingPrompt"
      | "filingConfirmationSendEmail"
      | "email"
    >;
  logger: Logger;
};

export async function processHistoryItem(
  {
    messageId,
    threadId,
    message,
  }: {
    messageId: string;
    threadId?: string;
    message?: ParsedMessage;
  },
  options: SharedProcessHistoryOptions,
) {
  const {
    provider,
    emailAccount,
    hasAutomationRules,
    hasAiAccess,
    notifyOnly = false,
    rules,
    logger,
  } = options;

  const emailAccountId = emailAccount.id;
  const userEmail = emailAccount.email;

  try {
    logger.info("Shared processor started");

    // Use pre-fetched message if provided, otherwise fetch it
    const parsedMessage = message ?? (await provider.getMessage(messageId));

    if (isIgnoredSender(parsedMessage.headers.from)) {
      logger.info("Skipping. Ignored sender.");
      return;
    }

    // Get threadId from message if not provided
    const actualThreadId = threadId || parsedMessage.threadId;

    // A conversation moved to Important or Other stays there as mail
    // arrives. Only new mail from others: Outlook also delivers updates (the
    // user moving a message in Outlook itself) and the user's sent mail.
    if (options.isNewMessage && !provider.isSentMessage(parsedMessage)) {
      try {
        await applyThreadSplitOverride({
          emailAccountId,
          provider,
          message: { ...parsedMessage, threadId: actualThreadId },
          logger,
        });
      } catch (error) {
        logger.warn("Couldn't keep a moved conversation in its split", {
          error,
        });
      }
    }

    const hasExistingRule = actualThreadId
      ? await prisma.executedRule.findFirst({
          where: {
            emailAccountId,
            threadId: actualThreadId,
            messageId,
          },
          select: { id: true },
        })
      : null;

    if (hasExistingRule) {
      logger.info("Skipping rules. Rule already exists.");
    }

    const isForFilebot = isFilebotEmail({
      userEmail,
      emailToCheck: parsedMessage.headers.to,
    });

    if (isForFilebot) {
      if (notifyOnly) return;
      logger.info("Processing filebot reply.");
      return processFilingReply({
        message: parsedMessage,
        emailAccountId,
        userEmail,
        emailProvider: provider,
        emailAccount,
        logger,
      });
    }

    const isOutbound = provider.isSentMessage(parsedMessage);

    logger.info("Message direction check", {
      isOutbound,
      labelIds: parsedMessage.labelIds,
    });
    logger.trace("Message direction details", {
      from: parsedMessage.headers.from,
      to: parsedMessage.headers.to,
    });

    if (isOutbound) {
      // The user answered: a conversation a reminder returned is dealt with.
      // Fenced on the send time, because a sent message is delivered again on
      // updates (on Outlook, adding the Reminder label to it is one) and on
      // catch-up; only a message sent after the return clears the mark. Runs
      // for notify-only accounts too, which can have returned reminders.
      if (actualThreadId)
        await clearRemindersAnsweredByUser({
          provider,
          emailAccountId,
          threadId: actualThreadId,
          sentAt: internalDateToDate(parsedMessage.internalDate, {
            fallbackToNow: false,
          }),
          logger,
        });

      if (notifyOnly) return;
      if (
        isFilebotNotificationMessage({
          userEmail,
          from: parsedMessage.headers.from,
          to: parsedMessage.headers.to,
          replyTo: parsedMessage.headers["reply-to"],
        })
      ) {
        logger.info("Skipping. Filebot notification message.");
        return;
      }

      await handleOutboundMessage({
        emailAccount,
        message: parsedMessage,
        provider,
        logger,
      });
      return;
    }

    // Preserve sent-message tracking and filebot replies when catching up old mail.
    const receivedAt = internalDateToDate(parsedMessage.internalDate, {
      fallbackToNow: false,
    });

    // Someone else replied: "only if no reply" reminders on this conversation
    // are no longer needed. Runs before the age check so catch-up still counts.
    if (actualThreadId) {
      try {
        await cancelRemindersAnsweredByReply({
          emailAccountId,
          threadId: actualThreadId,
          receivedAt,
          from: parsedMessage.headers.from,
          ownerEmail: userEmail,
          logger,
        });
      } catch (error) {
        logger.error("Error cancelling reminders answered by a reply", {
          error,
        });
        captureException(error, { emailAccountId });
      }
    }

    const tooOld =
      Date.now() - receivedAt.getTime() > MAX_WEBHOOK_MESSAGE_AGE_MS;

    // A reply to a muted conversation is filed away read and skips rules,
    // cold email checks and push notifications. Checked before the age cut so
    // replies that arrived during an outage are filed away too. Outlook's
    // "updated" notifications reach here as well: a reply filed once carries
    // the Muted label and is left where the user puts it, but it still skips
    // the rules below.
    const mutedMessageIds = await muteIncomingMessages({
      emailAccountId,
      provider,
      messages: [parsedMessage],
      logger,
    }).catch((error) => {
      // A failed check must not stop the mail from being processed.
      logger.warn("Muted conversation check failed", { error });
      return new Set<string>();
    });
    const muted = mutedMessageIds.has(parsedMessage.id);

    // A reply in a muted conversation is still their reply, so it cancels
    // "Cancel if they reply first" sends and settles Awaiting Reply too.
    let awaitingOutcome: InboundAwaitingOutcome = "none";
    if (!tooOld) {
      // "Cancel if they reply first" needs no AI, so it runs before that gate.
      try {
        await cancelScheduledEmailsOnReply({
          emailAccountId,
          ownerEmail: userEmail,
          threadId: actualThreadId,
          message: parsedMessage,
          logger,
        });
      } catch (error) {
        logger.error("Error cancelling scheduled sends on reply", { error });
        captureException(error, { emailAccountId });
      }

      // Clearing Awaiting Reply on a reply also needs no AI when the rules
      // that would otherwise do it are not going to run.
      try {
        awaitingOutcome = await settleAwaitingReplyOnInbound({
          emailAccountId,
          ownerEmail: userEmail,
          threadId: actualThreadId,
          message: parsedMessage,
          receivedAt,
          provider,
          conversationRulesRun: Boolean(
            !muted && !hasExistingRule && hasAutomationRules && hasAiAccess,
          ),
          logger,
        });
      } catch (error) {
        logger.error("Error settling awaiting reply on inbound", { error });
        captureException(error, { emailAccountId });
      }
    }

    if (muted) {
      logger.info("Skipping. Reply to a muted conversation.");
      return;
    }

    if (tooOld) {
      logger.info("Skipping. Message too old.");
      return;
    }

    if (awaitingOutcome === "reminder-copy") {
      logger.info(
        "Skipping. Returned reminder copy of the user's own message.",
      );
      return;
    }

    // check if unsubscribed
    const email = canonicalizeEmailAddress(parsedMessage.headers.from);
    const sender = await prisma.newsletter.findFirst({
      where: {
        emailAccountId,
        email: { equals: email, mode: "insensitive" },
        status: NewsletterStatus.UNSUBSCRIBED,
      },
    });

    if (sender) {
      // No notification either way; blocking is part of the processing a
      // notify-only account does not get.
      if (notifyOnly) return;
      await provider.blockUnsubscribedEmail(messageId);
      logger.info("Skipping. Blocked unsubscribed email.", {
        senderId: sender.id,
        receivedAt: Number.isFinite(receivedAt.getTime())
          ? receivedAt.toISOString()
          : null,
      });
      return;
    }

    try {
      await sendOtpPushNotification({
        emailAccountId,
        userId: emailAccount.userId,
        message: parsedMessage,
        logger,
      });
    } catch (error) {
      logger.warn("OTP push notification processing failed", { error });
    }

    // The account's notification mode decides; with no rules run only All
    // and Split can notify.
    const notifyNewMail = async (results: RunRulesResult[]) => {
      if (
        !options.isNewMessage ||
        email === canonicalizeEmailAddress(userEmail)
      )
        return;
      await sendNewMailPushNotification({
        emailAccountId,
        userId: emailAccount.userId,
        message: parsedMessage,
        results,
        provider,
        logger,
      });
    };

    if (!hasAiAccess || notifyOnly) {
      logger.info(
        notifyOnly
          ? "Skipping. Watched for notifications only."
          : "Skipping. No AI access.",
      );
      await notifyNewMail([]);
      return;
    }

    // categorize a sender if we haven't already
    // this is used for category filters in ai rules
    if (emailAccount.autoCategorizeSenders && email) {
      const sender = email;
      const senderName = extractNameFromEmail(parsedMessage.headers.from);
      const displayName =
        canonicalizeEmailAddress(senderName) === sender
          ? undefined
          : senderName;
      const existingSenders = await prisma.newsletter.findMany({
        where: {
          emailAccountId,
          email: { equals: sender, mode: "insensitive" },
        },
        select: { categoryId: true },
      });
      if (
        existingSenders.length === 0 ||
        existingSenders.some(({ categoryId }) => !categoryId)
      ) {
        await categorizeSender(
          sender,
          emailAccount,
          provider,
          undefined,
          displayName,
        );
      }
    }

    logger.info("Pre-rules check", { hasAutomationRules, hasAiAccess });

    if (!hasExistingRule && hasAutomationRules && hasAiAccess) {
      logger.info("Running rules...");

      const results = await runRules({
        provider,
        message: parsedMessage,
        rules,
        emailAccount,
        isTest: false,
        modelType: "default",
        logger,
      });

      await notifyNewMail(results);
    } else {
      await notifyNewMail([]);
    }

    // Process attachments for document filing (runs in parallel with rules if both enabled)
    if (
      emailAccount.filingEnabled &&
      emailAccount.filingPrompt &&
      hasAiAccess
    ) {
      after(() =>
        runWithBackgroundLoggerFlush({
          logger,
          task: async () => {
            const extractableAttachments = getFilableAttachments(parsedMessage);

            if (extractableAttachments.length > 0) {
              logger.info("Processing attachments for filing", {
                count: extractableAttachments.length,
              });

              await processAttachmentsForFiling({
                attachments: extractableAttachments,
                emailAccount: {
                  ...emailAccount,
                  filingEnabled: emailAccount.filingEnabled,
                  filingPrompt: emailAccount.filingPrompt,
                  filingConfirmationSendEmail:
                    emailAccount.filingConfirmationSendEmail,
                  email: emailAccount.email,
                },
                message: parsedMessage,
                emailProvider: provider,
                logger,
              });
            }
          },
          extra: { operation: "process-attachments" },
        }),
      );
    }

    // Remove follow-up label if present (they replied, so follow-up no longer needed)
    // This handles the case where we were awaiting a reply from them. Skipped
    // when settled above, or when the message is the user's own.
    if (awaitingOutcome !== "cleared" && awaitingOutcome !== "own-message") {
      try {
        await clearFollowUpLabel({
          emailAccountId,
          threadId: actualThreadId,
          triggerMessageId: parsedMessage.id,
          provider,
          logger,
        });
      } catch (error) {
        logger.error("Error removing follow-up label on inbound", { error });
        captureException(error, { emailAccountId });
      }
    }

    // Clean up old AI drafts (runs after response to avoid slowing down processing)
    // Excludes drafts for the current message since rules may have just created one
    if (actualThreadId) {
      after(() =>
        runWithBackgroundLoggerFlush({
          logger,
          task: async () => {
            try {
              await cleanupThreadAIDrafts({
                threadId: actualThreadId,
                emailAccountId,
                provider,
                logger,
                excludeMessageId: messageId,
              });
            } catch (error) {
              logger.error("Error during inbound thread draft cleanup", {
                error,
              });
              captureException(error, { emailAccountId });
            }
          },
          extra: { operation: "cleanup-thread-ai-drafts" },
        }),
      );
    }
  } catch (error: unknown) {
    // Handle provider-specific "not found" errors
    if (error instanceof Error) {
      const isGoogleNotFound =
        error.message === "Requested entity was not found.";

      // Outlook can return ErrorItemNotFound code or "not found in the store" message
      const err = error as { code?: string };
      const isOutlookNotFound =
        err?.code === "ErrorItemNotFound" ||
        err?.code === "itemNotFound" ||
        error.message.includes("ItemNotFound") ||
        error.message.includes("not found in the store") ||
        error.message.includes("ResourceNotFound");

      if (isGoogleNotFound || isOutlookNotFound) {
        logger.info("Message not found");
        return;
      }
    }

    if (error instanceof SafeError) {
      logger.info("Skipping. Known processing error.");
      return;
    }

    await logErrorWithDedupe({
      logger,
      message: "Error processing message",
      error,
      level:
        isKnownApiError(error) || isHandledUserKeyError(error)
          ? "warn"
          : "error",
      dedupeKeyParts: {
        scope: "webhook/process-history-item",
        emailAccountId,
      },
    });
    throw error;
  }
}
