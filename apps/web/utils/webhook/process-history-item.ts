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
import { sendToReplyPushNotification } from "@/utils/to-reply-push";
import { sendOtpPushNotification } from "@/utils/otp-push";
import { internalDateToDate } from "@/utils/date";

const MAX_WEBHOOK_MESSAGE_AGE_MS = 24 * 60 * 60 * 1000;

export type SharedProcessHistoryOptions = {
  provider: EmailProvider;
  isNewMessage?: boolean;
  rules: RuleWithActions[];
  hasAutomationRules: boolean;
  hasAiAccess: boolean;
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

    const isForFilebot = isFilebotEmail({
      userEmail,
      emailToCheck: parsedMessage.headers.to,
    });

    if (isForFilebot) {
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
    if (Date.now() - receivedAt.getTime() > MAX_WEBHOOK_MESSAGE_AGE_MS) {
      logger.info("Skipping. Message too old.");
      return;
    }

    // Fetch sender newsletter records (used for both unsubscribe blocking and
    // auto-categorization) and existing rule execution in parallel.
    const email = canonicalizeEmailAddress(parsedMessage.headers.from);
    const [senderRecords, hasExistingRule] = await Promise.all([
      email
        ? prisma.newsletter.findMany({
            where: {
              emailAccountId,
              email: { equals: email, mode: "insensitive" },
            },
            select: {
              id: true,
              status: true,
              categoryId: true,
            },
          })
        : [],
      actualThreadId && hasAutomationRules && hasAiAccess
        ? prisma.executedRule.findFirst({
            where: {
              emailAccountId,
              threadId: actualThreadId,
              messageId,
            },
            select: { id: true },
          })
        : null,
    ]);

    const unsubscribedSender = senderRecords.find(
      (record) => record.status === NewsletterStatus.UNSUBSCRIBED,
    );

    if (unsubscribedSender) {
      await provider.blockUnsubscribedEmail(messageId);
      logger.info("Skipping. Blocked unsubscribed email.", {
        senderId: unsubscribedSender.id,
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

    if (!hasAiAccess) {
      logger.info("Skipping. No AI access.");
      return;
    }

    // categorize a sender if we haven't already
    // this is used for category filters in ai rules
    if (emailAccount.autoCategorizeSenders && email) {
      const senderName = extractNameFromEmail(parsedMessage.headers.from);
      const displayName =
        canonicalizeEmailAddress(senderName) === email ? undefined : senderName;
      if (
        senderRecords.length === 0 ||
        senderRecords.some(({ categoryId }) => !categoryId)
      ) {
        await categorizeSender(
          email,
          emailAccount,
          provider,
          undefined,
          displayName,
        );
      }
    }

    if (hasExistingRule) {
      logger.info("Skipping rules. Rule already exists.");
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

      if (
        options.isNewMessage &&
        email !== canonicalizeEmailAddress(userEmail)
      ) {
        await sendToReplyPushNotification({
          emailAccountId,
          userId: emailAccount.userId,
          message: parsedMessage,
          results,
          logger,
        });
      }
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
    // This handles the case where we were awaiting a reply from them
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
