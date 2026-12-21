import { z } from "zod";
import { env } from "@/env";
import { SafeError } from "@/utils/error";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  accountSelector,
  mailboxDestructiveAnnotations,
  mailboxWriteAnnotations,
  type McpToolContext,
  optionalString,
  readOnlyAnnotations,
  resolveMcpMailbox,
} from "@/utils/mcp/tools/context";
import {
  blockSender,
  listBlockedSenders,
  unblockSender,
} from "@/utils/senders/block";

// Block sender / Block domain and the Blocked Senders list, as in the mail
// screen's Command K. A block is a provider filter (Gmail: into Trash;
// Outlook: into Junk Email) that Inbox Zero records so it can be listed and
// removed. All three register only with the mailbox tools, because a block
// changes the mailbox's own filters.

export const blockToolsInstructions =
  "add_blocked_sender sends future mail from an address or a whole domain out of the inbox (Gmail: Trash, Outlook: Junk Email); list_blocked_senders and remove_blocked_sender manage those blocks.";

const addBlockedSenderInputShape = {
  ...mcpAccountSelectorShape,
  value: z
    .string()
    .trim()
    .min(1)
    .max(320)
    .describe(
      "The sender to block: an email address, or for a domain block a domain such as example.com (an address also works, its domain is used).",
    ),
  kind: z
    .enum(["address", "domain"])
    .optional()
    .describe(
      "address blocks one sender, domain blocks every address at the domain. Default: address when value is an address, domain otherwise. Shared mail domains such as gmail.com can't be blocked as a whole.",
    ),
};

const removeBlockedSenderInputShape = {
  ...mcpAccountSelectorShape,
  id: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("The block's id from list_blocked_senders."),
  value: z
    .string()
    .trim()
    .min(1)
    .max(320)
    .optional()
    .describe("Or the blocked address or domain."),
};

export function registerBlockTools({
  server,
  userId,
  logger,
  runTool,
}: McpToolContext) {
  if (!env.MCP_MAILBOX_TOOLS_ENABLED) return;

  server.registerTool(
    "list_blocked_senders",
    {
      title: "List blocked senders",
      description:
        "List the addresses and domains blocked from this mailbox, newest first, with the id remove_blocked_sender takes.",
      inputSchema: { ...mcpAccountSelectorShape },
      annotations: { ...readOnlyAnnotations, title: "List blocked senders" },
    },
    runTool("list_blocked_senders", "mcp:read", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const blockedSenders = await listBlockedSenders(emailAccount.id);
      return { emailAccount, blockedSenders };
    }),
  );

  server.registerTool(
    "add_blocked_sender",
    {
      title: "Block sender or domain",
      description:
        "Block an address or a whole domain: the mailbox gets a filter that sends its future mail out of the inbox, on Gmail to Trash (emptied after about 30 days) and on Outlook to Junk Email. Mail already received is left where it is. Blocking an address that is already blocked succeeds, reports alreadyBlocked and adds no second filter. The account's own address and domain can't be blocked. On Outlook a domain block matches \"@domain\" as text, so it also catches longer domains that start with it (blocking example.co also blocks example.com and example.co.uk); the result's matchesLongerDomains is then true, and a domain that would also catch a shared mail domain or the account's own domain (gmail.co catches gmail.com) is refused.",
      inputSchema: addBlockedSenderInputShape,
      annotations: {
        ...mailboxDestructiveAnnotations,
        title: "Block sender or domain",
      },
    },
    runTool("add_blocked_sender", "mcp:write", async (args) => {
      const value = optionalString(args.value);
      if (!value) throw new SafeError("Give the address or domain to block.");
      const kind =
        args.kind === "address" || args.kind === "domain"
          ? args.kind
          : undefined;
      const { emailAccount, provider } = await resolveMcpMailbox({
        userId,
        logger,
        ...accountSelector(args),
      });
      const blocked = await blockSender({
        emailAccountId: emailAccount.id,
        ownEmail: emailAccount.email,
        emailProvider: provider,
        value,
        kind,
        logger,
      });
      return { emailAccount, blocked };
    }),
  );

  server.registerTool(
    "remove_blocked_sender",
    {
      title: "Unblock sender or domain",
      description:
        "Remove a block made with add_blocked_sender or the mail screen: deletes the mailbox filter so new mail reaches the inbox again. Mail the filter already moved stays where it is. Give id from list_blocked_senders, or the blocked value.",
      inputSchema: removeBlockedSenderInputShape,
      annotations: {
        ...mailboxWriteAnnotations,
        title: "Unblock sender or domain",
      },
    },
    runTool("remove_blocked_sender", "mcp:write", async (args) => {
      const id = optionalString(args.id);
      const value = optionalString(args.value);
      if (!id && !value)
        throw new SafeError("Give the block's id or the blocked value.");
      const { emailAccount, provider } = await resolveMcpMailbox({
        userId,
        logger,
        ...accountSelector(args),
      });
      const unblocked = await unblockSender({
        emailAccountId: emailAccount.id,
        emailProvider: provider,
        id,
        value,
        logger,
      });
      return { emailAccount, unblocked };
    }),
  );
}
