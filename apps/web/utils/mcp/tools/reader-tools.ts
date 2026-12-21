import { z } from "zod";
import type { Logger } from "@/utils/logger";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  accountSelector,
  assertMcpAiAccess,
  type McpToolContext,
  mailboxReadAnnotations,
  resolveMcpMailbox,
} from "@/utils/mcp/tools/context";
import { getThreadSummary } from "@/utils/thread-summary/get-thread-summary";

// The reading view: Auto Summarize's one-line summary of a conversation.

const summarizeThreadInputShape = {
  ...mcpAccountSelectorShape,
  threadId: z
    .string()
    .trim()
    .min(1)
    .describe("Thread ID from search_inbox or read_thread."),
};

export function registerReaderTools({
  server,
  userId,
  logger,
  runTool,
}: McpToolContext) {
  server.registerTool(
    "summarize_thread",
    {
      title: "Summarize thread",
      description:
        "Summarize a thread in one sentence with the mailbox's AI, the same summary the mail screen's Auto Summarize shows above the conversation: where it stands and what is asked of the user. The summary is stored until a new message arrives, so asking again is free. Works on any thread, short ones included. Changes nothing in the mailbox.",
      inputSchema: summarizeThreadInputShape,
      annotations: { ...mailboxReadAnnotations, title: "Summarize thread" },
    },
    runTool("summarize_thread", "mcp:read", async (args) =>
      summarizeThreadForMcp({
        userId,
        logger,
        threadId: String(args.threadId),
        ...accountSelector(args),
      }),
    ),
  );
}

export async function summarizeThreadForMcp({
  userId,
  logger,
  threadId,
  ...selector
}: {
  userId: string;
  logger: Logger;
  threadId: string;
  emailAccountId?: string;
  emailAddress?: string;
}) {
  await assertMcpAiAccess(userId);
  const { emailAccount, provider } = await resolveMcpMailbox({
    userId,
    logger,
    ...selector,
  });
  const result = await getThreadSummary({
    emailAccountId: emailAccount.id,
    emailProvider: provider,
    threadId,
    automatic: false,
  });
  if (result.status !== "ready")
    throw new Error("This thread could not be summarized.");
  return {
    emailAccount,
    threadId,
    summary: result.summary,
    lastMessageId: result.lastMessageId,
    cached: result.cached,
  };
}
