import chunk from "lodash/chunk";
import { z } from "zod";
import { bcp47LanguageTag } from "@/app/api/ai/translate/validation";
import { translateThreadMessages } from "@/utils/ai/translate-thread";
import { mapWithConcurrency } from "@/utils/async";
import { getLabelCounts } from "@/utils/email/label-counts";
import { getConversationSubject } from "@/utils/email/subject";
import { isMicrosoftProvider } from "@/utils/email/provider-types";
import type { EmailProvider } from "@/utils/email/types";
import { GmailLabel } from "@/utils/gmail/label";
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
// A few threads at a time keeps a batch inside the provider's per-mailbox
// quota; Outlook already moves each thread's messages in parallel.
const MOVE_CONCURRENCY = 3;
const DEFAULT_SOURCE_BYTES = 200_000;
const MAX_SOURCE_BYTES = 1_000_000;
// One slot of the translator's 20-text limit goes to the subject.
const TRANSLATE_BATCH_SIZE = 19;
const MAX_TRANSLATED_MESSAGES = 100;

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
      "Where to move the threads: an Outlook folder ID or path from list_folders (a path with / between folder names also works, and a folder name when only one folder has it), or a Gmail label name or ID from list_labels.",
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
      `How much of the source to read and return, default ${DEFAULT_SOURCE_BYTES} bytes, at most ${MAX_SOURCE_BYTES}.`,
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
        "Move threads out of the inbox to a folder or label, like V in the mail screen. Outlook moves them to the folder; Gmail adds the label and archives them in one change. Reports each thread's outcome; a thread counts as moved only when all of its messages were.",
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
        'List an Outlook mailbox\'s folders with their IDs, full paths (folder names joined by " ⦙ "), message counts and unread counts, as move targets for move_thread. Gmail has labels instead of folders: use list_labels there.',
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
        "Count total and unread mail in each view the sidebar shows: Gmail's Inbox, Drafts, Sent, its categories and user labels, counted as conversations, or every Outlook folder, counted as messages (two messages of one conversation count twice). partial is true when some counts could not be read.",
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
        "Return the start of one message's raw RFC 822 source (all headers, MIME parts, encoded bodies), like Show original in the mail screen. Use it to check authentication results, routing or exact headers; read_thread is the way to read content. encoding says how source is given: utf8 when the bytes are valid UTF-8 text, otherwise base64 of the exact bytes. sizeBytes is the whole message's size, null when Outlook's source was cut off before its end.",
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
      description: `Translate a thread's subject and the new text of each of its messages (the latest ${MAX_TRANSLATED_MESSAGES} in a longer thread) with the mailbox's AI, like Translate in the mail screen. Quoted history is left out. Returns each message's translation and detected source language; changes nothing in the mailbox.`,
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
      provider.moveThreadToFolder(id, emailAccount.email, folder.id, {
        requireMoved: true,
      }),
    );
    return {
      emailAccount,
      target: { kind: "folder", id: folder.id, name: folder.path },
      ...summarize(threads),
    };
  }

  const label = findLabel(
    await provider.getLabels({ includeHidden: true }),
    target,
  );
  const threads = await forEachThread(ids, async (id) => {
    // One thread-level change adds the label and leaves the inbox together,
    // so a failure cannot leave the thread labelled but still in the inbox.
    await provider.archiveThreadWithLabel(id, emailAccount.email, label.id);
    // The provider skips a thread that is gone, so the result is read back.
    const { messages } = await provider.getThread(id);
    if (!messages.length)
      throw new Error("Thread not found in the selected mailbox.");
    const moved = messages.filter(
      (message) =>
        message.labelIds?.includes(label.id) &&
        !message.labelIds.includes(GmailLabel.INBOX),
    ).length;
    if (moved < messages.length)
      throw new Error(
        `Only ${moved} of the thread's ${messages.length} messages were moved.`,
      );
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
      path: folder.path,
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
  const { source, sizeBytes, truncated } =
    await provider.getMessageSourcePrefix(messageId, limit);
  return {
    emailAccount,
    messageId,
    sizeBytes,
    truncated,
    ...encodeSource(source, truncated),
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
  // Every page of the conversation, so the latest messages are really the
  // latest; the providers return it oldest first.
  const thread = await provider.getThread(threadId, { complete: true });
  if (!thread.messages.length)
    throw new Error("Thread not found in the selected mailbox.");
  const selected = thread.messages.slice(-MAX_TRANSLATED_MESSAGES);
  // The conversation is titled by its first message, which a long thread's
  // selection may leave out.
  const subject = getConversationSubject(thread.messages) ?? "";

  let subjectTranslation = "";
  const messages: Awaited<
    ReturnType<typeof translateThreadMessages>
  >["messages"] = [];
  const missingIds: string[] = [];
  // Batches run one after another, like the mail screen's, so a long thread
  // does not start many AI calls at once.
  for (const [index, batch] of chunk(
    selected.map((message) => message.id),
    TRANSLATE_BATCH_SIZE,
  ).entries()) {
    const translation = await translateThreadMessages({
      emailAccountId: emailAccount.id,
      getEmailProvider: async () => provider,
      messageIds: batch,
      targetLanguage,
      subject: index === 0 ? subject : "",
      // A message deleted since the thread was read can leave a batch empty;
      // it is reported as missing and the other batches still count.
      allowNoneFound: true,
    });
    if (index === 0) subjectTranslation = translation.subject;
    messages.push(...translation.messages);
    missingIds.push(...translation.missingIds);
  }

  const notes = [
    thread.messages.length > selected.length &&
      `Only the latest ${selected.length} of ${thread.messages.length} messages were translated.`,
    missingIds.length > 0 &&
      `${missingIds.length} of them could not be read from the mailbox, so they are untranslated: ${missingIds.join(", ")}.`,
  ].filter(Boolean);
  return {
    emailAccount,
    threadId,
    targetLanguage,
    subject: subjectTranslation,
    messages,
    ...(notes.length && { note: notes.join(" ") }),
  };
}

// A failure is reported for its thread and the rest still run.
async function forEachThread(
  threadIds: string[],
  change: (threadId: string) => Promise<unknown>,
): Promise<ThreadOutcome[]> {
  return mapWithConcurrency(
    threadIds,
    MOVE_CONCURRENCY,
    async (threadId): Promise<ThreadOutcome> => {
      try {
        await change(threadId);
        return { threadId, ok: true };
      } catch (error) {
        return {
          threadId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );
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

// Most exact reference first: an ID, the full path list_folders shows, the
// path written with /, then a folder name or system folder type. A folder
// whose own name holds a / is reached by its full path, so it never collides
// with a nested folder the / form also names.
function findFolder(
  folders: ReturnType<typeof flattenOutlookFolders>,
  ref: string,
) {
  const byId = folders.find((folder) => folder.id === ref);
  if (byId) return byId;
  const wanted = ref.trim().toLowerCase();
  const matchers = [
    (folder: (typeof folders)[number]) =>
      normalizeFolderPath(folder.path, FOLDER_SEPARATOR) ===
      normalizeFolderPath(ref, FOLDER_SEPARATOR),
    (folder: (typeof folders)[number]) =>
      normalizeFolderPath(
        folder.path.split(FOLDER_SEPARATOR).join("/"),
        "/",
      ) === normalizeFolderPath(ref, "/"),
    (folder: (typeof folders)[number]) =>
      folder.displayName.trim().toLowerCase() === wanted ||
      folder.systemType?.toLowerCase() === wanted,
  ];
  for (const matches of matchers) {
    const found = folders.filter(matches);
    if (found.length === 1) return found[0];
    if (found.length > 1)
      throw new Error(
        `Several folders match "${ref}". Give the folder's ID or full path from list_folders.`,
      );
  }
  throw new Error(
    `Unknown folder "${ref}". list_folders shows this mailbox's folders.`,
  );
}

// Parts are compared case-insensitively and joined with a character no folder
// name holds, so "A/B" as one name never equals the path A ⦙ B.
function normalizeFolderPath(path: string, separator: string) {
  return path
    .split(separator.trim())
    .map((part) => part.trim().toLowerCase())
    .join("\u0000");
}

// Lossless either way: text when the bytes are UTF-8, otherwise base64, so a
// source in another charset reaches the client byte for byte. A character the
// cap cut in two is left out of the text rather than garbled.
function encodeSource(bytes: Buffer, truncated: boolean) {
  try {
    return {
      encoding: "utf8" as const,
      source: new TextDecoder("utf-8", { fatal: true }).decode(bytes, {
        stream: truncated,
      }),
    };
  } catch {
    return { encoding: "base64" as const, source: bytes.toString("base64") };
  }
}
