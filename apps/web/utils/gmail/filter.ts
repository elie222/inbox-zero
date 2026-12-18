import type { gmail_v1 } from "@googleapis/gmail";
import { GmailLabel } from "@/utils/gmail/label";
import {
  extractErrorInfo,
  isRetryableError,
  withGmailRetry,
} from "@/utils/gmail/retry";
import { SafeError } from "@/utils/error";
import type { Logger } from "@/utils/logger";

export async function createFilter(options: {
  gmail: gmail_v1.Gmail;
  from: string;
  addLabelIds?: string[];
  removeLabelIds?: string[];
  logger: Logger;
}) {
  const { gmail, from, addLabelIds, removeLabelIds, logger } = options;

  try {
    return await withGmailRetry(() =>
      gmail.users.settings.filters.create({
        userId: "me",
        requestBody: {
          criteria: { from },
          action: {
            addLabelIds,
            removeLabelIds,
          },
        },
      }),
    );
  } catch (error) {
    if (isFilterExistsError(error)) return { status: 200 };

    const errorInfo = extractErrorInfo(error);

    logger.error("Failed to create Gmail filter", {
      from,
      addLabelIds,
      removeLabelIds,
      error,
    });

    if (isRetryableError(errorInfo).isRateLimit) throw error;

    // Check if it might be a filter limit issue
    // Documentation says 400/403, but we've seen 500 in production
    if (
      errorInfo.status === 500 ||
      errorInfo.status === 403 ||
      errorInfo.status === 400
    ) {
      try {
        const filters = await getFiltersList({ gmail });
        const filterCount = filters.data?.filter?.length ?? 0;
        if (filterCount >= 990) {
          throw new SafeError(
            `Gmail filter limit reached (${filterCount}/1000 filters). Please delete some existing filters in Gmail settings.`,
          );
        }
      } catch (limitCheckError) {
        if (limitCheckError instanceof SafeError) throw limitCheckError;
        // If limit check fails, just log and continue with original error
        logger.warn("Failed to check filter count", { error: limitCheckError });
      }
    }

    throw error;
  }
}

export async function createAutoArchiveFilter({
  gmail,
  from,
  gmailLabelId,
  logger,
}: {
  gmail: gmail_v1.Gmail;
  from: string;
  gmailLabelId?: string;
  logger: Logger;
}) {
  try {
    return await createFilter({
      gmail,
      from,
      removeLabelIds: [GmailLabel.INBOX],
      addLabelIds: gmailLabelId ? [gmailLabelId] : undefined,
      logger,
    });
  } catch (error) {
    if (isFilterExistsError(error)) return { status: 200 };
    throw error;
  }
}

/**
 * Sends future mail matching `from` (an address, or "@domain") out of the inbox
 * and into Trash. Gmail's filter documentation lists TRASH as an action label
 * ("Delete the email") but shows SPAM only as a label to remove ("Never mark as
 * spam"), so a block cannot route mail to Spam.
 *
 * Returns the filter's ID, also when an identical filter already existed.
 */
export async function createBlockFilter({
  gmail,
  from,
  logger,
}: {
  gmail: gmail_v1.Gmail;
  from: string;
  logger: Logger;
}): Promise<{ filterId: string | null }> {
  const response = await createFilter({
    gmail,
    from,
    addLabelIds: [GmailLabel.TRASH],
    removeLabelIds: [GmailLabel.INBOX],
    logger,
  });
  const createdId = "data" in response ? response.data?.id : undefined;
  if (createdId) return { filterId: createdId };

  const filters = await getFiltersList({ gmail });
  const existing = filters.data?.filter?.find((filter) =>
    isBlockFilterFor(filter, from),
  );
  return { filterId: existing?.id ?? null };
}

function isBlockFilterFor(filter: gmail_v1.Schema$Filter, from: string) {
  return (
    filter.criteria?.from?.trim().toLowerCase() === from.toLowerCase() &&
    Boolean(filter.action?.addLabelIds?.includes(GmailLabel.TRASH))
  );
}

export async function deleteFilter(options: {
  gmail: gmail_v1.Gmail;
  id: string;
}) {
  const { gmail, id } = options;

  return withGmailRetry(() =>
    gmail.users.settings.filters.delete({ userId: "me", id }),
  );
}

/** Whether the filter still exists; false when Gmail reports it gone. */
export async function hasFilter({
  gmail,
  id,
}: {
  gmail: gmail_v1.Gmail;
  id: string;
}): Promise<boolean> {
  try {
    await withGmailRetry(() =>
      gmail.users.settings.filters.get({ userId: "me", id }),
    );
    return true;
  } catch (error) {
    if (extractErrorInfo(error).status === 404) return false;
    throw error;
  }
}

export async function getFiltersList(options: { gmail: gmail_v1.Gmail }) {
  return withGmailRetry(() =>
    options.gmail.users.settings.filters.list({ userId: "me" }),
  );
}

function isFilterExistsError(error: unknown): boolean {
  const { errorMessage } = extractErrorInfo(error);
  return errorMessage.includes("Filter already exists");
}
