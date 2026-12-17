import type { OutlookClient } from "@/utils/outlook/client";
import type { Logger } from "@/utils/logger";
import { publishArchive, type TinybirdEmailAction } from "@inboxzero/tinybird";
import { WELL_KNOWN_FOLDERS } from "./constants";
import {
  extractErrorInfo,
  isRetryableError,
  withMicrosoftGraphRetry,
  withMicrosoftGraphWriteRetry,
} from "@/utils/outlook/retry";
import { sleep } from "@/utils/sleep";
import { isNotFoundError } from "@/utils/outlook/errors";
import {
  listThreadMessages,
  OutlookThreadPaginationError,
  processThreadMessagesFallback,
  runThreadMessageMutation,
} from "@/utils/outlook/thread-helpers";
import {
  getDefaultLabelColorName,
  inboxZeroLabels,
  type InboxZeroLabel,
} from "@/utils/label";
import {
  normalizeOutlookCategoryName,
  sanitizeOutlookCategoryName,
} from "@/utils/outlook/label-validation";
import { findLabelByName } from "@/utils/label/find-label-by-name";
import { getFolderIds } from "@/utils/outlook/message";
import type { OutlookCategory } from "@microsoft/microsoft-graph-types";
import type { ReturnSentConversationResult } from "@/utils/email/types";
import {
  getDefaultOutlookCategoryColor,
  OUTLOOK_CATEGORY_COLOR_IDS,
  OUTLOOK_CATEGORY_COLOR_MAP,
} from "@/utils/outlook/category-colors";

// Outlook supported colors
export const OUTLOOK_COLORS: Array<string> = OUTLOOK_CATEGORY_COLOR_IDS.slice(
  0,
  10,
);
export const OUTLOOK_COLOR_MAP = OUTLOOK_CATEGORY_COLOR_MAP;

const MAX_CATEGORY_CONFLICT_ATTEMPTS = 3;
const CATEGORY_CONFLICT_RETRY_DELAY_MS = 250;

export async function getLabels(client: OutlookClient) {
  const response: { value: OutlookCategory[] } = await client
    .getClient()
    .api("/me/outlook/masterCategories")
    .get();
  return response.value.map((label) => ({
    ...label,
    name: label.displayName || label.id,
  }));
}

export async function getLabelById(options: {
  client: OutlookClient;
  id: string;
}) {
  const { client, id } = options;
  const response: OutlookCategory = await client
    .getClient()
    .api(`/me/outlook/masterCategories/${id}`)
    .get();
  return response;
}

export async function createLabel({
  client,
  name,
  color,
  logger,
}: {
  client: OutlookClient;
  name: string;
  color?: string;
  logger: Logger;
}) {
  const sanitizedName = sanitizeOutlookCategoryName(name);
  if (!sanitizedName) throw new Error("Label name cannot be empty");

  try {
    const outlookColor =
      color && OUTLOOK_COLORS.includes(color)
        ? color
        : getDefaultOutlookColor(sanitizedName);

    const response: OutlookCategory = await withMicrosoftGraphWriteRetry(
      () =>
        client.getClient().api("/me/outlook/masterCategories").post({
          displayName: sanitizedName,
          color: outlookColor,
        }),
      logger,
    );

    client.invalidateCategoryMapCache();

    return response;
  } catch (error) {
    let { errorMessage } = extractErrorInfo(error);
    if (!errorMessage) {
      errorMessage = error instanceof Error ? error.message : "Unknown error";
    }
    if (
      errorMessage.includes("already exists") ||
      errorMessage.includes("conflict with the current state")
    ) {
      logger.warn("Label already exists", { name: sanitizedName });
      const label = await getLabel({ client, name: sanitizedName });
      if (label) return label;
      throw new Error("Label conflict but not found");
    }
    throw new Error(`Failed to create Outlook category: ${errorMessage}`);
  }
}

export async function getLabel(options: {
  client: OutlookClient;
  name: string;
}) {
  const { client, name } = options;
  const labels = await getLabels(client);
  const normalizedSearch = normalizeOutlookCategoryName(name);
  if (!normalizedSearch) return null;

  return findLabelByName({
    labels,
    name,
    getLabelName: (label) => label.displayName,
    normalize: normalizeOutlookCategoryName,
  });
}

export async function getOrCreateLabel({
  client,
  name,
  logger,
}: {
  client: OutlookClient;
  name: string;
  logger: Logger;
}) {
  const sanitizedName = sanitizeOutlookCategoryName(name);
  if (!sanitizedName) throw new Error("Label name cannot be empty");

  const label = await getLabel({ client, name: sanitizedName });
  if (label) return label;
  const createdLabel = await createLabel({
    client,
    name: sanitizedName,
    logger,
  });
  return createdLabel;
}

export async function getOrCreateLabels({
  client,
  names,
  logger,
}: {
  client: OutlookClient;
  names: string[];
  logger: Logger;
}): Promise<OutlookCategory[]> {
  if (!names.length) return [];

  const entries = names.map((name) => ({
    rawName: name,
    sanitizedName: sanitizeOutlookCategoryName(name),
    normalizedName: normalizeOutlookCategoryName(name),
  }));

  const emptyNames = entries.filter((entry) => !entry.sanitizedName);
  if (emptyNames.length) throw new Error("Label names cannot be empty");

  assertNoNormalizedInputCollisions(entries);

  const existingLabels = await getLabels(client);
  const labelMap = new Map<string, OutlookCategory[]>();
  existingLabels.forEach((label) => {
    if (label.displayName) {
      const normalizedLabelName = normalizeOutlookCategoryName(
        label.displayName,
      );
      const labelsForName = labelMap.get(normalizedLabelName) ?? [];
      labelsForName.push(label);
      labelMap.set(normalizedLabelName, labelsForName);
    }
  });

  const createLabelMap = new Map<string, Promise<OutlookCategory>>();

  const results = await Promise.all(
    entries.map(async ({ rawName, sanitizedName, normalizedName }) => {
      const existingLabelsForName = labelMap.get(normalizedName);
      if (existingLabelsForName?.length === 1) return existingLabelsForName[0];
      if (existingLabelsForName?.length)
        throw new Error(
          `Ambiguous Outlook category match for "${rawName}". Please use a unique category name.`,
        );

      const pendingCreate = createLabelMap.get(normalizedName);
      if (pendingCreate) return pendingCreate;

      const createPromise = createLabel({
        client,
        name: sanitizedName,
        logger,
      });
      createLabelMap.set(normalizedName, createPromise);
      return createPromise;
    }),
  );

  return results;
}

// Label message/thread functions
export async function labelMessage({
  client,
  messageId,
  categories,
  logger,
}: {
  client: OutlookClient;
  messageId: string;
  categories: string[];
  logger: Logger;
}) {
  return withMicrosoftGraphWriteRetry(
    () =>
      client.getClient().api(`/me/messages/${messageId}`).patch({
        categories,
      }),
    logger,
  );
}

/**
 * Read-modify-write of a message's categories. Graph rejects the PATCH with a
 * 412 conflict when another write lands on the message first; the rejected
 * write was not applied, so re-read and recompute instead of overwriting.
 * Returns whether the categories changed.
 */
export async function updateMessageCategories({
  client,
  messageId,
  update,
  logger,
}: {
  client: OutlookClient;
  messageId: string;
  update: (categories: string[]) => string[];
  logger: Logger;
}): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    const message: { categories?: string[]; "@odata.etag"?: string } =
      await withMicrosoftGraphRetry(
        () =>
          client
            .getClient()
            .api(`/me/messages/${messageId}`)
            .select("categories")
            .get(),
        logger,
      );
    const currentCategories = message.categories ?? [];
    const categories = update(currentCategories);

    if (
      categories.length === currentCategories.length &&
      categories.every((category) => currentCategories.includes(category))
    ) {
      return false;
    }

    try {
      // If-Match turns a write over a concurrent change into a 412 we retry,
      // instead of silently dropping the other writer's categories.
      const etag = message["@odata.etag"];
      await withMicrosoftGraphWriteRetry(() => {
        const request = client.getClient().api(`/me/messages/${messageId}`);
        if (etag) request.header("If-Match", etag);
        return request.patch({ categories });
      }, logger);
      return true;
    } catch (error) {
      const { isConflictError } = isRetryableError(extractErrorInfo(error));
      if (!isConflictError || attempt >= MAX_CATEGORY_CONFLICT_ATTEMPTS) {
        throw error;
      }
      logger.warn("Category update conflicted, retrying with fresh state", {
        attempt,
      });
      await sleep(CATEGORY_CONFLICT_RETRY_DELAY_MS * attempt);
    }
  }
}

export async function labelThread({
  client,
  threadId,
  categories,
  logger,
}: {
  client: OutlookClient;
  threadId: string;
  categories: string[];
  logger: Logger;
}) {
  // In Outlook, we need to update each message in the thread
  const messages = await listThreadMessages({
    client,
    threadId,
    select: "id",
    logger,
  });

  await runThreadMessageMutation({
    messageIds: messages.map((message) => message.id),
    threadId,
    logger,
    messageHandler: (messageId) =>
      labelMessage({ client, messageId, categories, logger }),
    failureMessage: "Failed to label message in thread",
  });
}

export async function removeThreadLabel({
  client,
  threadId,
  categoryName,
  logger,
}: {
  client: OutlookClient;
  threadId: string;
  categoryName: string;
  logger: Logger;
}) {
  if (!categoryName) {
    logger.warn("Category name is empty, skipping removal", { threadId });
    return;
  }

  const messages = await listThreadMessages<{
    id: string;
    categories?: string[];
  }>({ client, threadId, select: "id,categories", logger });

  await runThreadMessageMutation({
    messageIds: messages
      .filter((message) => message.categories?.includes(categoryName))
      .map((message) => message.id),
    threadId,
    logger,
    messageHandler: (messageId) =>
      updateMessageCategories({
        client,
        messageId,
        update: (categories) =>
          categories.filter((cat) => cat !== categoryName),
        logger,
      }),
    failureMessage: "Failed to remove category from message",
    continueOnError: true,
  });
}

export async function archiveThread({
  client,
  threadId,
  ownerEmail,
  actionSource,
  folderId = "archive",
  logger,
  requireMoved = false,
}: {
  client: OutlookClient;
  threadId: string;
  ownerEmail: string;
  actionSource: TinybirdEmailAction["actionSource"];
  folderId?: string;
  logger: Logger;
  /** Throw instead of skipping when any message of the thread is not moved,
   * for callers that report the move as done. */
  requireMoved?: boolean;
}) {
  if (!folderId) {
    if (requireMoved) throw new Error("No destination folder given.");
    logger.warn("No folderId provided, skipping archive operation", {
      threadId,
      ownerEmail,
      actionSource,
    });
    return;
  }

  // Check if the destination folder exists (only for custom folders, well-known names can be trusted and used directly)
  const wellKnownFolders = Object.keys(WELL_KNOWN_FOLDERS);
  if (!wellKnownFolders.includes(folderId.toLowerCase())) {
    try {
      await client.getClient().api(`/me/mailFolders/${folderId}`).get();
    } catch (error) {
      // Only a confirmed 404 means the folder is gone; throttling, permission
      // and server errors reach the caller as they are.
      if (requireMoved) {
        if (isNotFoundError(error))
          throw new Error("Destination folder not found.");
        throw error;
      }
      logger.warn(
        "Custom destination folder not found, skipping archive operation",
        {
          folderId,
          threadId,
          error,
        },
      );
      return;
    }
  }

  // In Outlook, archiving is moving to a folder
  // We need to move each message in the thread individually
  let messages: { id: string }[];
  try {
    messages = await listThreadMessages({
      client,
      threadId,
      select: "id",
      logger,
    });
  } catch (error) {
    // The fallback skips a thread it cannot list, so it cannot confirm a move.
    if (error instanceof OutlookThreadPaginationError || requireMoved)
      throw error;
    return archiveThreadWithFallback({
      client,
      threadId,
      ownerEmail,
      actionSource,
      folderId,
      logger,
      filterError: error,
    });
  }
  if (requireMoved && !messages.length)
    throw new Error("Thread not found in the selected mailbox.");

  const archivePromise = runThreadMessageMutation({
    messageIds: messages.map((message) => message.id),
    threadId,
    logger,
    messageHandler: (messageId) =>
      withMicrosoftGraphWriteRetry(
        () =>
          client.getClient().api(`/me/messages/${messageId}/move`).post({
            destinationId: folderId,
          }),
        logger,
      ),
    failureMessage: "Failed to move message to folder",
    continueOnError: !requireMoved,
  });

  const publishPromise = publishArchive({
    ownerEmail,
    threadId,
    actionSource,
    timestamp: Date.now(),
  });

  const [archiveResult, publishResult] = await Promise.allSettled([
    archivePromise,
    publishPromise,
  ]);

  // Handle publish errors as non-fatal (just log)
  if (publishResult.status === "rejected") {
    logger.error("Failed to publish action to move thread to folder", {
      folderId,
      threadId,
      error: publishResult.reason,
    });
  }

  // Handle archive errors
  if (archiveResult.status === "rejected") {
    const error = archiveResult.reason;
    if (
      !requireMoved &&
      error.message?.includes("Requested entity was not found")
    ) {
      logger.warn("Thread not found", { threadId, userEmail: ownerEmail });
      return { status: 404, message: "Thread not found" };
    }
    logger.error("Failed to move thread to folder", {
      folderId,
      threadId,
      error,
    });
    throw error;
  }

  return { status: 200 };
}

const SOURCE_FOLDER_LABELS = {
  archive: "Archive",
  deleteditems: "Deleted items",
} as const;

/**
 * Moves a conversation's messages out of one well-known folder and into the
 * inbox.
 *
 * Scoping to a source folder is what keeps the sent and deleted messages of the
 * same conversation where they are. Outlook has no thread-level state to
 * restore, so the source folder is the only signal for which messages the user
 * actually meant.
 */
async function moveThreadFromFolderToInbox({
  client,
  threadId,
  sourceFolder,
  fallbackSourceFolderId,
  logger,
}: {
  client: OutlookClient;
  threadId: string;
  sourceFolder: keyof typeof SOURCE_FOLDER_LABELS;
  fallbackSourceFolderId?: string;
  logger: Logger;
}) {
  const folderIds = await getFolderIds(client, logger, {
    includeDrafts: false,
  });
  const sourceFolderId =
    folderIds[WELL_KNOWN_FOLDERS[sourceFolder]] ?? fallbackSourceFolderId;

  // Without the source folder we can't tell the messages apart from the sent
  // and deleted ones in the same conversation, and moving those into the inbox
  // would be worse than failing.
  if (!sourceFolderId) {
    throw new Error(
      `${SOURCE_FOLDER_LABELS[sourceFolder]} folder not found, cannot move thread to inbox`,
    );
  }

  const messages = await listThreadMessages({
    client,
    threadId,
    select: "id",
    folderId: sourceFolderId,
    logger,
  });

  await runThreadMessageMutation({
    messageIds: messages.map((message) => message.id),
    threadId,
    logger,
    messageHandler: (messageId) =>
      withMicrosoftGraphWriteRetry(
        () =>
          client
            .getClient()
            .api(`/me/messages/${messageId}/move`)
            .post({ destinationId: WELL_KNOWN_FOLDERS.inbox }),
        logger,
      ),
    failureMessage: "Failed to move message back to inbox",
  });
}

export async function unarchiveThread({
  client,
  threadId,
  archiveFolderId,
  logger,
}: {
  client: OutlookClient;
  threadId: string;
  archiveFolderId?: string;
  logger: Logger;
}) {
  await moveThreadFromFolderToInbox({
    client,
    threadId,
    sourceFolder: "archive",
    fallbackSourceFolderId: archiveFolderId,
    logger,
  });
}

type ReminderThreadMessage = {
  id: string;
  parentFolderId?: string | null;
  isDraft?: boolean | null;
  sentDateTime?: string | null;
};

/**
 * Brings a conversation the user sent back to the Inbox, unread, as a
 * returned reminder. Archived messages move back. A conversation that never
 * reached the Inbox (the user wrote first and nobody answered) lives only in
 * Sent Items, so an unread copy of the user's last sent message goes to the
 * Inbox: moving the original would take it out of Sent Items.
 */
export async function returnSentConversationToInbox({
  client,
  threadId,
  logger,
}: {
  client: OutlookClient;
  threadId: string;
  logger: Logger;
}): Promise<ReturnSentConversationResult> {
  const folderIds = await getFolderIds(client, logger, {
    includeDrafts: false,
  });
  const inboxId = folderIds[WELL_KNOWN_FOLDERS.inbox];
  const archiveId = folderIds[WELL_KNOWN_FOLDERS.archive];
  const sentId = folderIds[WELL_KNOWN_FOLDERS.sentitems];

  const messages = await listThreadMessages<ReminderThreadMessage>({
    client,
    threadId,
    select: "id,parentFolderId,isDraft,sentDateTime",
    logger,
  });

  const markUnread = (messageId: string) =>
    // Idempotent absolute write: safe to retry.
    withMicrosoftGraphRetry(
      () =>
        client
          .getClient()
          .api(`/me/messages/${messageId}`)
          .patch({ isRead: false }),
      logger,
    );

  const archived = archiveId
    ? messages.filter((message) => message.parentFolderId === archiveId)
    : [];
  if (archived.length) {
    const movedIds: string[] = [];
    await runThreadMessageMutation({
      messageIds: archived.map((message) => message.id),
      threadId,
      logger,
      messageHandler: async (messageId) => {
        const moved: { id?: string } = await withMicrosoftGraphWriteRetry(
          () =>
            client
              .getClient()
              .api(`/me/messages/${messageId}/move`)
              .post({ destinationId: WELL_KNOWN_FOLDERS.inbox }),
          logger,
        );
        // A move gives the message a new id.
        movedIds.push(moved?.id || messageId);
      },
      failureMessage: "Failed to move reminder message back to inbox",
    });
    const latestMoved = movedIds.at(-1);
    if (latestMoved) await markUnread(latestMoved);
    return { surfaced: true, method: "moved" };
  }

  const inInbox = inboxId
    ? sortBySentDate(
        messages.filter((message) => message.parentFolderId === inboxId),
      )
    : [];
  const latestInInbox = inInbox.at(-1);
  if (latestInInbox) {
    await markUnread(latestInInbox.id);
    return { surfaced: true, method: "already_in_inbox" };
  }

  // Without the Sent Items id, the user's own message can't be told apart.
  if (!sentId) {
    logger.warn("Sent Items folder not found, cannot return reminder");
    return { surfaced: false, method: "none" };
  }
  const lastSent = sortBySentDate(
    messages.filter(
      (message) => message.parentFolderId === sentId && !message.isDraft,
    ),
  ).at(-1);
  if (!lastSent) return { surfaced: false, method: "none" };

  // Not retried: a copy that timed out may still have been made.
  const copy: { id?: string } = await client
    .getClient()
    .api(`/me/messages/${lastSent.id}/copy`)
    .post({ destinationId: WELL_KNOWN_FOLDERS.inbox });
  if (copy?.id) await markUnread(copy.id);
  return { surfaced: true, method: "copied" };
}

function sortBySentDate(messages: ReminderThreadMessage[]) {
  return [...messages].sort(
    (a, b) =>
      new Date(a.sentDateTime ?? 0).getTime() -
      new Date(b.sentDateTime ?? 0).getTime(),
  );
}

/**
 * Moves a trashed thread back to the inbox.
 *
 * Unlike Gmail's untrash this cannot restore the thread to wherever it was
 * before, because Outlook does not record that. Messages deleted from a custom
 * folder come back to the inbox.
 */
export async function untrashThread({
  client,
  threadId,
  logger,
}: {
  client: OutlookClient;
  threadId: string;
  logger: Logger;
}) {
  await moveThreadFromFolderToInbox({
    client,
    threadId,
    sourceFolder: "deleteditems",
    logger,
  });
}

export async function markReadThread({
  client,
  threadId,
  read,
  logger,
}: {
  client: OutlookClient;
  threadId: string;
  read: boolean;
  logger: Logger;
}) {
  try {
    // In Outlook, we need to mark each message in the thread as read
    const messages = await listThreadMessages({
      client,
      threadId,
      select: "id",
      logger,
    });

    await runThreadMessageMutation({
      messageIds: messages.map((message) => message.id),
      threadId,
      logger,
      messageHandler: (messageId) =>
        // Idempotent absolute write: safe to retry on conflicts and network errors.
        withMicrosoftGraphRetry(
          () =>
            client.getClient().api(`/me/messages/${messageId}`).patch({
              isRead: read,
            }),
          logger,
        ),
      failureMessage: "Failed to mark message as read",
    });
  } catch (error) {
    if (error instanceof OutlookThreadPaginationError) throw error;
    // If the filter fails, try a different approach
    logger.warn("Filter failed, trying alternative approach", {
      threadId,
      error,
    });

    try {
      await processThreadMessagesFallback({
        client,
        threadId,
        logger,
        messageHandler: (messageId) =>
          withMicrosoftGraphRetry(
            () =>
              client
                .getClient()
                .api(`/me/messages/${messageId}`)
                .patch({ isRead: read }),
            logger,
          ),
        noMessagesMessage:
          "No messages found for conversationId, skipping mark read",
      });
    } catch (directError) {
      logger.error("Failed to mark message as read", {
        threadId,
        error: directError,
      });
      throw directError;
    }
  }
}

export async function markImportantMessage({
  client,
  messageId,
  important,
  logger,
}: {
  client: OutlookClient;
  messageId: string;
  important: boolean;
  logger: Logger;
}) {
  // In Outlook, we use the "Important" flag
  await withMicrosoftGraphWriteRetry(
    () =>
      client
        .getClient()
        .api(`/me/messages/${messageId}`)
        .patch({
          importance: important ? "high" : "normal",
        }),
    logger,
  );
}

export async function markStarredMessage({
  starred = true,
  client,
  messageId,
  logger,
}: {
  client: OutlookClient;
  messageId: string;
  logger: Logger;
  starred?: boolean;
}) {
  // Setting the flag to an absolute value is idempotent, so the full retry
  // policy is safe, including the 412 Graph returns when another write on the
  // message (such as a label action) lands first.
  await withMicrosoftGraphRetry(
    () =>
      client
        .getClient()
        .api(`/me/messages/${messageId}`)
        .patch({ flag: { flagStatus: starred ? "flagged" : "notFlagged" } }),
    logger,
  );
}

export async function getOrCreateInboxZeroLabel({
  client,
  key,
  logger,
}: {
  client: OutlookClient;
  key: InboxZeroLabel;
  logger: Logger;
}) {
  const { name } = inboxZeroLabels[key];
  const labels = await getLabels(client);

  // Return label if it exists
  const label = labels?.find((label) => label.displayName === name);
  if (label) return label;

  // Create label if it doesn't exist
  const createdLabel = await createLabel({ client, name, logger });
  return createdLabel;
}

function assertNoNormalizedInputCollisions(
  entries: {
    rawName: string;
    normalizedName: string;
  }[],
) {
  const normalizedMap = new Map<string, string>();

  entries.forEach(({ rawName, normalizedName }) => {
    const existingRawName = normalizedMap.get(normalizedName);
    if (existingRawName && existingRawName !== rawName) {
      throw new Error(
        `Ambiguous Outlook category names "${existingRawName}" and "${rawName}" normalize to the same value. Please keep category names unique.`,
      );
    }

    if (!existingRawName) normalizedMap.set(normalizedName, rawName);
  });
}

async function archiveThreadWithFallback({
  client,
  threadId,
  ownerEmail,
  actionSource,
  folderId,
  logger,
  filterError,
}: {
  client: OutlookClient;
  threadId: string;
  ownerEmail: string;
  actionSource: TinybirdEmailAction["actionSource"];
  folderId: string;
  logger: Logger;
  filterError: unknown;
}) {
  logger.warn("Filter failed, trying alternative approach", {
    threadId,
    error: filterError,
  });

  try {
    await processThreadMessagesFallback({
      client,
      threadId,
      logger,
      messageHandler: (messageId) =>
        withMicrosoftGraphWriteRetry(
          () =>
            client
              .getClient()
              .api(`/me/messages/${messageId}/move`)
              .post({ destinationId: folderId }),
          logger,
        ),
      noMessagesMessage:
        "No messages found for conversationId, skipping folder move",
    });

    try {
      await publishArchive({
        ownerEmail,
        threadId,
        actionSource,
        timestamp: Date.now(),
      });
    } catch (publishError) {
      logger.error("Failed to publish action to move thread to folder", {
        folderId,
        email: ownerEmail,
        threadId,
        error: publishError,
      });
    }

    return { status: 200 };
  } catch (directError) {
    logger.error("Failed to move thread to folder", {
      folderId,
      threadId,
      error: directError,
    });
    throw directError;
  }
}

function getDefaultOutlookColor(name: string) {
  const colorName = getDefaultLabelColorName(name);
  if (colorName) return getDefaultOutlookCategoryColor(colorName);
  return OUTLOOK_COLORS[Math.floor(Math.random() * OUTLOOK_COLORS.length)];
}
