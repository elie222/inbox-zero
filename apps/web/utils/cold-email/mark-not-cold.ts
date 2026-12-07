import chunk from "lodash/chunk";
import addressparser from "nodemailer/lib/addressparser";
import { regexes } from "zod";
import prisma from "@/utils/prisma";
import { GroupItemSource, GroupItemType } from "@/generated/prisma/enums";
import { getColdEmailRule } from "@/utils/cold-email/cold-email-rule";
import { normalizeGroupItemValue } from "@/utils/group/group-item";
import { isDuplicateError, isNotFoundError } from "@/utils/prisma-helpers";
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
    select: { value: true },
  });
  if (!item) throw new SafeError("Cold email sender not found", 404);
  const sender = normalizeGroupItemValue(item.value);
  const address = sender.startsWith("@") ? `sender${sender}` : sender;
  if (!isCleanupAddress(address))
    throw new SafeError("Cold email sender has an invalid address", 422);

  const emailProvider = await getEmailProvider();

  // Exclusions can be saved separately from cleanup. Always check for leftover
  // labels and only save the user exclusion after this batch succeeds.
  await removeColdEmailLabelFromSender({
    emailProvider,
    sender,
    coldEmailRule,
    logger,
  });
  const updateSender = {
    where: { ...senderScope, value: { in: [item.value, sender] } },
    data: { value: sender, exclude: true, source: GroupItemSource.USER },
    select: { id: true },
  };
  try {
    try {
      await prisma.groupItem.update(updateSender);
    } catch (error) {
      if (
        item.value === sender ||
        !isDuplicateError(error, ["groupId", "type", "value"])
      ) {
        throw error;
      }

      // Keep the selected ID so the summary link can retry the next batch.
      // The duplicate is only removed if the guarded rename also succeeds.
      await prisma.$transaction([
        prisma.groupItem.deleteMany({
          where: {
            groupId: coldEmailRule.groupId,
            type: GroupItemType.FROM,
            value: sender,
            id: { not: senderId },
            group: {
              ...senderScope.group,
              items: {
                some: {
                  id: senderId,
                  type: GroupItemType.FROM,
                  value: item.value,
                },
              },
            },
          },
        }),
        prisma.groupItem.update(updateSender),
      ]);
    }
  } catch (error) {
    if (isNotFoundError(error))
      throw new SafeError("Cold email sender no longer exists", 409);
    throw error;
  }

  return { senderEmail: sender };
}

// Accept common mailbox punctuation such as ! while keeping search grouping
// and wildcard characters out of the provider's unquoted sender operand.
function isCleanupAddress(address: string) {
  return (
    regexes.html5Email.test(address) &&
    !/[{}|*]/.test(address) &&
    !address.split("@")[0].split(".").includes("")
  );
}

function matchesCleanupSender(from: string | undefined, sender: string) {
  return addressparser(from).some(({ address }) => {
    if (!address) return false;
    const normalized = normalizeGroupItemValue(address);
    return sender.startsWith("@")
      ? isCleanupAddress(normalized) && normalized.endsWith(sender)
      : normalized === sender;
  });
}

// Bound mailbox requests separately from the number of matched threads.
const MAX_CLEANUP_THREADS = 500;
const MAX_CLEANUP_PAGES = 10;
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
  let remainingPages = MAX_CLEANUP_PAGES;
  for (const labelId of labelIds) {
    if (threadIds.size >= MAX_CLEANUP_THREADS || !remainingPages) break;

    let pageToken: string | undefined;
    do {
      const page = await emailProvider.getThreadsWithQuery({
        query: { fromEmail: sender, labelId },
        maxResults: Math.min(
          THREAD_PAGE_SIZE,
          MAX_CLEANUP_THREADS - threadIds.size,
        ),
        pageToken,
        messageFormat: "metadata",
        skipParticipantMessages: true,
      });
      remainingPages--;
      for (const thread of page.threads) {
        if (threadIds.size >= MAX_CLEANUP_THREADS) break;
        // Gmail search can return approximate matches. Verify that a message
        // from the selected sender carries the label before changing the thread.
        if (
          emailProvider.name === "google" &&
          !thread.messages.some(
            (message) =>
              message.labelIds?.includes(labelId) &&
              matchesCleanupSender(message.headers.from, sender),
          )
        ) {
          continue;
        }
        threadIds.add(thread.id);
      }
      pageToken = page.nextPageToken;
    } while (
      pageToken &&
      threadIds.size < MAX_CLEANUP_THREADS &&
      remainingPages
    );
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
