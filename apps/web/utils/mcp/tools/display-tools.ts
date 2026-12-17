import { z } from "zod";
import { env } from "@/env";
import { createEmailProvider } from "@/utils/email/provider";
import {
  listRecentOpens,
  RECENT_OPENS_DEFAULT_LIMIT,
  RECENT_OPENS_MAX_LIMIT,
} from "@/utils/email/sent-message-open/recent-opens";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  accountSelector,
  mailboxReadAnnotations,
  type McpToolContext,
} from "@/utils/mcp/tools/context";

// Display tools: what the mail screen shows beyond the conversations
// themselves. Recent Opens reads sent messages' subjects and recipients, so
// it registers only when the mailbox tools are switched on.

export function registerDisplayTools({
  server,
  userId,
  logger,
  runTool,
}: McpToolContext) {
  if (!env.MCP_MAILBOX_TOOLS_ENABLED) return;

  server.registerTool(
    "list_recent_opens",
    {
      title: "List recent opens",
      description:
        "List the mailbox's sent messages that recipients opened, most recently opened first (Superhuman's Recent Opens): who each went to, the subject, first and last open, and how many opens. Opens are recorded only while read statuses are on (readStatusEnabled); one tracking pixel serves every recipient, so an open cannot name which recipient opened it.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        limit: z
          .number()
          .int()
          .min(1)
          .max(RECENT_OPENS_MAX_LIMIT)
          .optional()
          .describe(
            `How many messages to return, newest open first. Default ${RECENT_OPENS_DEFAULT_LIMIT}.`,
          ),
      },
      annotations: { ...mailboxReadAnnotations, title: "List recent opens" },
    },
    runTool("list_recent_opens", "mcp:read", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const { readStatusEnabled, opens } = await listRecentOpens({
        emailAccountId: emailAccount.id,
        limit:
          typeof args.limit === "number"
            ? args.limit
            : RECENT_OPENS_DEFAULT_LIMIT,
        logger,
        getProvider: () =>
          createEmailProvider({
            emailAccountId: emailAccount.id,
            provider: emailAccount.provider,
            logger,
          }),
      });
      return { emailAccount, readStatusEnabled, opens };
    }),
  );
}
