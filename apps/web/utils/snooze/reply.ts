import { SnoozeMode, SnoozedThreadStatus } from "@/generated/prisma/enums";
import { isSameEmailAddress } from "@/utils/email";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { cancelSnoozeDeliveries } from "@/utils/snooze/scheduler";

/**
 * Someone other than the user replied in a conversation: every "only if no
 * reply" reminder set on it before that message arrived is cancelled. The
 * conversation stays where the reply put it, so nothing moves in the mailbox.
 *
 * Race-safe with the restore job: each cancel is a compare-and-set on PENDING,
 * the same status the restore job must claim first (PENDING -> EXECUTING). A
 * reminder already being restored keeps going; one cancelled here is skipped
 * by the job, and the queued delivery finds it no longer active.
 */
export async function cancelRemindersAnsweredByReply({
  emailAccountId,
  threadId,
  receivedAt,
  from,
  ownerEmail,
  logger,
}: {
  emailAccountId: string;
  threadId: string;
  /** When the reply arrived; reminders set after it stay. */
  receivedAt: Date;
  /** The message's From header. */
  from: string;
  ownerEmail: string;
  logger: Logger;
}) {
  // The user's own message is no reply, even where it lands in the Inbox
  // without SENT (a distribution list the user is on, an Outlook copy).
  if (isSameEmailAddress(from, ownerEmail))
    return { cancelledIds: [] as string[] };

  const arrivedAt = Number.isFinite(receivedAt.getTime())
    ? receivedAt
    : new Date();
  const candidates = await prisma.snoozedThread.findMany({
    where: {
      emailAccountId,
      threadId,
      mode: SnoozeMode.IF_NO_REPLY,
      status: SnoozedThreadStatus.PENDING,
      createdAt: { lt: arrivedAt },
    },
    select: { id: true },
  });
  if (!candidates.length) return { cancelledIds: [] as string[] };

  const cancelledIds: string[] = [];
  for (const { id } of candidates) {
    const { count } = await prisma.snoozedThread.updateMany({
      where: {
        id,
        mode: SnoozeMode.IF_NO_REPLY,
        status: SnoozedThreadStatus.PENDING,
      },
      data: { status: SnoozedThreadStatus.CANCELLED },
    });
    if (count) cancelledIds.push(id);
  }

  if (cancelledIds.length) {
    await cancelSnoozeDeliveries(cancelledIds);
    logger.info("Cancelled reminders answered by a reply", {
      count: cancelledIds.length,
    });
  }
  return { cancelledIds };
}
