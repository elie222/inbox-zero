import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { SnoozedThreadStatus } from "@/generated/prisma/enums";
import { cancelSnoozedThreads } from "@/utils/snooze/scheduler";
import { withSnoozeMutationLease } from "@/utils/snooze/mutation-lease";

const ACTIVE_SNOOZE_STATUSES = [
  SnoozedThreadStatus.PREPARING,
  SnoozedThreadStatus.PENDING,
  SnoozedThreadStatus.EXECUTING,
];

export async function unsnoozeThreads({
  emailAccountId,
  logger,
  provider,
  threadIds,
  snoozedThreadIds,
}: {
  emailAccountId: string;
  logger: Logger;
  provider: EmailProvider;
  threadIds: string[];
  /**
   * The reminders the caller saw. A reminder that replaced one of them since
   * is left alone, so a stale removal cannot cancel the newer schedule.
   */
  snoozedThreadIds?: string[];
}): Promise<{ unsnoozedThreadIds: string[] }> {
  // Snoozing holds the same lease, so no reminder can replace one of these
  // between the lookup below and the mailbox restore that follows it.
  const result = await withSnoozeMutationLease(emailAccountId, () =>
    unsnoozeWithLease({
      emailAccountId,
      logger,
      provider,
      threadIds,
      snoozedThreadIds,
    }),
  );
  if (!result) {
    logger.warn("Another reminder change is in progress", { threadIds });
    return { unsnoozedThreadIds: [] };
  }
  return result;
}

async function unsnoozeWithLease({
  emailAccountId,
  logger,
  provider,
  threadIds,
  snoozedThreadIds,
}: {
  emailAccountId: string;
  logger: Logger;
  provider: EmailProvider;
  threadIds: string[];
  snoozedThreadIds?: string[];
}) {
  const active = await prisma.snoozedThread.findMany({
    where: {
      emailAccountId,
      threadId: { in: threadIds },
      ...(snoozedThreadIds && { id: { in: snoozedThreadIds } }),
      status: { in: ACTIVE_SNOOZE_STATUSES },
    },
    select: { id: true, threadId: true },
  });
  const uniqueThreadIds = [...new Set(active.map((row) => row.threadId))];
  const unsnoozedThreadIds: string[] = [];

  for (const threadId of uniqueThreadIds) {
    try {
      await provider.unarchiveThread(threadId);
      unsnoozedThreadIds.push(threadId);
    } catch (error) {
      logger.error("Failed to unsnooze thread", { error, threadId });
    }
  }

  if (unsnoozedThreadIds.length > 0) {
    // Only the rows found above, so a reminder set after this removal began
    // is never the one it cancels.
    await cancelSnoozedThreads({
      emailAccountId,
      threadIds: unsnoozedThreadIds,
      ids: active.map((row) => row.id),
    });
  }

  return { unsnoozedThreadIds };
}
