import { z } from "zod";
import { mapWithConcurrency } from "@/utils/async";
import { readStreamWithLimit } from "@/utils/attachments/read-stream";
import { extractTextFromDocument } from "@/utils/drive/document-extraction";
import { getMessageTimestamp } from "@/utils/email/message-timestamp";
import { createEmailProvider } from "@/utils/email/provider";
import type { EmailProvider, EmailThread } from "@/utils/email/types";
import { getEmailForLLM } from "@/utils/get-email-from-message";
import { parsedMessageMetadata } from "@/utils/mail-api/observations";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { textToHtmlParagraphs } from "@/utils/string";
import type { Logger } from "@/utils/logger";
import { followMutedLabelChange } from "@/utils/mute/mute";
import {
  clearRemindersLeavingInbox,
  restoreRemindersReturningToInbox,
} from "@/utils/snooze/reminder-label";
import type { ParsedMessage } from "@/utils/types";

const SEARCH_INBOX_MAX_RESULTS = 20;
const LIST_THREADS_MAX_RESULTS = 50;
const LIST_DRAFTS_MAX_RESULTS = 50;
const UPDATE_THREADS_MAX_BATCH = 50;
const UPDATE_THREADS_CONCURRENCY = 5;
// Outlook Graph throttles above 4 concurrent mailbox requests.
const DRAFT_REFERENCE_CONCURRENCY = 3;
const READ_THREAD_MAX_MESSAGES = 20;
const READ_MESSAGE_MAX_LENGTH = 4000;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const ATTACHMENT_TEXT_MAX_LENGTH = 20_000;

export const mcpAccountSelectorShape = {
  emailAccountId: z.string().optional(),
  emailAddress: z.string().email().optional(),
};

export const searchInboxInputShape = {
  ...mcpAccountSelectorShape,
  query: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Search query using the mailbox provider's search syntax (Gmail or Outlook).",
    ),
  maxResults: z.number().int().min(1).max(SEARCH_INBOX_MAX_RESULTS).optional(),
  pageToken: z.string().optional(),
};

export const listThreadsInputShape = {
  ...mcpAccountSelectorShape,
  folder: z
    .enum([
      "inbox",
      "sent",
      "draft",
      "archive",
      "starred",
      "unread",
      "all",
      "spam",
      "trash",
    ])
    .optional()
    .describe(
      "System view to browse (defaults to inbox when labelId and folderId are omitted).",
    ),
  labelId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Provider label ID from list_labels."),
  folderId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Provider folder ID from list_labels (Outlook)."),
  maxResults: z.number().int().min(1).max(LIST_THREADS_MAX_RESULTS).optional(),
  pageToken: z.string().optional(),
};

export const readThreadInputShape = {
  ...mcpAccountSelectorShape,
  threadId: z
    .string()
    .trim()
    .min(1)
    .describe("Thread ID from search_inbox or list_threads."),
  maxMessages: z.number().int().min(1).max(READ_THREAD_MAX_MESSAGES).optional(),
};

export const updateThreadsInputShape = {
  ...mcpAccountSelectorShape,
  threadIds: z
    .array(z.string().trim().min(1).max(512))
    .min(1)
    .max(UPDATE_THREADS_MAX_BATCH)
    .describe("One or more thread IDs to update."),
  action: z
    .enum([
      "archive",
      "unarchive",
      "mark_read",
      "mark_unread",
      "star",
      "unstar",
      "trash",
      "untrash",
      "spam",
      "not_spam",
    ])
    .optional()
    .describe("Mailbox triage action to apply to each thread."),
  addLabelIds: z
    .array(z.string().trim().min(1))
    .max(20)
    .optional()
    .describe("Provider label IDs (from list_labels) to add to each thread."),
  removeLabelIds: z
    .array(z.string().trim().min(1))
    .max(20)
    .optional()
    .describe(
      "Provider label IDs (from list_labels) to remove from each thread.",
    ),
};

export const createLabelInputShape = {
  ...mcpAccountSelectorShape,
  name: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("Name of the label or folder to create."),
};

export const listDraftsInputShape = {
  ...mcpAccountSelectorShape,
  maxResults: z.number().int().min(1).max(LIST_DRAFTS_MAX_RESULTS).optional(),
};

export const createDraftInputShape = {
  ...mcpAccountSelectorShape,
  to: z
    .string()
    .trim()
    .min(1)
    .describe("Recipient email address or comma-separated addresses."),
  cc: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Optional CC recipient address or comma-separated addresses."),
  bcc: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Optional BCC recipient address or comma-separated addresses."),
  subject: z.string().trim().min(1).max(300),
  body: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Draft body. Plain text is converted to HTML. This creates a mailbox draft and does not send.",
    ),
  replyToMessageId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Optional messageId from read_thread to thread this draft as a reply.",
    ),
};

export const updateDraftInputShape = {
  ...mcpAccountSelectorShape,
  draftId: z
    .string()
    .trim()
    .min(1)
    .describe("Draft ID from create_draft or list_drafts."),
  to: z.string().trim().min(1).optional(),
  cc: z.string().trim().optional(),
  bcc: z.string().trim().optional(),
  subject: z.string().trim().min(1).max(300).optional(),
  body: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Updated draft body. Plain text is converted to HTML."),
};

export const deleteDraftInputShape = {
  ...mcpAccountSelectorShape,
  draftId: z
    .string()
    .trim()
    .min(1)
    .describe("Draft ID from create_draft or list_drafts."),
};

export const searchContactsInputShape = {
  ...mcpAccountSelectorShape,
  query: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("Name or email substring to search in contacts."),
};

export const getAttachmentInputShape = {
  ...mcpAccountSelectorShape,
  messageId: z.string().trim().min(1).describe("Message ID from read_thread."),
  attachmentId: z
    .string()
    .trim()
    .min(1)
    .describe("Attachment ID from read_thread."),
};

export async function searchInboxForMcp({
  userId,
  query,
  maxResults,
  pageToken,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  query: string;
  maxResults?: number;
  pageToken?: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const emailProvider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });
  const searchResult = await emailProvider.searchMessages({
    query,
    maxResults: maxResults ?? 10,
    pageToken,
  });

  return {
    emailAccount,
    query,
    nextPageToken: searchResult.nextPageToken,
    hasMore: Boolean(searchResult.nextPageToken),
    messages: searchResult.messages.map(toSearchResultMessage),
  };
}

export async function readThreadForMcp({
  userId,
  threadId,
  maxMessages,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  threadId: string;
  maxMessages?: number;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const emailProvider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });
  const messages = await emailProvider.getThreadMessages(threadId);
  const limit = maxMessages ?? 10;
  const selected = messages.slice(-limit);

  return {
    emailAccount,
    threadId,
    truncated: messages.length > selected.length,
    messages: selected.map(toThreadMessage),
  };
}

export async function createDraftForMcp({
  userId,
  to,
  cc,
  bcc,
  subject,
  body,
  replyToMessageId,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  body: string;
  replyToMessageId?: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const { emailAccount, emailProvider } = await resolveMcpProvider({
    userId,
    emailAccountId,
    emailAddress,
    logger,
  });
  if (replyToMessageId) {
    await emailProvider.getMessage(replyToMessageId);
  }
  const draft = await emailProvider.createDraft({
    to,
    ...(cc && { cc }),
    ...(bcc && { bcc }),
    subject,
    messageHtml: bodyToHtml(body),
    ...(replyToMessageId && { replyToMessageId }),
  });
  if (!draft.id) {
    throw new Error("Mailbox draft could not be created.");
  }

  return {
    emailAccount,
    draftId: draft.id,
    to,
    ...(cc && { cc }),
    ...(bcc && { bcc }),
    subject,
    ...(replyToMessageId && { replyToMessageId }),
    sent: false,
  };
}

export async function listThreadsForMcp({
  userId,
  folder,
  labelId,
  folderId,
  maxResults,
  pageToken,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  folder?:
    | "inbox"
    | "sent"
    | "draft"
    | "archive"
    | "starred"
    | "unread"
    | "all"
    | "spam"
    | "trash";
  labelId?: string;
  folderId?: string;
  maxResults?: number;
  pageToken?: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const { emailAccount, emailProvider } = await resolveMcpProvider({
    userId,
    emailAccountId,
    emailAddress,
    logger,
  });
  const query = folderId
    ? { folderId }
    : labelId
      ? { labelId }
      : folder === "unread"
        ? { type: "unread", isUnread: true }
        : { type: folder ?? "inbox" };

  const page = await emailProvider.getThreadsWithQuery({
    query,
    maxResults: maxResults ?? 20,
    pageToken,
    messageFormat: "metadata",
    skipParticipantMessages: true,
  });

  return {
    emailAccount,
    query,
    nextPageToken: page.nextPageToken ?? null,
    hasMore: Boolean(page.nextPageToken),
    threads: page.threads.map(toThreadSummary),
  };
}

export async function updateThreadsForMcp({
  userId,
  threadIds,
  action,
  addLabelIds,
  removeLabelIds,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  threadIds: string[];
  action?:
    | "archive"
    | "unarchive"
    | "mark_read"
    | "mark_unread"
    | "star"
    | "unstar"
    | "trash"
    | "untrash"
    | "spam"
    | "not_spam";
  addLabelIds?: string[];
  removeLabelIds?: string[];
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const uniqueAddLabels = [...new Set(addLabelIds ?? [])];
  const uniqueRemoveLabels = [...new Set(removeLabelIds ?? [])];
  if (!action && !uniqueAddLabels.length && !uniqueRemoveLabels.length) {
    throw new Error(
      "Provide at least one of action, addLabelIds, or removeLabelIds.",
    );
  }

  const { emailAccount, emailProvider } = await resolveMcpProvider({
    userId,
    emailAccountId,
    emailAddress,
    logger,
  });

  const labelNamesById = new Map<string, string>();
  const removedLabels: { name: string }[] = [];
  if (uniqueAddLabels.length || uniqueRemoveLabels.length) {
    const labels = await emailProvider.getLabels({ includeHidden: true });
    for (const labelId of uniqueAddLabels) {
      const label = labels.find(({ id }) => id === labelId);
      if (!label) throw new Error(`Label not found: ${labelId}`);
      labelNamesById.set(labelId, label.name);
    }
    for (const labelId of uniqueRemoveLabels) {
      const label = labels.find(({ id }) => id === labelId);
      if (label) removedLabels.push({ name: label.name });
    }
  }

  const uniqueThreadIds = [...new Set(threadIds)];
  const outcomes = await mapWithConcurrency(
    uniqueThreadIds,
    UPDATE_THREADS_CONCURRENCY,
    async (threadId) => {
      try {
        await applyThreadUpdate({
          emailProvider,
          ownerEmail: emailAccount.email,
          threadId,
          action,
          addLabelIds: uniqueAddLabels,
          removeLabelIds: uniqueRemoveLabels,
          labelNamesById,
        });
        return { threadId, ok: true as const };
      } catch (error) {
        return {
          threadId,
          ok: false as const,
          error: error instanceof Error ? error.message : "Update failed.",
        };
      }
    },
  );

  const updatedThreadIds = outcomes
    .filter((item) => item.ok)
    .map((item) => item.threadId);
  const failed = outcomes
    .filter(
      (item): item is { threadId: string; ok: false; error: string } =>
        !item.ok,
    )
    .map(({ threadId, error }) => ({ threadId, error }));

  await syncThreadStateAfterUpdate({
    emailProvider,
    emailAccountId: emailAccount.id,
    threadIds: updatedThreadIds,
    action,
    addedLabels: [...labelNamesById.values()].map((name) => ({ name })),
    removedLabels,
    logger,
  });

  return {
    emailAccount,
    ...(action && { action }),
    ...(uniqueAddLabels.length > 0 && { addLabelIds: uniqueAddLabels }),
    ...(uniqueRemoveLabels.length > 0 && {
      removeLabelIds: uniqueRemoveLabels,
    }),
    updatedThreadIds,
    failed,
  };
}

// Archiving ends the "Reminder" mark a returned reminder left on a
// conversation and unarchiving soon after (an undo) puts it back. Adding or
// removing the Muted label mutes or unmutes the conversation.
async function syncThreadStateAfterUpdate({
  emailProvider,
  emailAccountId,
  threadIds,
  action,
  addedLabels,
  removedLabels,
  logger,
}: {
  emailProvider: EmailProvider;
  emailAccountId: string;
  threadIds: string[];
  action?: string;
  addedLabels: { name: string }[];
  removedLabels: { name: string }[];
  logger: Logger;
}) {
  if (!threadIds.length) return;
  if (action === "archive" || action === "unarchive") {
    const sync =
      action === "archive"
        ? clearRemindersLeavingInbox
        : restoreRemindersReturningToInbox;
    await sync({ provider: emailProvider, emailAccountId, threadIds, logger });
  }
  if (addedLabels.length || removedLabels.length) {
    await followMutedLabelChange({
      emailAccountId,
      threadIds,
      added: addedLabels,
      removed: removedLabels,
    });
  }
}

export async function listLabelsForMcp({
  userId,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const { emailAccount, emailProvider } = await resolveMcpProvider({
    userId,
    emailAccountId,
    emailAddress,
    logger,
  });
  const [labels, folderCounts] = await Promise.all([
    emailProvider.getLabels(),
    emailProvider.getFolderCounts(),
  ]);

  return {
    emailAccount,
    labels: labels.map((label) => ({
      id: label.id,
      name: label.name,
      type: label.type,
    })),
    folderCounts,
  };
}

export async function createLabelForMcp({
  userId,
  name,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  name: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const { emailAccount, emailProvider } = await resolveMcpProvider({
    userId,
    emailAccountId,
    emailAddress,
    logger,
  });
  const label = await emailProvider.createLabel(name);
  return {
    emailAccount,
    label: {
      id: label.id,
      name: label.name,
      type: label.type,
    },
  };
}

export async function listDraftsForMcp({
  userId,
  maxResults,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  maxResults?: number;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const { emailAccount, emailProvider } = await resolveMcpProvider({
    userId,
    emailAccountId,
    emailAddress,
    logger,
  });
  const drafts = await emailProvider.getDrafts({
    maxResults: maxResults ?? 20,
  });
  return {
    emailAccount,
    // Gmail resolves each draft ID with its own drafts.list lookup.
    drafts: await mapWithConcurrency(
      drafts,
      DRAFT_REFERENCE_CONCURRENCY,
      async (draft) => ({
        draftId:
          (await emailProvider.getDraftReferenceForMessage(draft.id))?.id ??
          draft.id,
        threadId: draft.threadId,
        to: draft.headers.to,
        cc: draft.headers.cc,
        subject: draft.subject,
        date: draft.date,
        snippet: draft.snippet,
      }),
    ),
  };
}

export async function updateDraftForMcp({
  userId,
  draftId,
  to,
  cc,
  bcc,
  subject,
  body,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  draftId: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  body?: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  if (
    to === undefined &&
    cc === undefined &&
    bcc === undefined &&
    subject === undefined &&
    body === undefined
  ) {
    throw new Error("Provide at least one field to update on the draft.");
  }

  const { emailAccount, emailProvider } = await resolveMcpProvider({
    userId,
    emailAccountId,
    emailAddress,
    logger,
  });
  const existing = await emailProvider.getDraft(draftId);
  if (!existing) {
    throw new Error("Draft not found in the selected mailbox.");
  }

  await emailProvider.updateDraft(draftId, {
    ...(to !== undefined && { to }),
    ...(cc !== undefined && { cc }),
    ...(bcc !== undefined && { bcc }),
    ...(subject !== undefined && { subject }),
    ...(body !== undefined && { messageHtml: bodyToHtml(body) }),
  });

  return {
    emailAccount,
    draftId,
    updated: true,
    sent: false,
  };
}

export async function deleteDraftForMcp({
  userId,
  draftId,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  draftId: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const { emailAccount, emailProvider } = await resolveMcpProvider({
    userId,
    emailAccountId,
    emailAddress,
    logger,
  });
  const deleted = await emailProvider.deleteDraft(draftId);
  return {
    emailAccount,
    draftId,
    deleted,
  };
}

export async function searchContactsForMcp({
  userId,
  query,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  query: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const { emailAccount, emailProvider } = await resolveMcpProvider({
    userId,
    emailAccountId,
    emailAddress,
    logger,
  });
  const contacts = await emailProvider.searchContacts(query);
  return {
    emailAccount,
    query,
    contacts,
  };
}

export async function getAttachmentForMcp({
  userId,
  messageId,
  attachmentId,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  messageId: string;
  attachmentId: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const { emailAccount, emailProvider } = await resolveMcpProvider({
    userId,
    emailAccountId,
    emailAddress,
    logger,
  });
  const stream = await emailProvider.getAttachmentStream(
    messageId,
    attachmentId,
  );
  const buffer = await readStreamWithLimit(stream, MAX_ATTACHMENT_BYTES);
  const mimeType = detectExtractableMimeType(buffer);
  const extraction = mimeType
    ? await extractTextFromDocument(buffer, mimeType, {
        logger,
        maxLength: ATTACHMENT_TEXT_MAX_LENGTH,
      })
    : null;
  if (!extraction) {
    throw new Error(
      "Text can only be read from PDF and plain-text attachments.",
    );
  }

  return {
    emailAccount,
    messageId,
    attachmentId,
    size: buffer.length,
    text: extraction.text,
    truncated: extraction.truncated,
  };
}

async function resolveMcpProvider({
  userId,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const emailProvider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });
  return { emailAccount, emailProvider };
}

async function applyThreadUpdate({
  emailProvider,
  ownerEmail,
  threadId,
  action,
  addLabelIds,
  removeLabelIds,
  labelNamesById,
}: {
  emailProvider: EmailProvider;
  ownerEmail: string;
  threadId: string;
  action?:
    | "archive"
    | "unarchive"
    | "mark_read"
    | "mark_unread"
    | "star"
    | "unstar"
    | "trash"
    | "untrash"
    | "spam"
    | "not_spam";
  addLabelIds: string[];
  removeLabelIds: string[];
  labelNamesById: Map<string, string>;
}) {
  let cachedMessages: ParsedMessage[] | null = null;
  const getMessages = async () => {
    cachedMessages ??= await emailProvider.getThreadMessages(threadId);
    return cachedMessages;
  };

  if (action === "archive") {
    await emailProvider.archiveThread(threadId, ownerEmail);
  } else if (action === "unarchive") {
    await emailProvider.unarchiveThread(threadId);
  } else if (action === "mark_read") {
    await emailProvider.markReadThread(threadId, true);
  } else if (action === "mark_unread") {
    await emailProvider.markReadThread(threadId, false);
  } else if (action === "star" || action === "unstar") {
    const messages = await getMessages();
    const messageIds = messages.map((msg) => msg.id);
    if (messageIds.length) {
      await emailProvider.markMessagesStarredState(
        messageIds,
        action === "star",
      );
    }
  } else if (action === "trash") {
    await emailProvider.trashThread(threadId, ownerEmail, "user");
  } else if (action === "untrash") {
    await emailProvider.untrashThread(threadId);
  } else if (action === "spam") {
    await emailProvider.markSpam(threadId);
  } else if (action === "not_spam") {
    await emailProvider.markNotSpam(threadId);
  }

  if (addLabelIds.length) {
    const messages = await getMessages();
    for (const labelId of addLabelIds) {
      const labelName = labelNamesById.get(labelId) ?? null;
      for (const message of messages) {
        await emailProvider.labelMessage({
          messageId: message.id,
          labelId,
          labelName,
        });
      }
    }
  }

  if (removeLabelIds.length) {
    await emailProvider.removeThreadLabels(threadId, removeLabelIds);
  }
}

function toThreadSummary(thread: EmailThread) {
  const latest = thread.messages.reduce<ParsedMessage | undefined>(
    (newest, message) =>
      !newest || getMessageTimestamp(message) >= getMessageTimestamp(newest)
        ? message
        : newest,
    undefined,
  );
  const unread = thread.messages.some(
    (message) => !parsedMessageMetadata(message).read,
  );
  return {
    threadId: thread.id,
    messageCount: thread.messages.length,
    unread,
    latestMessageId: latest?.id ?? null,
    subject: latest?.subject ?? "",
    from: latest?.headers.from ?? "",
    to: latest?.headers.to ?? "",
    date: latest?.date ?? "",
    snippet: latest?.snippet ?? "",
  };
}

function toSearchResultMessage(message: ParsedMessage) {
  return {
    messageId: message.id,
    threadId: message.threadId,
    subject: message.subject,
    from: message.headers.from,
    to: message.headers.to,
    date: message.date,
    snippet: message.snippet,
  };
}

function toThreadMessage(message: ParsedMessage) {
  const email = getEmailForLLM(message, { maxLength: READ_MESSAGE_MAX_LENGTH });
  return {
    messageId: message.id,
    threadId: message.threadId,
    from: email.from,
    to: email.to,
    cc: email.cc,
    subject: email.subject,
    date: email.date?.toISOString() ?? message.date,
    content: email.content,
    attachments: [...(message.attachments ?? []), ...message.inline].map(
      (attachment) => ({
        attachmentId: attachment.attachmentId,
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        size: attachment.size,
      }),
    ),
  };
}

function bodyToHtml(body: string) {
  if (/<[a-z][\s\S]*>/i.test(body)) return body;
  return textToHtmlParagraphs(body);
}

// Provider attachment IDs are not stable across fetches (Gmail), so the type
// comes from the bytes rather than from message metadata.
function detectExtractableMimeType(buffer: Buffer) {
  if (buffer.subarray(0, 5).toString("latin1") === "%PDF-") {
    return "application/pdf";
  }
  if (!buffer.includes(0)) return "text/plain";
  return null;
}
