import { isDraftUnmodified } from "@/utils/ai/choose-rule/draft-management";
import type { ParsedMessage } from "@/utils/types";
import chunk from "lodash/chunk";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { withPrismaRetry } from "@/utils/prisma-retry";

export async function cleanupFollowUpDrafts({
  trackers,
  provider,
  logger,
}: {
  trackers: {
    id: string;
    followUpDraftId: string | null;
    followUpDraftContent: string | null;
  }[];
  provider: Pick<EmailProvider, "getDraft" | "deleteDraft">;
  logger: Logger;
}) {
  const completed: { id: string; followUpDraftId: string }[] = [];
  let deleted = 0;
  for (const { id, followUpDraftId, followUpDraftContent } of trackers) {
    if (!followUpDraftId) continue;
    try {
      const draft = await provider.getDraft(followUpDraftId, {
        includeAttachments: true,
      });
      if (draft) {
        if (
          !draft.draftVersion ||
          !canDeleteFollowUpDraft(draft, followUpDraftContent, logger)
        )
          continue;
        if (!(await provider.deleteDraft(followUpDraftId, draft.draftVersion)))
          continue;
        deleted++;
      }
      completed.push({ id, followUpDraftId });
    } catch (error) {
      logger.error("Failed to delete follow-up draft", {
        trackerId: id,
        error,
      });
    }
  }
  for (const batch of chunk(completed, 500)) {
    // A replacement draft may have been saved while the provider was responding.
    await withPrismaRetry(
      () =>
        prisma.threadTracker.updateMany({
          where: { OR: batch },
          data: {
            followUpDraftId: null,
            followUpDraftContent: null,
            followUpDraftCreatedAt: null,
          },
        }),
      { logger },
    );
  }
  return deleted;
}

export function canDeleteFollowUpDraft(
  draft: ParsedMessage,
  content: string | null,
  logger: Logger,
) {
  if (
    !content ||
    !(draft.textPlain || draft.textHtml) ||
    draft.hasAttachment ||
    draft.attachments?.length ||
    draft.inline?.length
  )
    return false;
  return isDraftUnmodified({
    originalContent: content,
    currentDraft: draft,
    logger,
    includeLinks: true,
  });
}
