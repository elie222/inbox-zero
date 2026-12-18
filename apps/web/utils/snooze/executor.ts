import { SnoozeMode, SnoozedThreadStatus } from "@/generated/prisma/enums";
import type { SnoozedThread } from "@/generated/prisma/client";
import { internalDateToDate } from "@/utils/date";
import { isSameEmailAddress } from "@/utils/email";
import { isThreadNotFoundError } from "@/utils/email/thread-not-found";
import type { EmailProvider } from "@/utils/email/types";
import { GmailLabel } from "@/utils/gmail/label";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { markReturnedReminder } from "@/utils/snooze/reminder-label";
import { releaseSnoozedThreadForRetry } from "@/utils/snooze/scheduler";

export async function executeSnoozedThread(
  snoozedThread: SnoozedThread & { emailAccount?: { email: string } },
  provider: EmailProvider,
  logger: Logger,
  leaseStartedAt: Date,
) {
  // The reply webhook normally cancels these first; this catches a reply it
  // missed, so an answered "only if no reply" reminder never returns.
  if (snoozedThread.mode === SnoozeMode.IF_NO_REPLY) {
    let answered = false;
    try {
      answered = await hasReplySince(
        provider,
        snoozedThread.threadId,
        snoozedThread.createdAt,
        snoozedThread.emailAccount?.email,
      );
    } catch (error) {
      if (!isThreadNotFoundError(error)) {
        await releaseSnoozedThreadForRetry(snoozedThread.id, leaseStartedAt);
        logger.error("Failed to check snoozed thread for replies", {
          error,
          snoozedThreadId: snoozedThread.id,
        });
        return { success: false as const, error };
      }
    }
    if (answered) {
      const cancelled = await prisma.snoozedThread.updateMany({
        where: {
          id: snoozedThread.id,
          status: SnoozedThreadStatus.EXECUTING,
          updatedAt: leaseStartedAt,
        },
        data: { status: SnoozedThreadStatus.CANCELLED },
      });
      if (cancelled.count !== 1) {
        return {
          success: false as const,
          error: new Error("Snoozed thread execution claim was lost"),
        };
      }
      logger.info("Skipped a reminder because someone replied", {
        snoozedThreadId: snoozedThread.id,
      });
      return { success: true as const };
    }
  }

  try {
    const { threadId, archiveFolderId } = snoozedThread;
    if (archiveFolderId)
      await provider.unarchiveThread(threadId, { archiveFolderId });
    else await provider.unarchiveThread(threadId);
  } catch (error) {
    // A deleted thread can never be restored, so retrying would loop forever.
    if (isThreadNotFoundError(error)) {
      const cancelled = await prisma.snoozedThread.updateMany({
        where: {
          id: snoozedThread.id,
          status: SnoozedThreadStatus.EXECUTING,
          updatedAt: leaseStartedAt,
        },
        data: { status: SnoozedThreadStatus.CANCELLED },
      });
      if (cancelled.count !== 1) {
        return {
          success: false as const,
          error: new Error("Snoozed thread execution claim was lost"),
        };
      }
      logger.warn("Cancelled snooze for a thread that no longer exists", {
        snoozedThreadId: snoozedThread.id,
      });
      return { success: true as const };
    }

    await releaseSnoozedThreadForRetry(snoozedThread.id, leaseStartedAt);
    logger.error("Failed to restore snoozed thread", {
      error,
      snoozedThreadId: snoozedThread.id,
    });
    return { success: false as const, error };
  }

  try {
    const completed = await prisma.snoozedThread.updateMany({
      where: {
        id: snoozedThread.id,
        status: SnoozedThreadStatus.EXECUTING,
        updatedAt: leaseStartedAt,
      },
      data: { status: SnoozedThreadStatus.COMPLETED },
    });
    if (completed.count !== 1) {
      throw new Error("Snoozed thread execution claim was lost");
    }
    await markReturnedReminder({
      provider,
      snoozedThreadId: snoozedThread.id,
      threadId: snoozedThread.threadId,
      logger,
    });
    return { success: true as const };
  } catch (error) {
    // Keep EXECUTING so a quick duplicate cannot repeat the provider call.
    // Stale execution recovery will retry and reconcile this record later.
    logger.error("Restored snoozed thread but failed to record completion", {
      error,
      snoozedThreadId: snoozedThread.id,
    });
    return { success: false as const, error };
  }
}

/** Labels of messages that never count as a reply: drafts, spam and trash. */
const NOT_A_REPLY_LABELS: string[] = [
  GmailLabel.DRAFT,
  GmailLabel.SPAM,
  GmailLabel.TRASH,
];

/**
 * Whether anyone other than the mailbox owner wrote in the thread since
 * `since`. Spam and trashed messages are left out, as the webhook's cancel
 * path leaves them out (Outlook's SPAM and TRASH ids use the same strings).
 * The owner's own messages are left out too, also copies that reached the
 * Inbox without SENT (a distribution list the owner is on).
 */
export async function hasReplySince(
  provider: EmailProvider,
  threadId: string,
  since: Date,
  ownerEmail?: string,
) {
  const thread = await provider.getThread(threadId);
  return thread.messages.some((message) => {
    if (message.labelIds?.some((id) => NOT_A_REPLY_LABELS.includes(id)))
      return false;
    if (provider.isSentMessage(message)) return false;
    if (
      ownerEmail &&
      message.headers?.from &&
      isSameEmailAddress(message.headers.from, ownerEmail)
    )
      return false;
    const receivedAt = internalDateToDate(message.internalDate, {
      fallbackToNow: false,
    });
    return receivedAt.getTime() > since.getTime();
  });
}
