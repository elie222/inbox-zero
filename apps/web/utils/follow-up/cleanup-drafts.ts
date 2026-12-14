import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { withPrismaRetry } from "@/utils/prisma-retry";

export async function cleanupFollowUpDrafts({
  trackers,
  provider,
  logger,
}: {
  trackers: { id: string; followUpDraftId: string | null }[];
  provider: Pick<EmailProvider, "deleteDraft">;
  logger: Logger;
}) {
  const completed: { id: string; followUpDraftId: string }[] = [];
  let deleted = 0;
  for (const { id, followUpDraftId } of trackers) {
    if (!followUpDraftId) continue;
    try {
      if (await provider.deleteDraft(followUpDraftId)) deleted++;
      // Missing or edited drafts should not be targeted again. Only retry thrown failures.
      completed.push({ id, followUpDraftId });
    } catch (error) {
      logger.error("Failed to delete follow-up draft", {
        trackerId: id,
        error,
      });
    }
  }
  if (completed.length) {
    // A replacement draft may have been saved while the provider was responding.
    await withPrismaRetry(
      () =>
        prisma.threadTracker.updateMany({
          where: { OR: completed },
          data: { followUpDraftId: null },
        }),
      { logger },
    );
  }
  return deleted;
}
