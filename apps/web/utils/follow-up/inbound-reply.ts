import { SystemType, ThreadTrackerType } from "@/generated/prisma/enums";
import { isSameEmailAddress } from "@/utils/email";
import type { EmailProvider } from "@/utils/email/types";
import { clearFollowUpLabel } from "@/utils/follow-up/labels";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { getRuleLabel } from "@/utils/rule/consts";

export type InboundAwaitingOutcome =
  /** Nothing in this thread is waiting on a reply. */
  | "none"
  /** The user's own message landing in the inbox: not a reply, so nothing
   * is cleared. */
  | "own-message"
  /** The unread copy an Outlook reminder put in the Inbox. The webhook skips
   * it, so the rules do not treat the user's own message as new mail. */
  | "reminder-copy"
  /** The conversation-status rules run next and decide the status. */
  | "left-to-rules"
  /** Awaiting Reply and the follow-up state were cleared here. */
  | "cleared";

/**
 * A message from someone else arrived in a conversation that waits on a
 * reply. When the conversation-status rules will not run on it (no AI
 * access, no automation rules) or Auto Reminders track external mail without
 * the AI, nothing else would clear the waiting state, so this does: it
 * resolves the trackers, takes Awaiting Reply off the thread and clears the
 * Follow-up label, its draft and its notifications.
 */
export async function settleAwaitingReplyOnInbound({
  emailAccountId,
  ownerEmail,
  threadId,
  message,
  receivedAt,
  provider,
  conversationRulesRun,
  logger,
}: {
  emailAccountId: string;
  ownerEmail: string;
  threadId: string | null | undefined;
  message: { id: string; headers: { from: string } };
  /**
   * When the message arrived. Only trackers for messages the user sent
   * before it are answered by it: Outlook delivers older messages again on
   * updates (a flag, a category, a move between Focused and Other).
   */
  receivedAt: Date;
  provider: EmailProvider;
  /** Whether runRules will classify this message afterwards. */
  conversationRulesRun: boolean;
  logger: Logger;
}): Promise<InboundAwaitingOutcome> {
  if (!threadId) return "none";

  const trackers = await prisma.threadTracker.findMany({
    where: {
      emailAccountId,
      threadId,
      type: ThreadTrackerType.AWAITING,
      resolved: false,
    },
    select: { id: true, followUpAppliedAt: true, sentAt: true },
  });
  if (!trackers.length) return "none";

  if (isSameEmailAddress(message.headers.from, ownerEmail))
    return trackers.some((tracker) => tracker.followUpAppliedAt)
      ? "reminder-copy"
      : "own-message";

  // A message from before the user's send cannot answer it. Without a date
  // the message is taken as new, as before.
  const answered = Number.isFinite(receivedAt.getTime())
    ? trackers.filter((tracker) => tracker.sentAt < receivedAt)
    : trackers;
  if (!answered.length) return "none";

  if (conversationRulesRun) {
    const account = await prisma.emailAccount.findUnique({
      where: { id: emailAccountId },
      select: { followUpReminderMode: true },
    });
    if (account?.followUpReminderMode !== "EXTERNAL") return "left-to-rules";
  }

  await prisma.threadTracker.updateMany({
    where: { id: { in: answered.map((tracker) => tracker.id) } },
    data: { resolved: true },
  });

  try {
    const awaitingLabel = await provider.getLabelByName(
      getRuleLabel(SystemType.AWAITING_REPLY),
    );
    if (awaitingLabel?.id)
      await provider.removeThreadLabel(threadId, awaitingLabel.id);
  } catch (error) {
    logger.warn("Could not remove Awaiting Reply after a reply", { error });
  }

  await clearFollowUpLabel({
    emailAccountId,
    threadId,
    triggerMessageId: message.id,
    provider,
    logger,
  });

  logger.info("Cleared the awaiting-reply state after a reply", {
    trackerCount: answered.length,
  });
  return "cleared";
}
