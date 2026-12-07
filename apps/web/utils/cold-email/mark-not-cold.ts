import chunk from "lodash/chunk";
import prisma from "@/utils/prisma";
import { GroupItemSource, GroupItemType } from "@/generated/prisma/enums";
import { getColdEmailRule } from "@/utils/cold-email/cold-email-rule";
import type { EmailProvider } from "@/utils/email/types";
import { SafeError } from "@/utils/error";
import type { Logger } from "@/utils/logger";

/**
 * Stops treating a flagged sender as cold: removes the Cold Email label from
 * their threads and excludes them from the rule. Shared by the web action and
 * the REST route the mobile apps call.
 */
export async function markSenderNotCold({
  emailAccountId,
  senderId,
  logger,
  getEmailProvider,
}: {
  emailAccountId: string;
  senderId: string;
  logger: Logger;
  getEmailProvider: () => Promise<EmailProvider>;
}): Promise<{ senderEmail: string }> {
  const coldEmailRule = await getColdEmailRule(emailAccountId);
  if (!coldEmailRule?.groupId)
    throw new SafeError("Cold email sender not found", 404);

  const senderScope = {
    id: senderId,
    groupId: coldEmailRule.groupId,
    type: GroupItemType.FROM,
    group: { emailAccountId, rule: { id: coldEmailRule.id } },
  };
  const item = await prisma.groupItem.findUnique({
    where: senderScope,
    select: { value: true, exclude: true, source: true },
  });
  if (!item) throw new SafeError("Cold email sender not found", 404);
  const sender = item.value;
  // User exclusions take effect after cleanup. A learned exclusion can arrive
  // from a label-removal webhook during a partially successful cleanup.
  if (item.exclude && item.source === GroupItemSource.USER)
    return { senderEmail: sender };

  const emailProvider = await getEmailProvider();

  // Leave the sender flagged if the provider fails so this can be retried.
  await removeColdEmailLabelFromSender({
    emailProvider,
    sender,
    coldEmailRule,
    logger,
  });
  const { count } = await prisma.groupItem.updateMany({
    where: { ...senderScope, value: sender },
    data: { exclude: true, source: GroupItemSource.USER },
  });
  if (!count) throw new SafeError("Cold email sender no longer exists", 409);

  return { senderEmail: sender };
}

// Each thread costs a fetch plus a label update, so very large senders are
// capped to keep the action responsive.
const MAX_THREADS_TO_UNLABEL = 500;
const THREAD_PAGE_SIZE = 100;
const UNLABEL_CONCURRENCY = 10;

async function removeColdEmailLabelFromSender({
  emailProvider,
  sender,
  coldEmailRule,
  logger,
}: {
  emailProvider: EmailProvider;
  sender: string;
  coldEmailRule: { actions: { labelId: string | null }[] };
  logger: Logger;
}) {
  const ruleLabelIds = [
    ...new Set(
      coldEmailRule.actions
        .map((action) => action.labelId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  // A label deleted in the mailbox can't be filtered on, and some providers
  // fall back to every thread from the sender rather than none.
  const labels = await Promise.all(
    ruleLabelIds.map((labelId) =>
      emailProvider.getLabelById(labelId, { throwOnError: true }),
    ),
  );
  const labelIds = ruleLabelIds.filter((_, index) => labels[index]);
  const skippedLabelIds = ruleLabelIds.filter((_, index) => !labels[index]);
  if (skippedLabelIds.length > 0) {
    logger.warn("Skipping Cold Email labels that could not be found", {
      skippedLabelIds,
    });
  }

  if (labelIds.length === 0) return;

  // Collect ids before mutating so removing labels can't shift later pages.
  // Filtering by label covers archived mail, not just the inbox.
  const threadIds = new Set<string>();
  for (const labelId of labelIds) {
    let pageToken: string | undefined;
    do {
      const page = await emailProvider.getThreadsWithQuery({
        query: { fromEmail: sender, labelId },
        maxResults: THREAD_PAGE_SIZE,
        pageToken,
        messageFormat: "metadata",
        skipParticipantMessages: true,
      });
      for (const thread of page.threads) {
        if (threadIds.size >= MAX_THREADS_TO_UNLABEL) break;
        threadIds.add(thread.id);
      }
      pageToken = page.nextPageToken;
    } while (pageToken && threadIds.size < MAX_THREADS_TO_UNLABEL);
  }

  // One failing thread shouldn't leave the rest of the sender's mail labeled.
  const failures: unknown[] = [];
  for (const batch of chunk([...threadIds], UNLABEL_CONCURRENCY)) {
    const results = await Promise.allSettled(
      batch.map((threadId) =>
        emailProvider.removeThreadLabels(threadId, labelIds),
      ),
    );
    for (const result of results) {
      if (result.status === "rejected") failures.push(result.reason);
    }
  }

  if (failures.length > 0) {
    logger.warn("Failed to remove Cold Email label from some threads", {
      failedCount: failures.length,
      threadCount: threadIds.size,
      error: failures[0],
    });
    throw failures[0];
  }
}
