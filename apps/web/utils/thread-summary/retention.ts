import { subDays } from "date-fns/subDays";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";

/**
 * Auto Summarize keeps AI summaries of email content. A summary nobody has
 * opened for this long is deleted, so summaries of mail the user has since
 * deleted do not stay for the life of the account.
 */
export const THREAD_SUMMARY_RETENTION_DAYS = 90;

export type ThreadSummaryRetentionResult = {
  cutoff: Date;
  threadSummaries: number;
};

export async function enforceThreadSummaryRetention({
  days = THREAD_SUMMARY_RETENTION_DAYS,
  logger,
  now = new Date(),
}: {
  days?: number;
  logger: Logger;
  now?: Date;
}): Promise<ThreadSummaryRetentionResult> {
  if (!Number.isInteger(days) || days < 0)
    throw new Error(
      "Thread summary retention days must be a non-negative integer",
    );

  const cutoff = subDays(now, days);
  const { count } = await prisma.threadSummary.deleteMany({
    where: { updatedAt: { lt: cutoff } },
  });

  const result = { cutoff, threadSummaries: count };
  logger.info("Applied thread summary retention", result);
  return result;
}

/** Turning Auto Summarize off removes the account's stored summaries. */
export async function deleteThreadSummaries(emailAccountId: string) {
  await prisma.threadSummary.deleteMany({ where: { emailAccountId } });
}
