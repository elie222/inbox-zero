import { z } from "zod";
import { bcp47LanguageTag } from "@/app/api/ai/translate/validation";
import { translateThreadMessages } from "@/utils/ai/translate-thread";
import { getLabelCounts } from "@/utils/email/label-counts";
import { isMicrosoftProvider } from "@/utils/email/provider-types";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  accountSelector,
  assertMcpAiAccess,
  type McpToolContext,
  mailboxReadAnnotations,
  mailboxWriteAnnotations,
  optionalStringArray,
  resolveMcpMailbox,
} from "@/utils/mcp/tools/context";
import { followMutedLabelChange } from "@/utils/mute/mute";
import {
  FOLDER_SEPARATOR,
  flattenOutlookFolders,
} from "@/utils/outlook/folders";

// Mail screen actions that update_threads does not cover: moving a thread to
// an Outlook folder (or a Gmail label, archiving it), the sidebar counts,
// raw message source and translation.

const MOVE_MAX_THREADS = 50;
const DEFAULT_SOURCE_BYTES = 200_000;
const MAX_SOURCE_BYTES = 1_000_000;
const MAX_TRANSLATED_MESSAGES = 19;

export const triageToolsInstructions =
  "move_thread moves threads to an Outlook folder (list_folders) or a Gmail label; get_mailbox_counts, get_message_source and translate_thread only read.";

const moveInputShape = {
  ...mcpAccountSelectorShape,
  threadIds: z
    .array(z.string().trim().min(1).max(512))
    .min(1)
    .max(MOVE_MAX_THREADS)
    .describe("One or more thread IDs to move."),
  target: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Where to move the threads: an Outlook folder name, path or ID from list_folders, or a Gmail label name or ID from list_labels.",
    ),
};

const messageSourceInputShape = {
  ...mcpAccountSelectorShape,
  messageId: z
    .string()
    .trim()
    .min(1)
    .describe("Message ID from search_inbox or read_thread."),
  maxBytes: z
    .number()
    .int()
    .min(1000)
    .max(MAX_SOURCE_BYTES)
    .optional()
    .describe(
      `How much of the source to return, default ${DEFAULT_SOURCE_BYTES} bytes, at most ${MAX_SOURCE_BYTES}.`,
    ),
};

const translateInputShape = {
  ...mcpAccountSelectorShape,
  threadId: z
    .string()
    .trim()
    .min(1)
    .describe("Thread ID from search_inbox or read_thread."),
  targetLanguage: bcp47LanguageTag.describe(
    "Language to translate into, as a BCP 47 tag such as en, de or pt-BR.",
  ),
};

type AccountSelector = { emailAccountId?: string; emailAddress?: string };
type ThreadOutcome =
  | { threadId: string; ok: true }
  | { threadId: string; ok: false; error: string };

export function registerTriageTools({
  server,
  userId,
  logger,
  runTool,
}: McpToolContext) {
  server.registerTool(
    "move_thread",
    {
      title: "Move thread",
      description:
        "Move threads out of the inbox to a folder or label, like V in the mail screen. Outlook moves them to the folder; Gmail adds the label and archives them. Reports each thread's outcome.",
      inputSchema: moveInputShape,
      annotations: { ...mailboxWriteAnnotations, title: "Move thread" },
    },
    runTool("move_thread", "mcp:write", async (args) =>
      moveThreadsForMcp({
        userId,
        logger,
        threadIds: optionalStringArray(args.threadIds) ?? [],
        target: String(args.target),
        ...accountSelector(args),
      }),
    ),
  );

  server.registerTool(
    "list_folders",
    {
      title: "List folders",
      description:
        "List an Outlook mailbox's folders with their paths, IDs and counts, as move targets for move_thread. Gmail has labels instead of folders: use list_labels there.",
      inputSchema: mcpAccountSelectorShape,
      annotations: { ...mailboxReadAnnotations, title: "List folders" },
    },
    runTool("list_folders", "mcp:read", async (args) =>
      listFoldersForMcp({ userId, logger, ...accountSelector(args) }),
    ),
  );

  server.registerTool(
    "get_mailbox_counts",
    {
      title: "Get mailbox counts",
      description:
        "Count conversations, total and unread, in each view the sidebar shows: Gmail's Inbox, Drafts, Sent, its categories and user labels, or every Outlook folder. partial is true when some counts could not be read.",
      inputSchema: mcpAccountSelectorShape,
      annotations: { ...mailboxReadAnnotations, title: "Get mailbox counts" },
    },
    runTool("get_mailbox_counts", "mcp:read", async (args) =>
      getMailboxCountsForMcp({ userId, logger, ...accountSelector(args) }),
    ),
  );

  server.registerTool(
    "get_message_source",
    {
      title: "Get message source",
      description:
        "Return one message's raw RFC 822 source (all headers, MIME parts, encoded bodies), like Show original in the mail screen. Use it to check authentication results, routing or exact headers; read_thread is the way to read content.",
      inputSchema: messageSourceInputShape,
      annotations: { ...mailboxReadAnnotations, title: "Get message source" },
    },
    runTool("get_message_source", "mcp:read", async (args) =>
      getMessageSourceForMcp({
        userId,
        logger,
        messageId: String(args.messageId),
        maxBytes: typeof args.maxBytes === "number" ? args.maxBytes : undefined,
        ...accountSelector(args),
      }),
    ),
  );

  server.registerTool(
    "translate_thread",
    {
      title: "Translate thread",
      description: `Translate a thread's subject and the new text of each of its latest ${MAX_TRANSLATED_MESSAGES} messages with the mailbox's AI, like Translate in the mail screen. Quoted history is left out. Returns each message's translation and detected source language; changes nothing in the mailbox.`,
      inputSchema: translateInputShape,
      annotations: { ...mailboxReadAnnotations, title: "Translate thread" },
    },
    runTool("translate_thread", "mcp:read", async (args) =>
      translateThreadForMcp({
        userId,
        logger,
        threadId: String(args.threadId),
        targetLanguage: String(args.targetLanguage),
        ...accountSelector(args),
      }),
    ),
  );
}

export async function moveThreadsForMcp({
  userId,
  logger,
  threadIds,
  target,
  ...selector
}: AccountSelector & {
  userId: string;
  logger: Logger;
  threadIds: string[];
  target: string;
}) {
  const ids = [...new Set(threadIds)];
  if (!ids.length) throw new Error("Give at least one thread ID.");
  const { emailAccount, provider } = await resolveMcpMailbox({
    userId,
    logger,
    ...selector,
  });

  if (isMicrosoftProvider(provider.name)) {
    const folder = findFolder(
      flattenOutlookFolders(await provider.getFolders()),
      target,
    );
    const threads = await forEachThread(ids, (id) =>
      provider.moveThreadToFolder(id, emailAccount.email, folder.id),
    );
    return {
      emailAccount,
      target: { kind: "folder", id: folder.id, name: displayPath(folder.path) },
      ...summarize(threads),
    };
  }

  const label = findLabel(
    await provider.getLabels({ includeHidden: true }),
    target,
  );
  const threads = await forEachThread(ids, async (id) => {
    const thread = await provider.getThread(id);
    if (!thread.messages.length)
      throw new Error("Thread not found in the selected mailbox.");
    for (const message of thread.messages)
      await provider.labelMessage({
        messageId: message.id,
        labelId: label.id,
        labelName: label.name,
      });
    await provider.archiveThread(id, emailAccount.email);
  });
  // Moving to the Muted label mutes the conversation.
  await followMutedLabelChange({
    emailAccountId: emailAccount.id,
    threadIds: threads.flatMap((thread) =>
      thread.ok ? [thread.threadId] : [],
    ),
    added: [label],
  });
  return {
    emailAccount,
    target: { kind: "label", id: label.id, name: label.name },
    ...summarize(threads),
  };
}

export async function listFoldersForMcp({
  userId,
  logger,
  ...selector
}: AccountSelector & { userId: string; logger: Logger }) {
  const { emailAccount, provider } = await resolveMcpMailbox({
    userId,
    logger,
    ...selector,
  });
  if (!isMicrosoftProvider(provider.name)) {
    return {
      emailAccount,
      folders: [],
      note: "Gmail has labels instead of folders. list_labels names the move targets for move_thread.",
    };
  }
  const folders = flattenOutlookFolders(await provider.getFolders());
  return {
    emailAccount,
    folders: folders.map((folder) => ({
      id: folder.id,
      name: folder.displayName,
      path: displayPath(folder.path),
      ...(folder.systemType && { systemType: folder.systemType }),
      total: folder.totalItemCount ?? 0,
      unread: folder.unreadItemCount ?? 0,
    })),
  };
}

export async function getMailboxCountsForMcp({
  userId,
  logger,
  ...selector
}: AccountSelector & { userId: string; logger: Logger }) {
  const { emailAccount, provider } = await resolveMcpMailbox({
    userId,
    logger,
    ...selector,
  });
  const { counts, partial } = await getLabelCounts({
    emailProvider: provider,
    logger,
  });
  return { emailAccount, counts, partial };
}

export async function getMessageSourceForMcp({
  userId,
  logger,
  messageId,
  maxBytes = DEFAULT_SOURCE_BYTES,
  ...selector
}: AccountSelector & {
  userId: string;
  logger: Logger;
  messageId: string;
  maxBytes?: number;
}) {
  const limit = Math.min(maxBytes, MAX_SOURCE_BYTES);
  const { emailAccount, provider } = await resolveMcpMailbox({
    userId,
    logger,
    ...selector,
  });
  const source = await provider.getMessageSource(messageId);
  return {
    emailAccount,
    messageId,
    sizeBytes: source.length,
    truncated: source.length > limit,
    source: source.subarray(0, limit).toString("utf8"),
  };
}

export async function translateThreadForMcp({
  userId,
  logger,
  threadId,
  targetLanguage,
  ...selector
}: AccountSelector & {
  userId: string;
  logger: Logger;
  threadId: string;
  targetLanguage: string;
}) {
  await assertMcpAiAccess(userId);
  const { emailAccount, provider } = await resolveMcpMailbox({
    userId,
    logger,
    ...selector,
  });
  const thread = await provider.getThread(threadId);
  if (!thread.messages.length)
    throw new Error("Thread not found in the selected mailbox.");
  const messages = thread.messages.slice(-MAX_TRANSLATED_MESSAGES);
  const translation = await translateThreadMessages({
    emailAccountId: emailAccount.id,
    emailProvider: provider,
    messageIds: messages.map((message) => message.id),
    targetLanguage,
  });
  return {
    emailAccount,
    threadId,
    targetLanguage,
    ...translation,
    ...(thread.messages.length > messages.length && {
      note: `Only the latest ${MAX_TRANSLATED_MESSAGES} of ${thread.messages.length} messages were translated.`,
    }),
  };
}

// One thread at a time keeps a batch inside the provider's per-mailbox quota;
// a failure is reported for that thread and the rest still run.
async function forEachThread(
  threadIds: string[],
  change: (threadId: string) => Promise<unknown>,
): Promise<ThreadOutcome[]> {
  const outcomes: ThreadOutcome[] = [];
  for (const threadId of threadIds) {
    try {
      await change(threadId);
      outcomes.push({ threadId, ok: true });
    } catch (error) {
      outcomes.push({
        threadId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return outcomes;
}

function summarize(threads: ThreadOutcome[]) {
  const failed = threads.filter((thread) => !thread.ok).length;
  return { applied: threads.length - failed, failed, threads };
}

function findLabel(
  labels: Awaited<ReturnType<EmailProvider["getLabels"]>>,
  ref: string,
) {
  const wanted = ref.trim().toLowerCase();
  const label = labels.find(
    (item) => item.id === ref || item.name.toLowerCase() === wanted,
  );
  if (!label)
    throw new Error(
      `Unknown label "${ref}". list_labels shows this mailbox's labels, and create_label creates one.`,
    );
  return label;
}

function findFolder(
  folders: ReturnType<typeof flattenOutlookFolders>,
  ref: string,
) {
  const wanted = normalizeFolderPath(ref);
  const byId = folders.find((folder) => folder.id === ref);
  if (byId) return byId;
  const matches = folders.filter(
    (folder) =>
      normalizeFolderPath(displayPath(folder.path)) === wanted ||
      folder.displayName.trim().toLowerCase() === wanted ||
      folder.systemType?.toLowerCase() === wanted,
  );
  if (matches.length === 1) return matches[0];
  if (matches.length > 1)
    throw new Error(
      `Several folders are called "${ref}". Give the folder's ID or full path from list_folders.`,
    );
  throw new Error(
    `Unknown folder "${ref}". list_folders shows this mailbox's folders.`,
  );
}

function displayPath(path: string) {
  return path.split(FOLDER_SEPARATOR).join("/");
}

function normalizeFolderPath(path: string) {
  return path
    .split("/")
    .map((part) => part.trim().toLowerCase())
    .join("/");
}
