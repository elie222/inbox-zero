import type { EmailAccountWithAI } from "@/utils/llms/types";
import type { ParsedMessage } from "@/utils/types";
import { aiDetermineThreadStatus } from "@/utils/ai/reply/determine-thread-status";
import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import { internalDateToDate, sortByInternalDate } from "@/utils/date";
import type { EmailProvider } from "@/utils/email/types";
import {
  applyThreadStatusLabel,
  removeConflictingThreadStatusLabels,
} from "./label-helpers";
import {
  messageFailsStatusRuleConditions,
  type StatusRuleConditions,
  updateThreadTrackers,
} from "@/utils/reply-tracker/handle-conversation-status";
import { getSendAsEmails, isSentByUser } from "@/utils/email/send-as";
import {
  CONVERSATION_STATUS_TYPES,
  type ConversationStatus,
  isConversationStatusType,
} from "@/utils/reply-tracker/conversation-status-config";
import type { SystemType } from "@/generated/prisma/enums";
import {
  acquireOutboundThreadStatusLock,
  clearOutboundThreadStatusLock,
  markOutboundThreadStatusProcessed,
} from "@/utils/redis/outbound-thread-status";
import {
  buildThreadStatusMessagesForLLM,
  excludeAssistantMessages,
} from "@/utils/reply-tracker/thread-status-context";
import { isFilebotConversationMessage } from "@/utils/filebot/is-filebot-email";

export async function handleOutboundReply({
  emailAccount,
  message,
  provider,
  logger,
}: {
  emailAccount: EmailAccountWithAI;
  message: ParsedMessage;
  provider: EmailProvider;
  logger: Logger;
}) {
  logger = logger.with({
    email: emailAccount.email,
    messageId: message.id,
    threadId: message.threadId,
  });

  if (
    isFilebotConversationMessage({ userEmail: emailAccount.email, message })
  ) {
    logger.info("Skipping. Filing assistant message.");
    return;
  }

  const enabledStatusRules = await getEnabledStatusRules({
    emailAccountId: emailAccount.id,
  });
  if (!enabledStatusRules.length) {
    logger.info("Outbound reply tracking disabled, skipping.");
    return;
  }

  const idempotencyKey = {
    emailAccountId: emailAccount.id,
    threadId: message.threadId,
    messageId: message.id,
  };

  const lockToken = await acquireOutboundThreadStatusLock(idempotencyKey);
  if (!lockToken) {
    logger.info(
      "Outbound thread status already processed or currently processing, skipping.",
    );
    return;
  }

  let processedSuccessfully = false;

  try {
    logger.info("Determining thread status for outbound message");

    const threadMessages = await provider.getThreadMessages(message.threadId);
    if (!threadMessages?.length) {
      logger.error("No thread messages found, cannot proceed.");
      return;
    }

    const { isLatest, sortedMessages } = isMessageLatestInThread(
      message,
      excludeAssistantMessages({
        messages: threadMessages,
        userEmail: emailAccount.email,
      }),
    );
    if (!isLatest) {
      logger.info(
        "Outbound message is not the latest in the thread, proceeding anyway.",
        {
          processingMessageId: message.id,
          actualLatestMessageId: sortedMessages.at(-1)?.id,
        },
      );
    }

    const threadMessagesForLLM =
      buildThreadStatusMessagesForLLM(sortedMessages);

    if (!threadMessagesForLLM.length) {
      logger.error("No messages for AI analysis");
      return;
    }

    const aiResult = await aiDetermineThreadStatus({
      emailAccount,
      threadMessages: threadMessagesForLLM,
      userSentLastEmail: true,
    });

    logger.info("AI determined thread status", { status: aiResult.status });

    const statusRule = enabledStatusRules.find(
      (rule) => rule.systemType === aiResult.status,
    );
    if (!statusRule) {
      logger.info(
        "Rule for determined status is disabled, skipping label application",
        { status: aiResult.status },
      );
      return;
    }

    // Status rule conditions describe the other party, so they're checked
    // against the latest message from them. A thread with no other sender
    // falls back to the user's own message.
    const conditionMessage = hasOwnConditions(statusRule)
      ? ((await findLatestCorrespondentMessage({
          sortedMessages,
          emailAccount,
          provider,
          logger,
        })) ?? message)
      : null;
    if (
      conditionMessage &&
      (await messageFailsStatusRuleConditions(statusRule, conditionMessage))
    ) {
      logger.info(
        "Thread does not meet the determined status rule's conditions, clearing the previous status",
        { status: aiResult.status },
      );
      await Promise.all([
        removeConflictingThreadStatusLabels({
          emailAccountId: emailAccount.id,
          threadId: message.threadId,
          systemType: aiResult.status,
          provider,
          logger,
        }),
        updateThreadTrackers({
          emailAccountId: emailAccount.id,
          threadId: message.threadId,
          messageId: message.id,
          sentAt: internalDateToDate(message.internalDate),
          status: null,
        }),
      ]);
      processedSuccessfully = true;
      return;
    }

    await Promise.all([
      applyThreadStatusLabel({
        emailAccountId: emailAccount.id,
        threadId: message.threadId,
        messageId: message.id,
        systemType: aiResult.status,
        provider,
        logger,
      }),
      updateThreadTrackers({
        emailAccountId: emailAccount.id,
        threadId: message.threadId,
        messageId: message.id,
        sentAt: internalDateToDate(message.internalDate),
        status: aiResult.status,
      }),
    ]);

    processedSuccessfully = true;
  } finally {
    if (processedSuccessfully) {
      const markedAsProcessed = await markOutboundThreadStatusProcessed({
        ...idempotencyKey,
        lockToken,
      }).catch((error) => {
        logger.error("Failed to mark outbound thread status as processed", {
          error,
        });
        return false;
      });
      if (!markedAsProcessed) {
        logger.warn(
          "Skipped marking outbound thread status as processed because lock was no longer owned.",
        );
      }
    } else {
      const lockCleared = await clearOutboundThreadStatusLock({
        ...idempotencyKey,
        lockToken,
      }).catch((error) => {
        logger.error("Failed to clear outbound thread status lock", { error });
        return false;
      });
      if (!lockCleared) {
        logger.warn(
          "Skipped clearing outbound thread status lock because lock was no longer owned.",
        );
      }
    }
  }
}

type StatusRule = StatusRuleConditions & { systemType: ConversationStatus };

async function getEnabledStatusRules({
  emailAccountId,
}: {
  emailAccountId: string;
}): Promise<StatusRule[]> {
  const enabledRules = await prisma.rule.findMany({
    where: {
      emailAccountId,
      systemType: { in: CONVERSATION_STATUS_TYPES },
      enabled: true,
    },
    select: {
      systemType: true,
      groupId: true,
      from: true,
      to: true,
      subject: true,
      body: true,
      instructions: true,
      conditionalOperator: true,
    },
  });
  return enabledRules.filter(
    (
      rule: StatusRuleConditions & { systemType: SystemType | null },
    ): rule is StatusRule => isConversationStatusType(rule.systemType),
  );
}

function hasOwnConditions(rule: StatusRuleConditions) {
  return !!(rule.groupId || rule.from || rule.to || rule.subject || rule.body);
}

async function findLatestCorrespondentMessage({
  sortedMessages,
  emailAccount,
  provider,
  logger,
}: {
  sortedMessages: ParsedMessage[];
  emailAccount: EmailAccountWithAI;
  provider: EmailProvider;
  logger: Logger;
}) {
  const sendAsEmails = await getSendAsEmails({
    provider,
    userEmail: emailAccount.email,
    logger,
  });
  const userEmails = [emailAccount.email, ...sendAsEmails];

  return sortedMessages.findLast(
    (message) => !isSentByUser({ message, userEmails, provider }),
  );
}

function isMessageLatestInThread(
  message: ParsedMessage,
  threadMessages: ParsedMessage[],
): { isLatest: boolean; sortedMessages: ParsedMessage[] } {
  if (!threadMessages.length) return { isLatest: false, sortedMessages: [] }; // Should not happen if called correctly

  const sortedMessages = [...threadMessages].sort(sortByInternalDate());
  const actualLatestMessage = sortedMessages.at(-1);

  return {
    isLatest: actualLatestMessage?.id === message.id,
    sortedMessages,
  };
}
