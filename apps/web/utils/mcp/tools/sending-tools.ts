import { z } from "zod";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  accountSelector,
  type McpToolContext,
  mailboxReadAnnotations,
} from "@/utils/mcp/tools/context";
import { getSmartSendSuggestion } from "@/utils/smart-send/suggest";

// Sending helpers beyond the composer tools: Superhuman's Smart Send. The
// time comes from the same helper the composer's Send later picker calls, and
// is meant for schedule_email's sendAt. Reading a contact's reply history
// touches the mailbox, so the group only registers with the mailbox tools.

export const sendingToolsInstructions =
  "get_smart_send_time suggests when to send to given recipients (Superhuman's Smart Send), for schedule_email's sendAt.";

export function registerSendingTools({
  server,
  userId,
  logger,
  runTool,
}: McpToolContext) {
  server.registerTool(
    "get_smart_send_time",
    {
      title: "Get Smart Send time",
      description:
        "Suggest when to send an email so it lands when the recipients usually reply to you (Superhuman's Smart Send): the next weekday time inside working hours (08:00 to 18:00 in timeZone) at the hour they most often replied, read from this mailbox's history and cached per contact. With fewer than 5 replies to learn from it falls back to the next weekday at 09:00. Returns sendAt (ISO 8601, for schedule_email), a one-line reason, and how many replies it is based on. Sends nothing.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        recipients: z
          .array(z.string().trim().min(1).max(2000))
          .min(1)
          .max(30)
          .describe(
            "Recipient addresses, or To/Cc header values. Your own address is ignored; the first 5 distinct recipients are read.",
          ),
        timeZone: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "IANA time zone for working hours, such as Europe/Berlin. Defaults to the account's time zone, then UTC.",
          ),
      },
      annotations: { ...mailboxReadAnnotations, title: "Get Smart Send time" },
    },
    runTool("get_smart_send_time", "mcp:read", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const recipients = Array.isArray(args.recipients)
        ? args.recipients.filter(
            (item): item is string => typeof item === "string",
          )
        : [];
      const suggestion = await getSmartSendSuggestion({
        emailAccountId: emailAccount.id,
        recipients,
        timeZone: typeof args.timeZone === "string" ? args.timeZone : null,
        logger,
      });
      return {
        emailAccount,
        sendAt: suggestion.sendAt.toISOString(),
        timeZone: suggestion.timeZone,
        reason: suggestion.reason,
        basedOn: suggestion.source,
        repliesConsidered: suggestion.samples,
        repliesInSuggestedHour: suggestion.peakSamples,
        recipients: suggestion.contacts,
      };
    }),
  );
}
