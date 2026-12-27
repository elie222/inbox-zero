import {
  ExecutedActionStatus,
  ExecutedRuleStatus,
  ScheduledActionStatus,
} from "@/generated/prisma/enums";
import type { ScheduledAction } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import { getEmailAccountWithAiAndTokens } from "@/utils/user/get";
import { runActionFunction } from "@/utils/ai/actions";
import type {
  ActionExecutionEmailAccount,
  ActionItem,
  EmailForAction,
} from "@/utils/ai/types";
import type { EmailProvider } from "@/utils/email/types";
import {
  unfinishedActionFilter,
  getActionResultError,
  getSentMessageIds,
  isActionResultSkipped,
  normalizeActionExecutionError,
  persistExecutedActionOutcome,
} from "@/utils/ai/executed-action-outcome";
import { isSendingActionType } from "@/utils/ai/sending-action";

const MODULE = "scheduled-actions-executor";

/**
 * Execute a scheduled action
 */
export async function executeScheduledAction(
  scheduledAction: ScheduledAction,
  client: EmailProvider,
  logger: Logger,
) {
  const log = logger.with({
    module: MODULE,
    scheduledActionId: scheduledAction.id,
    actionType: scheduledAction.actionType,
    messageId: scheduledAction.messageId,
  });

  log.info("Executing scheduled action");

  try {
    const emailAccount = await getEmailAccountWithAiAndTokens({
      emailAccountId: scheduledAction.emailAccountId,
    });
    if (!emailAccount) {
      throw new Error("Email account not found");
    }

    const emailMessage = await validateEmailState(client, scheduledAction, log);
    if (!emailMessage) {
      await markActionCompleted(
        scheduledAction.id,
        null,
        log,
        "Email no longer exists",
      );
      await checkAndCompleteExecutedRule(scheduledAction.executedRuleId, log);
      return { success: true, reason: "Email no longer exists" };
    }

    const actionItem: ActionItem = {
      id: scheduledAction.id, // Use scheduled action ID temporarily
      type: scheduledAction.actionType,
      label: scheduledAction.label,
      labelId: scheduledAction.labelId,
      subject: scheduledAction.subject,
      content: scheduledAction.content,
      to: scheduledAction.to,
      cc: scheduledAction.cc,
      bcc: scheduledAction.bcc,
      url: scheduledAction.url,
      folderName: scheduledAction.folderName,
      folderId: scheduledAction.folderId,
      staticAttachments: scheduledAction.staticAttachments,
      selectedAttachments: scheduledAction.selectedAttachments,
    };

    const executedAction = await executeDelayedAction({
      client,
      actionItem,
      emailMessage,
      emailAccount: {
        email: emailAccount.email,
        userId: emailAccount.userId,
        id: emailAccount.id,
      },
      scheduledAction,
      log,
    });

    await markActionCompleted(scheduledAction.id, executedAction?.id, log);
    await checkAndCompleteExecutedRule(scheduledAction.executedRuleId, log);

    log.info("Successfully executed scheduled action", {
      scheduledActionId: scheduledAction.id,
      executedActionId: executedAction?.id,
    });

    return { success: true, executedActionId: executedAction?.id };
  } catch (error: unknown) {
    log.error("Failed to execute scheduled action", {
      scheduledActionId: scheduledAction.id,
      error,
    });

    await markActionFailed(scheduledAction.id, error, log);
    await checkAndCompleteExecutedRule(scheduledAction.executedRuleId, log);
    return { success: false, error };
  }
}

/**
 * Validate that the email still exists and return current state
 */
async function validateEmailState(
  client: EmailProvider,
  scheduledAction: ScheduledAction,
  log: Logger,
): Promise<EmailForAction | null> {
  try {
    const message = await client.getMessage(scheduledAction.messageId);

    if (!message) {
      log.info("Email no longer exists", {
        messageId: scheduledAction.messageId,
        scheduledActionId: scheduledAction.id,
      });
      return null;
    }

    const emailForAction: EmailForAction = {
      externalUrl: message.externalUrl,
      threadId: message.threadId,
      id: message.id,
      headers: message.headers,
      textPlain: message.textPlain || "",
      textHtml: message.textHtml || "",
      snippet: message.snippet || "",
      attachments: message.attachments || [],
      internalDate: message.internalDate,
    };

    return emailForAction;
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.message === "Requested entity was not found."
    ) {
      log.info("Email not found during validation", {
        messageId: scheduledAction.messageId,
        scheduledActionId: scheduledAction.id,
      });
      return null;
    }

    throw error;
  }
}

/**
 * Execute the delayed action using existing action execution logic
 */
async function executeDelayedAction({
  client,
  actionItem,
  emailMessage,
  emailAccount,
  scheduledAction,
  log,
}: {
  client: EmailProvider;
  actionItem: ActionItem;
  emailMessage: EmailForAction;
  emailAccount: ActionExecutionEmailAccount;
  scheduledAction: ScheduledAction;
  log: Logger;
}) {
  const executedAction = await prisma.executedAction.create({
    data: {
      type: actionItem.type,
      label: actionItem.label,
      labelId: actionItem.labelId,
      subject: actionItem.subject,
      content: actionItem.content,
      to: actionItem.to,
      cc: actionItem.cc,
      bcc: actionItem.bcc,
      url: actionItem.url,
      folderName: actionItem.folderName,
      folderId: actionItem.folderId,
      staticAttachments: actionItem.staticAttachments ?? undefined,
      selectedAttachments: actionItem.selectedAttachments ?? undefined,
      executedRuleId: scheduledAction.executedRuleId,
      ...(isSendingActionType(actionItem.type)
        ? { executionStartedAt: new Date() }
        : {}),
    },
  });

  const executedRule = await prisma.executedRule.findUnique({
    where: { id: scheduledAction.executedRuleId },
    include: {
      actionItems: true,
    },
  });

  if (!executedRule) {
    throw new Error(`ExecutedRule ${scheduledAction.executedRuleId} not found`);
  }

  const email: EmailForAction = {
    externalUrl: emailMessage.externalUrl,
    id: emailMessage.id,
    threadId: emailMessage.threadId,
    headers: emailMessage.headers,
    textPlain: emailMessage.textPlain,
    textHtml: emailMessage.textHtml,
    snippet: emailMessage.snippet,
    attachments: emailMessage.attachments,
    internalDate: emailMessage.internalDate,
  };

  log.info("Executing delayed action", {
    actionType: executedAction.type,
    executedActionId: executedAction.id,
    messageId: email.id,
  });

  let actionResult: unknown;
  try {
    actionResult = await runActionFunction({
      client,
      email,
      action: executedAction,
      emailAccount,
      executedRule,
      logger: log,
    });
  } catch (error) {
    await persistExecutedActionOutcome({
      actionId: executedAction.id,
      status: ExecutedActionStatus.FAILED,
      error: normalizeActionExecutionError(error),
      sentMessageIds: getSentMessageIds(error),
      logger: log,
    });
    throw error;
  }

  if (isActionResultSkipped(actionResult)) {
    await persistExecutedActionOutcome({
      actionId: executedAction.id,
      status: ExecutedActionStatus.SKIPPED,
      error: null,
      logger: log,
    });
    log.info("Skipped delayed action", {
      actionType: executedAction.type,
      executedActionId: executedAction.id,
    });
    return executedAction;
  }

  const actionResultError = getActionResultError(
    executedAction.type,
    actionResult,
  );
  if (actionResultError) {
    await persistExecutedActionOutcome({
      actionId: executedAction.id,
      status: ExecutedActionStatus.FAILED,
      error: actionResultError,
      logger: log,
    });
    throw Object.assign(new Error(actionResultError.message), {
      code: actionResultError.code,
    });
  }

  await persistExecutedActionOutcome({
    actionId: executedAction.id,
    status: ExecutedActionStatus.SUCCEEDED,
    error: null,
    sentMessageIds: getSentMessageIds(actionResult),
    logger: log,
  });

  log.info("Successfully executed delayed action", {
    actionType: executedAction.type,
    executedActionId: executedAction.id,
  });

  return executedAction;
}

/**
 * Mark scheduled action as completed
 */
async function markActionCompleted(
  scheduledActionId: string,
  executedActionId: string | null | undefined,
  log: Logger,
  reason?: string,
) {
  await prisma.scheduledAction.update({
    where: { id: scheduledActionId },
    data: {
      status: ScheduledActionStatus.COMPLETED,
      executedAt: new Date(),
      executedActionId: executedActionId || undefined,
    },
  });

  log.info("Marked scheduled action as completed", {
    scheduledActionId,
    executedActionId,
    reason,
  });
}

/**
 * Mark scheduled action as failed
 */
async function markActionFailed(
  scheduledActionId: string,
  error: unknown,
  log: Logger,
) {
  await prisma.scheduledAction.update({
    where: { id: scheduledActionId },
    data: {
      status: ScheduledActionStatus.FAILED,
    },
  });

  log.warn("Marked scheduled action as failed", {
    scheduledActionId,
    error,
  });
}

/**
 * Check if all scheduled actions for an ExecutedRule are complete
 * and update the ExecutedRule status accordingly
 */
export async function checkAndCompleteExecutedRule(
  executedRuleId: string,
  log: Logger,
) {
  const pendingActions = await prisma.scheduledAction.count({
    where: {
      executedRuleId,
      status: {
        in: [ScheduledActionStatus.PENDING, ScheduledActionStatus.EXECUTING],
      },
    },
  });

  if (pendingActions === 0) {
    const failedActions = await prisma.scheduledAction.count({
      where: {
        executedRuleId,
        status: ScheduledActionStatus.FAILED,
      },
    });

    if (failedActions > 0) {
      await prisma.executedRule.update({
        where: { id: executedRuleId },
        data: {
          status: ExecutedRuleStatus.ERROR,
          reason: "One or more scheduled actions failed",
        },
      });

      log.info("ExecutedRule errored - some scheduled actions failed", {
        executedRuleId,
        failedActions,
      });
    } else {
      // A delayed success cannot resolve an earlier failure of an immediate action.
      const completed = await prisma.executedRule.updateMany({
        where: {
          id: executedRuleId,
          status: ExecutedRuleStatus.APPLYING,
          actionItems: { none: unfinishedActionFilter },
        },
        data: { status: ExecutedRuleStatus.APPLIED },
      });
      if (!completed.count) {
        // A missing outcome can still be in flight. Only a recorded failure
        // should make this rule available for retry.
        await prisma.executedRule.updateMany({
          where: {
            id: executedRuleId,
            status: ExecutedRuleStatus.APPLYING,
            actionItems: {
              some: { executionStatus: ExecutedActionStatus.FAILED },
            },
          },
          data: { status: ExecutedRuleStatus.ERROR },
        });
        return;
      }

      log.info("Completed ExecutedRule - all scheduled actions finished", {
        executedRuleId,
      });
    }
  }
}
