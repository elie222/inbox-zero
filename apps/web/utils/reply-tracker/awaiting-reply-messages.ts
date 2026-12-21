import { SystemType, ThreadTrackerType } from "@/generated/prisma/enums";
import prisma from "@/utils/prisma";

/** Newest first; more open trackers than this are old enough to leave out. */
export const AWAITING_REPLY_MESSAGE_LIMIT = 2000;

export type AwaitingReplyMessages = {
  /** The account's "Awaiting reply" rule is on, so its trackers are kept. */
  trackingEnabled: boolean;
  /** Sent messages the reply tracker still waits on an answer to. */
  messageIds: string[];
};

/**
 * The sent messages the reply tracker marked as waiting for an answer that
 * has not come. Feeds the mail list's No Reply filter; with tracking off the
 * list falls back to "the newest message is mine" on its own.
 */
export async function getAwaitingReplyMessages(
  emailAccountId: string,
): Promise<AwaitingReplyMessages> {
  const rule = await prisma.rule.findFirst({
    where: {
      emailAccountId,
      systemType: SystemType.AWAITING_REPLY,
      enabled: true,
    },
    select: { id: true },
  });
  if (!rule) return { trackingEnabled: false, messageIds: [] };

  const trackers = await prisma.threadTracker.findMany({
    where: {
      emailAccountId,
      type: ThreadTrackerType.AWAITING,
      resolved: false,
    },
    orderBy: { sentAt: "desc" },
    take: AWAITING_REPLY_MESSAGE_LIMIT,
    select: { messageId: true },
  });
  return {
    trackingEnabled: true,
    messageIds: trackers.map((tracker) => tracker.messageId),
  };
}
