import { z } from "zod";
import { mapWithConcurrency } from "@/utils/async";
import type { EmailLabel, EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  accountSelector,
  type McpToolContext,
  mailboxReadAnnotations,
  mailboxWriteAnnotations,
  optionalStringArray,
  resolveMcpMailbox,
} from "@/utils/mcp/tools/context";
import {
  findMutedLabel,
  getOrCreateMutedLabel,
  listMutedThreads,
  muteThread,
  unmuteThread,
} from "@/utils/mute/mute";

// Mute, as Shift+M on the mail screen: the conversation is marked done and
// later replies skip the inbox, filed away read with the "Inbox Zero/Muted" label. Each
// tool calls the helper the mail screen and incoming-mail processing use.
// Gmail's own mute is not reachable through the Gmail API, so a conversation
// muted here is not muted in Gmail's own apps.

const MAX_THREADS_PER_CALL = 50;
const THREAD_NOT_FOUND = "Thread not found in the selected mailbox.";
const LIST_DEFAULT = 25;
const LIST_MAX = 50;
// Microsoft Graph allows four concurrent requests per mailbox. Listing stays
// below that, as the Reminders list does, so a slot is left for sync and mail
// actions.
export const DETAIL_CONCURRENCY = 3;

export const muteToolsInstructions =
  "mute_threads mutes conversations like Shift+M: they are marked done and later replies skip the inbox; unmute_threads ends that, and list_muted_threads is the Muted view.";

const threadIdsShape = {
  threadIds: z
    .array(z.string().trim().min(1).max(512))
    .min(1)
    .max(MAX_THREADS_PER_CALL)
    .describe(`One or more thread IDs, up to ${MAX_THREADS_PER_CALL}.`),
};

const listMutedInputShape = {
  ...mcpAccountSelectorShape,
  limit: z
    .number()
    .int()
    .min(1)
    .max(LIST_MAX)
    .optional()
    .describe(`How many to list, newest mute first. Default ${LIST_DEFAULT}.`),
  cursor: z
    .string()
    .max(200)
    .optional()
    .describe("nextCursor from the previous call, for the next page."),
};

type AccountSelector = { emailAccountId?: string; emailAddress?: string };
type ThreadArgs = AccountSelector & {
  threadIds: string[];
  userId: string;
  logger: Logger;
};
type ThreadOutcome =
  | { threadId: string; ok: true }
  | { threadId: string; ok: false; error: string };

export function registerMuteTools({
  server,
  userId,
  logger,
  runTool,
}: McpToolContext) {
  const threadArgs = (args: Record<string, unknown>) => ({
    userId,
    logger,
    threadIds: optionalStringArray(args.threadIds) ?? [],
    ...accountSelector(args),
  });

  server.registerTool(
    "mute_threads",
    {
      title: "Mute threads",
      description:
        "Mute conversations, like Shift+M on the mail screen: each is labelled Muted, archived and marked read, and every later reply skips the inbox (filed away read, no rules, no notifications). unmute_threads ends it. Reports each thread's outcome.",
      inputSchema: { ...mcpAccountSelectorShape, ...threadIdsShape },
      annotations: { ...mailboxWriteAnnotations, title: "Mute threads" },
    },
    runTool("mute_threads", "mcp:write", async (args) =>
      muteThreadsForMcp(threadArgs(args)),
    ),
  );

  server.registerTool(
    "unmute_threads",
    {
      title: "Unmute threads",
      description:
        "Unmute conversations: the Muted label comes off and later replies reach the inbox again. The conversation stays where it is; update_threads with action unarchive moves it back to the inbox.",
      inputSchema: { ...mcpAccountSelectorShape, ...threadIdsShape },
      annotations: { ...mailboxWriteAnnotations, title: "Unmute threads" },
    },
    runTool("unmute_threads", "mcp:write", async (args) =>
      unmuteThreadsForMcp(threadArgs(args)),
    ),
  );

  server.registerTool(
    "list_muted_threads",
    {
      title: "List muted threads",
      description:
        "List muted conversations, most recently muted first, with when each was muted and the latest message's subject and sender: the mail screen's Muted view.",
      inputSchema: listMutedInputShape,
      annotations: { ...mailboxReadAnnotations, title: "List muted threads" },
    },
    runTool("list_muted_threads", "mcp:read", async (args) =>
      listMutedForMcp({
        userId,
        logger,
        ...accountSelector(args),
        limit: typeof args.limit === "number" ? args.limit : undefined,
        cursor: typeof args.cursor === "string" ? args.cursor : undefined,
      }),
    ),
  );
}

export async function muteThreadsForMcp({
  userId,
  logger,
  threadIds,
  ...selector
}: ThreadArgs) {
  const ids = uniqueThreadIds(threadIds);
  const { emailAccount, provider } = await resolveMcpMailbox({
    userId,
    logger,
    ...selector,
  });
  const label = await getOrCreateMutedLabel(provider);
  const threads = await forEachThread(provider, ids, (id, thread) =>
    muteThread({
      emailAccountId: emailAccount.id,
      ownerEmail: emailAccount.email,
      provider,
      threadId: id,
      messages: thread.messages,
      label,
    }),
  );
  logger.info("MCP threads muted", {
    emailAccountId: emailAccount.id,
    count: ids.length,
  });
  return { emailAccount, label: serializeLabel(label), ...summarize(threads) };
}

export async function unmuteThreadsForMcp({
  userId,
  logger,
  threadIds,
  ...selector
}: ThreadArgs) {
  const ids = uniqueThreadIds(threadIds);
  const { emailAccount, provider } = await resolveMcpMailbox({
    userId,
    logger,
    ...selector,
  });
  const label = await findMutedLabel(provider);
  const threads = await forEachThread(provider, ids, (id) =>
    unmuteThread({
      emailAccountId: emailAccount.id,
      provider,
      threadId: id,
      label,
    }),
  );
  logger.info("MCP threads unmuted", {
    emailAccountId: emailAccount.id,
    count: ids.length,
  });
  return { emailAccount, ...summarize(threads) };
}

export async function listMutedForMcp({
  userId,
  logger,
  limit = LIST_DEFAULT,
  cursor,
  ...selector
}: AccountSelector & {
  userId: string;
  logger: Logger;
  limit?: number;
  cursor?: string;
}) {
  const { emailAccount, provider } = await resolveMcpMailbox({
    userId,
    logger,
    ...selector,
  });
  const page = await listMutedThreads({
    emailAccountId: emailAccount.id,
    limit,
    cursor,
  });
  const details = await mapWithConcurrency(
    page.threads,
    DETAIL_CONCURRENCY,
    (thread) => latestMessageSummary(provider, thread.threadId),
  );
  return {
    emailAccount,
    count: page.threads.length,
    threads: page.threads.map((thread, index) => ({
      threadId: thread.threadId,
      mutedAt: thread.mutedAt.toISOString(),
      ...details[index],
    })),
    nextCursor: page.nextCursor,
  };
}

async function latestMessageSummary(provider: EmailProvider, threadId: string) {
  try {
    const message = await provider.getLatestMessageInThread(threadId);
    if (!message) return { missing: true };
    return {
      subject: message.subject ?? message.headers.subject ?? "",
      from: message.headers.from ?? "",
    };
  } catch {
    return { missing: true };
  }
}

function serializeLabel(label: EmailLabel) {
  return { id: label.id, name: label.name };
}

function uniqueThreadIds(threadIds: string[]) {
  const ids = [...new Set(threadIds)];
  if (!ids.length) throw new Error("Give at least one thread ID.");
  if (ids.length > MAX_THREADS_PER_CALL)
    throw new Error(`At most ${MAX_THREADS_PER_CALL} threads per call.`);
  return ids;
}

// One thread at a time keeps a batch inside the provider's per-mailbox quota;
// a failure is reported for that thread and the rest still run.
async function forEachThread(
  provider: EmailProvider,
  threadIds: string[],
  change: (
    threadId: string,
    thread: Awaited<ReturnType<EmailProvider["getThread"]>>,
  ) => Promise<unknown>,
): Promise<ThreadOutcome[]> {
  const outcomes: ThreadOutcome[] = [];
  for (const threadId of threadIds) {
    try {
      const thread = await provider.getThread(threadId);
      if (!thread.messages.length) throw new Error(THREAD_NOT_FOUND);
      await change(threadId, thread);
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
