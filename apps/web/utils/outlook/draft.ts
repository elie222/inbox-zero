import type { Message } from "@microsoft/microsoft-graph-types";
import type { OutlookClient } from "@/utils/outlook/client";
import type { Logger } from "@/utils/logger";
import {
  isNotFoundError,
  isPreconditionFailedError,
} from "@/utils/outlook/errors";
import {
  convertMessage,
  getCategoryMap,
  getFolderIds,
  MESSAGE_EXPAND_ATTACHMENTS,
} from "@/utils/outlook/message";
import {
  withMicrosoftGraphRetry,
  withMicrosoftGraphWriteRetry,
} from "@/utils/outlook/retry";

export async function getDraft({
  client,
  draftId,
  logger,
  includeAttachments = false,
}: {
  client: OutlookClient;
  draftId: string;
  logger: Logger;
  includeAttachments?: boolean;
}) {
  const [draft, categoryMap] = await Promise.all([
    getDraftMessage({ client, draftId, logger, includeAttachments }),
    getCategoryMap(client, logger),
  ]);
  if (!draft) return null;

  return {
    ...convertMessage(draft.message, draft.folderIds, categoryMap),
    draftVersion: draft.folderIds.drafts
      ? draftVersionFromMessage(draft.message)
      : undefined,
  };
}

export async function getDraftReference({
  client,
  messageId,
  logger,
}: {
  client: OutlookClient;
  messageId: string;
  logger: Logger;
}): Promise<{ id: string; version: string } | null> {
  const draft = await getDraftMessage({
    client,
    draftId: messageId,
    logger,
  });
  if (!draft) return null;
  if (!draft.folderIds.drafts) {
    logger.warn("Could not verify the Outlook Drafts folder");
    return null;
  }

  const version = draftVersionFromMessage(draft.message);
  if (!version) {
    logger.warn(
      "Outlook draft omitted etag and changeKey; using an unconditional version",
      { messageId },
    );
  }

  return { id: messageId, version: version ?? "*" };
}

export async function sendDraft({
  client,
  draftId,
  logger,
}: {
  client: OutlookClient;
  draftId: string;
  logger: Logger;
}): Promise<{ messageId: string; threadId: string }> {
  logger.info("Sending draft", { draftId });

  // Graph may return 404 while moving a sent draft to Sent Items. Capture the
  // conversation ID before sending so that metadata reads cannot fail a send.
  const draft = await withMicrosoftGraphRetry(
    () =>
      client
        .getClient()
        .api(`/me/messages/${draftId}`)
        .select("conversationId")
        .get() as Promise<Message>,
    logger,
  );

  const threadId = draft.conversationId;
  if (!threadId) {
    throw new Error("Failed to get threadId from draft");
  }

  await withMicrosoftGraphWriteRetry(
    () => client.getClient().api(`/me/messages/${draftId}/send`).post({}),
    logger,
  );

  logger.info("Draft sent successfully", {
    draftId,
    messageId: draftId,
    threadId,
  });

  return { messageId: draftId, threadId };
}

export async function deleteDraft({
  client,
  draftId,
  version,
  logger,
}: {
  client: OutlookClient;
  draftId: string;
  version: string;
  logger: Logger;
}): Promise<boolean> {
  try {
    logger.info("Deleting draft", { draftId });

    const request = client
      .getClient()
      .api(`/me/messages/${draftId}`)
      .header("If-Match", version);

    await withMicrosoftGraphWriteRetry(() => request.delete(), logger);

    logger.info("Draft deleted successfully", { draftId });
    return true;
  } catch (error) {
    if (isNotFoundError(error) || isPreconditionFailedError(error)) {
      logger.info("Draft no longer matches the deletable version", { draftId });
      return false;
    }

    logger.error("Failed to delete draft", { draftId, error });
    throw error;
  }
}

async function getDraftMessage({
  client,
  draftId,
  logger,
  includeAttachments = false,
}: {
  client: OutlookClient;
  draftId: string;
  logger: Logger;
  includeAttachments?: boolean;
}) {
  try {
    const [message, folderIds] = await Promise.all([
      withMicrosoftGraphRetry(() => {
        const request = client.getClient().api(`/me/messages/${draftId}`);
        if (includeAttachments) request.expand(MESSAGE_EXPAND_ATTACHMENTS);
        return request.get() as Promise<Message>;
      }, logger),
      getFolderIds(client, logger),
    ]);

    if (folderIds.drafts && message.parentFolderId !== folderIds.drafts) {
      logger.info("Draft is no longer in Drafts folder, treating as deleted.", {
        draftId,
      });
      return null;
    }

    return { message, folderIds };
  } catch (error) {
    if (isNotFoundError(error)) {
      logger.info("Draft not found, returning null.", { draftId });
      return null;
    }

    throw error;
  }
}

function draftVersionFromMessage(message: Message): string | undefined {
  const etag = (message as { "@odata.etag"?: string })["@odata.etag"];
  if (etag) return etag;
  if (!message.changeKey) return;
  return message.changeKey.startsWith("W/")
    ? message.changeKey
    : `W/"${message.changeKey}"`;
}
