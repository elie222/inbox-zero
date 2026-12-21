import type { EmailProvider } from "@/utils/email/types";
import { REMINDER_LABEL } from "@/utils/label";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";

/**
 * How long after an archive or trash an unarchive or restore from trash still
 * counts as undoing it, and so brings the "Reminder" tag back.
 */
export const REMINDER_UNDO_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * A reminder that returned a conversation leaves the app's Reminder label on
 * its latest message, so the row shows a "Reminder" tag and the Reminders
 * split lists it. The label goes once the conversation is archived or answered.
 */
export async function markReturnedReminder({
  provider,
  snoozedThreadId,
  threadId,
  logger,
}: {
  provider: EmailProvider;
  snoozedThreadId: string;
  threadId: string;
  logger: Logger;
}) {
  try {
    const message = await provider.getLatestMessageInThread(threadId);
    if (!message) return false;
    // Recorded first: a label without a record could never be cleared.
    await prisma.snoozedThread.update({
      where: { id: snoozedThreadId },
      data: {
        reminderLabelMessageId: message.id,
        reminderReturnedAt: new Date(),
        reminderClearedAt: null,
      },
    });
    const label = await getOrCreateReminderLabel(provider);
    await labelReminderMessage(provider, message.id, label.id);
    return true;
  } catch (error) {
    // The thread is already back in the inbox; the tag is a nicety.
    logger.warn("Failed to mark returned reminder", {
      error,
      snoozedThreadId,
    });
    return false;
  }
}

/**
 * The user sent a message in the conversation after the reminder returned it,
 * so the reminder is dealt with for good. Only messages sent after the return
 * count: a repeated or late delivery of an earlier sent message, or an update
 * to one (such as the label this feature adds), leaves the mark alone.
 */
export async function clearRemindersAnsweredByUser({
  provider,
  emailAccountId,
  threadId,
  sentAt,
  logger,
}: {
  provider: EmailProvider;
  emailAccountId: string;
  threadId: string;
  sentAt: Date;
  logger: Logger;
}) {
  if (!Number.isFinite(sentAt.getTime())) return [];
  try {
    const marked = await prisma.snoozedThread.findMany({
      where: {
        emailAccountId,
        threadId,
        reminderLabelMessageId: { not: null },
        reminderReturnedAt: { lt: sentAt },
      },
      select: { id: true, threadId: true, reminderLabelMessageId: true },
    });
    const claimed: typeof marked = [];
    for (const row of marked) {
      // Fenced on the marked message, so a newer return keeps its own mark.
      const { count } = await prisma.snoozedThread.updateMany({
        where: {
          id: row.id,
          reminderLabelMessageId: row.reminderLabelMessageId,
        },
        data: { reminderLabelMessageId: null, reminderClearedAt: null },
      });
      if (count) claimed.push(row);
    }
    return await removeReminderLabel(provider, claimed, logger);
  } catch (error) {
    logger.warn("Failed to clear answered reminders", { error });
    return [];
  }
}

/**
 * Archiving or trashing a conversation a reminder returned ends its "Reminder"
 * mark. The mark is only set aside, so undoing the archive soon after puts it
 * back (restoreRemindersReturningToInbox). Pass the archived conversations or
 * messages; anything that never returned from a reminder costs one indexed
 * query.
 */
export async function clearRemindersLeavingInbox({
  provider,
  emailAccountId,
  threadIds = [],
  messageIds = [],
  logger,
}: {
  provider: EmailProvider;
  emailAccountId: string;
  threadIds?: string[];
  messageIds?: string[];
  logger: Logger;
}) {
  if (!threadIds.length && !messageIds.length) return [];
  try {
    const marked = await prisma.snoozedThread.findMany({
      where: {
        emailAccountId,
        reminderLabelMessageId: { not: null },
        reminderClearedAt: null,
        OR: targetFilter(threadIds, messageIds),
      },
      select: { id: true, threadId: true, reminderLabelMessageId: true },
    });
    if (!marked.length) return [];

    const clearedAt = new Date();
    const claimed: typeof marked = [];
    for (const row of marked) {
      const { count } = await prisma.snoozedThread.updateMany({
        where: {
          id: row.id,
          reminderLabelMessageId: row.reminderLabelMessageId,
          reminderClearedAt: null,
        },
        data: { reminderClearedAt: clearedAt },
      });
      if (count) claimed.push(row);
    }
    return await removeReminderLabel(provider, claimed, logger);
  } catch (error) {
    logger.warn("Failed to clear returned reminders", { error });
    return [];
  }
}

/**
 * Undoing an archive or trash (unarchive, restore from trash) within
 * REMINDER_UNDO_WINDOW_MS puts the "Reminder" mark back on the message that
 * carried it, so the conversation returns to the inbox as it left.
 */
export async function restoreRemindersReturningToInbox({
  provider,
  emailAccountId,
  threadIds = [],
  messageIds = [],
  logger,
  now = new Date(),
}: {
  provider: EmailProvider;
  emailAccountId: string;
  threadIds?: string[];
  messageIds?: string[];
  logger: Logger;
  now?: Date;
}) {
  if (!threadIds.length && !messageIds.length) return [];
  try {
    const cleared = await prisma.snoozedThread.findMany({
      where: {
        emailAccountId,
        reminderLabelMessageId: { not: null },
        reminderClearedAt: {
          gte: new Date(now.getTime() - REMINDER_UNDO_WINDOW_MS),
        },
        OR: targetFilter(threadIds, messageIds),
      },
      select: {
        id: true,
        threadId: true,
        reminderLabelMessageId: true,
        reminderClearedAt: true,
      },
    });
    if (!cleared.length) return [];

    const restored: typeof cleared = [];
    for (const row of cleared) {
      // Fenced on the clear it undoes, so a parallel restore labels once.
      const { count } = await prisma.snoozedThread.updateMany({
        where: {
          id: row.id,
          reminderLabelMessageId: row.reminderLabelMessageId,
          reminderClearedAt: row.reminderClearedAt,
        },
        data: { reminderClearedAt: null },
      });
      if (count) restored.push(row);
    }
    if (!restored.length) return [];

    const label = await getOrCreateReminderLabel(provider);
    for (const row of restored) {
      if (!row.reminderLabelMessageId) continue;
      await labelReminderMessage(
        provider,
        row.reminderLabelMessageId,
        label.id,
      ).catch((error) =>
        logger.warn("Failed to restore the Reminder label", {
          error,
          threadId: row.threadId,
        }),
      );
    }
    return [...new Set(restored.map((row) => row.threadId))];
  } catch (error) {
    logger.warn("Failed to restore returned reminders", { error });
    return [];
  }
}

function targetFilter(threadIds: string[], messageIds: string[]) {
  return [
    ...(threadIds.length ? [{ threadId: { in: threadIds } }] : []),
    ...(messageIds.length
      ? [{ reminderLabelMessageId: { in: messageIds } }]
      : []),
  ];
}

/**
 * The label is the app's own (under its namespace), so removing it from the
 * whole conversation touches no label the user applied.
 */
async function removeReminderLabel(
  provider: EmailProvider,
  rows: { threadId: string }[],
  logger: Logger,
) {
  if (!rows.length) return [];
  const label = await provider.getLabelByName(REMINDER_LABEL);
  const threadIds = [...new Set(rows.map((row) => row.threadId))];
  if (label) {
    for (const threadId of threadIds) {
      await provider.removeThreadLabel(threadId, label.id).catch((error) =>
        logger.warn("Failed to remove the Reminder label", {
          error,
          threadId,
        }),
      );
    }
  }
  return threadIds;
}

function labelReminderMessage(
  provider: EmailProvider,
  messageId: string,
  labelId: string,
) {
  return provider.labelMessage({
    messageId,
    labelId,
    labelName: REMINDER_LABEL,
  });
}

async function getOrCreateReminderLabel(provider: EmailProvider) {
  const existing = await provider.getLabelByName(REMINDER_LABEL);
  if (existing) return existing;
  return provider.createLabel(REMINDER_LABEL);
}
