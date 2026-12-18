import type { gmail_v1 } from "@googleapis/gmail";
import type { ProcessHistoryOptions } from "@/utils/webhook/google/types";
import { HistoryEventType } from "@/utils/webhook/google/types";
import { createEmailProvider } from "@/utils/email/provider";
import { handleLabelRemovedEvent } from "@/utils/webhook/google/process-label-removed-event";
import { handleLabelAddedEvent } from "@/utils/webhook/google/process-label-added-event";
import { processHistoryItem as processHistoryItemShared } from "@/utils/webhook/process-history-item";
import { withMessageProcessingLock } from "@/utils/redis/message-processing";
import { GmailLabel } from "@/utils/gmail/label";
import type { Logger } from "@/utils/logger";

export async function processHistoryItem(
  historyItem: {
    type: HistoryEventType;
    item:
      | gmail_v1.Schema$HistoryMessageAdded
      | gmail_v1.Schema$HistoryLabelAdded
      | gmail_v1.Schema$HistoryLabelRemoved;
    bulkRemovedLabelIds?: Set<string>;
  },
  options: ProcessHistoryOptions,
  logger: Logger,
) {
  const {
    emailAccount,
    hasAutomationRules,
    hasAiAccess,
    notifyOnly,
    rules,
    spamLearnedThreadIds,
  } = options;
  const { type, item, bulkRemovedLabelIds } = historyItem;
  const messageId = item.message?.id;
  const threadId = item.message?.threadId;
  const emailAccountId = emailAccount.id;

  if (!messageId || !threadId) return;
  // Kept watched only for new-mail notifications: label changes teach the
  // assistant, which this account does not run.
  if (notifyOnly && type !== HistoryEventType.MESSAGE_ADDED) return;

  logger.info("Gmail history item received", {
    eventType: type,
    labelIds: item.message?.labelIds,
  });

  const provider =
    options.provider ??
    (await createEmailProvider({
      emailAccountId,
      provider: "google",
      logger,
    }));

  const lockAndProcessShared = async () => {
    const result = await withMessageProcessingLock(
      { userEmail: emailAccount.email, messageId },
      () =>
        processHistoryItemShared(
          { messageId, threadId },
          {
            provider,
            isNewMessage: type === HistoryEventType.MESSAGE_ADDED,
            emailAccount,
            hasAutomationRules,
            hasAiAccess,
            notifyOnly,
            rules,
            logger,
          },
        ),
    );
    if (result.skipped)
      logger.info("Skipping. Message already being processed.");
  };

  // Handle Google-specific label events
  if (type === HistoryEventType.LABEL_REMOVED) {
    const labelRemovedItem = item as gmail_v1.Schema$HistoryLabelRemoved;
    if (labelRemovedItem.labelIds?.includes(GmailLabel.SPAM)) {
      spamLearnedThreadIds.delete(threadId);
    }

    logger.info("Processing label removed event for learning");
    return handleLabelRemovedEvent(
      labelRemovedItem,
      {
        emailAccount,
        provider,
        bulkRemovedLabelIds,
      },
      logger,
    );
  } else if (type === HistoryEventType.LABEL_ADDED) {
    const labelAddedItem = item as gmail_v1.Schema$HistoryLabelAdded;

    if (labelAddedItem.labelIds?.includes(GmailLabel.SENT)) {
      return lockAndProcessShared();
    }

    logger.info("Processing label added event for learning");
    return handleLabelAddedEvent(
      labelAddedItem,
      {
        emailAccount,
        provider,
        spamLearnedThreadIds,
      },
      logger,
    );
  }

  return lockAndProcessShared();
}
