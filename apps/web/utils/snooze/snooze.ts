import { SnoozeMode } from "@/generated/prisma/enums";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import { mapWithConcurrency } from "@/utils/async";
import {
  getPendingSnoozeRollbackMessageIds,
  scheduleSnoozedThread,
} from "@/utils/snooze/scheduler";
import { withSnoozeMutationLease } from "@/utils/snooze/mutation-lease";

const SNOOZE_CONCURRENCY = 10;

export async function snoozeThreads({
  emailAccountId,
  logger,
  mode = SnoozeMode.REGARDLESS,
  ownerEmail,
  provider,
  snoozedUntil,
  threadIds,
}: {
  emailAccountId: string;
  logger: Logger;
  /** REGARDLESS when absent. SOMEDAY ignores snoozedUntil. */
  mode?: SnoozeMode;
  ownerEmail: string;
  provider: EmailProvider;
  /** Null only for SOMEDAY. */
  snoozedUntil: Date | null;
  threadIds: string[];
}) {
  if (mode !== SnoozeMode.SOMEDAY && !snoozedUntil)
    throw new Error("A reminder needs a time unless it is Someday");
  const uniqueThreadIds = [...new Set(threadIds)];
  if (!uniqueThreadIds.length)
    return { failedThreadIds: [], succeededThreadIds: [] };
  const results = await withSnoozeMutationLease(emailAccountId, async () => {
    const pendingRollback =
      await getPendingSnoozeRollbackMessageIds(emailAccountId);
    return mapWithConcurrency(
      uniqueThreadIds,
      SNOOZE_CONCURRENCY,
      async (threadId) => {
        try {
          if (
            await hasPendingSnoozeRollbackInThread(
              provider,
              threadId,
              pendingRollback,
            )
          )
            return false;
          await snoozeThread({
            emailAccountId,
            mode,
            ownerEmail,
            provider,
            snoozedUntil: mode === SnoozeMode.SOMEDAY ? null : snoozedUntil,
            threadId,
          });
          return true;
        } catch (error) {
          logger.error("Failed to snooze thread", { error, threadId });
          return false;
        }
      },
    );
  }).catch((error) => {
    logger.error("Failed to start snoozing threads", { error });
    return null;
  });

  const succeededThreadIds = uniqueThreadIds.filter(
    (_, index) => results?.[index],
  );
  const failedThreadIds = uniqueThreadIds.filter(
    (_, index) => !results?.[index],
  );

  return { failedThreadIds, succeededThreadIds };
}

export async function hasPendingSnoozeRollbackInThread(
  provider: EmailProvider,
  threadId: string,
  pendingMessageIds: ReadonlySet<string>,
) {
  if (!pendingMessageIds.size) return false;
  const thread = await provider.getThread(threadId, { complete: true });
  return thread.messages.some(({ id }) => pendingMessageIds.has(id));
}

async function snoozeThread({
  emailAccountId,
  mode,
  ownerEmail,
  provider,
  snoozedUntil,
  threadId,
}: {
  emailAccountId: string;
  mode: SnoozeMode;
  ownerEmail: string;
  provider: EmailProvider;
  snoozedUntil: Date | null;
  threadId: string;
}) {
  await scheduleSnoozedThread({
    emailAccountId,
    mode,
    scheduledFor: snoozedUntil,
    threadId,
  });
  await provider.archiveThreadWithLabel(threadId, ownerEmail);
}
