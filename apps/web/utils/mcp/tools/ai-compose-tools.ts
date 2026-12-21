import { z } from "zod";
import { env } from "@/env";
import { getReplySuggestions } from "@/utils/ai/reply/instant-replies";
import type { Logger } from "@/utils/logger";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  accountSelector,
  assertMcpAiAccess,
  type McpToolContext,
  mailboxReadAnnotations,
  resolveMcpMailbox,
} from "@/utils/mcp/tools/context";

// The composer's AI features (Superhuman's Instant Reply), calling the same
// helpers as the mail screen.

export const aiComposeToolsInstructions =
  "get_reply_suggestions returns three short suggested replies to a thread's latest message (Superhuman's Instant Reply), or why there are none; it never drafts or sends.";

const replySuggestionsInputShape = {
  ...mcpAccountSelectorShape,
  threadId: z
    .string()
    .trim()
    .min(1)
    .describe("Thread ID from search_inbox or read_thread."),
};

export function registerAiComposeTools({
  server,
  userId,
  logger,
  runTool,
}: McpToolContext) {
  // Reads the mailbox, so it follows the mailbox tools switch.
  if (!env.MCP_MAILBOX_TOOLS_ENABLED) return;

  server.registerTool(
    "get_reply_suggestions",
    {
      title: "Get reply suggestions",
      description:
        "Suggest three short replies to the latest message of a thread in the user's voice, like Instant Reply under an open conversation in the mail screen. Suggestions are only made when the latest message is from someone else, addressed to the user, not automated, and asks for an answer; otherwise suggestions is empty and skipReason says why (sent_by_user, draft_exists, user_only_cc, automated, no_reply_needed). Results are cached per message. Changes nothing in the mailbox: to use one, pass its text to create_draft as a reply.",
      inputSchema: replySuggestionsInputShape,
      annotations: {
        ...mailboxReadAnnotations,
        title: "Get reply suggestions",
      },
    },
    runTool("get_reply_suggestions", "mcp:read", async (args) =>
      getReplySuggestionsForMcp({
        userId,
        logger,
        threadId: String(args.threadId),
        ...accountSelector(args),
      }),
    ),
  );
}

export async function getReplySuggestionsForMcp({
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
  const result = await getReplySuggestions({
    emailAccountId: emailAccount.id,
    emailProvider: provider,
    threadId,
    logger,
  });
  return {
    emailAccount,
    threadId,
    messageId: result.messageId,
    suggestions: result.suggestions,
    skipReason: result.skipReason,
  };
}
