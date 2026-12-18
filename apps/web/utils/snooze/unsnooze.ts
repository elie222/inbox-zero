import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { SnoozedThreadStatus } from "@/generated/prisma/enums";
import { cancelSnoozedThreads } from "@/utils/snooze/scheduler";
import {
  type SnoozeMutationLease,
  withSnoozeMutationLease,
} from "@/utils/snooze/mutation-lease";
import { sleep } from "@/utils/sleep";

const ACTIVE_SNOOZE_STATUSES = [
  SnoozedThreadStatus.PREPARING,
  SnoozedThreadStatus.PENDING,
  SnoozedThreadStatus.EXECUTING,
];

// A snooze or another removal holds the lease for one provider call, so a
// removal waits a few seconds for it instead of failing a quick second click.
const LEASE_RETRY_INTERVAL_MS = 250;
const LEASE_WAIT_MS = 5000;

type UnsnoozeResult = {
  unsnoozedThreadIds: string[];
  /** Threads that still have their reminder, so the caller can say so. */
  failedThreadIds: string[];
};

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
}): Promise<UnsnoozeResult> {
  // Snoozing holds the same lease, so no reminder can replace one of these
  // between the lookup below and the mailbox restore that follows it.
  const run = (lease: SnoozeMutationLease) =>
    unsnoozeWithLease({
      emailAccountId,
      lease,
      logger,
      provider,
      threadIds,
      snoozedThreadIds,
    });
  const attempts = Math.floor(LEASE_WAIT_MS / LEASE_RETRY_INTERVAL_MS) + 1;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const result = await withSnoozeMutationLease(emailAccountId, run);
    if (result) return result;
    if (attempt < attempts) await sleep(LEASE_RETRY_INTERVAL_MS);
  }

  logger.warn("Another reminder change is in progress", { threadIds });
  return { unsnoozedThreadIds: [], failedThreadIds: [...new Set(threadIds)] };
}

async function unsnoozeWithLease({
  emailAccountId,
  lease,
  logger,
  provider,
  threadIds,
  snoozedThreadIds,
}: {
  emailAccountId: string;
  lease: SnoozeMutationLease;
  logger: Logger;
  provider: EmailProvider;
  threadIds: string[];
  snoozedThreadIds?: string[];
}): Promise<UnsnoozeResult> {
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
  const failedThreadIds: string[] = [];

  for (const [index, threadId] of uniqueThreadIds.entries()) {
    // A long batch can outlast the lease. Each restore first extends it, and
    // once a snooze has taken it over the rest are left with their reminder.
    if (!(await lease.renew())) {
      logger.warn("Lost the snooze lease during a removal", { threadId });
      failedThreadIds.push(...uniqueThreadIds.slice(index));
      break;
    }
    try {
      await provider.unarchiveThread(threadId);
      unsnoozedThreadIds.push(threadId);
    } catch (error) {
      logger.error("Failed to unsnooze thread", { error, threadId });
      failedThreadIds.push(threadId);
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

  return { unsnoozedThreadIds, failedThreadIds };
}
