import { z } from "zod";
import {
  calendarEventInputSchema,
  createEventForAccount,
} from "@/utils/calendar/create-event";
import {
  DEFAULT_SHARE_DAYS,
  DEFAULT_SLOT_MINUTES,
  getShareAvailability,
  MAX_SHARE_DAYS,
} from "@/utils/calendar/share-availability";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  accountSelector,
  mailboxDestructiveAnnotations,
  mailboxReadAnnotations,
  type McpToolContext,
} from "@/utils/mcp/tools/context";

// Calendar writes and free time, as on the mail screen: B creates an event
// from a conversation and Cmd+Shift+A in a draft shares free times. Both tools
// call the helpers those screens call. Neither reads or changes the mailbox.

export const calendarToolsInstructions =
  "get_free_slots lists free times in the user's working hours and their booking links; create_calendar_event adds an event and the calendar emails invitations to its guests at once, so call it only when the user asked for that event.";

export function registerCalendarTools({
  server,
  userId,
  logger,
  runTool,
}: McpToolContext) {
  const resolve = (args: Record<string, unknown>) =>
    resolveMcpEmailAccount({ userId, ...accountSelector(args) });

  server.registerTool(
    "create_calendar_event",
    {
      title: "Create calendar event",
      description:
        "Create an event on a connected calendar, like B on the mail screen after the user confirms it. The calendar (Google or Outlook) sends an invitation email to every guest straight away, so it needs the mcp:send permission. Writes to the calendar from calendarId (list_calendars), otherwise the primary enabled one.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        ...calendarEventInputSchema.shape,
      },
      // Invitations leave at once and can't be recalled, as with send_email.
      annotations: {
        ...mailboxDestructiveAnnotations,
        title: "Create calendar event",
      },
    },
    runTool("create_calendar_event", "mcp:send", async (args) => {
      const emailAccount = await resolve(args);
      const { emailAccountId: _id, emailAddress: _address, ...input } = args;
      const event = await createEventForAccount({
        emailAccountId: emailAccount.id,
        input: calendarEventInputSchema.parse(input),
        logger,
      });
      return { emailAccount, event };
    }),
  );

  server.registerTool(
    "get_free_slots",
    {
      title: "Get free slots",
      description:
        "List free times over the next working days, like Share Availability (Cmd+Shift+A) in a draft: the account's working hours from its availability settings (Monday to Friday 9:00 to 17:00 when none are set) minus busy time on every enabled calendar, at least an hour from now. Times are ISO instants with the account's time zone given separately. Also returns the account's booking links.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        days: z
          .number()
          .int()
          .min(1)
          .max(MAX_SHARE_DAYS)
          .optional()
          .describe(
            `Working days to cover, default ${DEFAULT_SHARE_DAYS}, at most ${MAX_SHARE_DAYS}.`,
          ),
        durationMinutes: z
          .number()
          .int()
          .min(15)
          .max(240)
          .optional()
          .describe(
            `Shortest free range worth offering, in minutes, default ${DEFAULT_SLOT_MINUTES}.`,
          ),
        timeZone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "IANA time zone (e.g. Europe/Berlin) to use when the account has none set; the account's own zone wins. Without either, UTC.",
          ),
      },
      annotations: { ...mailboxReadAnnotations, title: "Get free slots" },
    },
    runTool("get_free_slots", "mcp:read", async (args) => {
      const emailAccount = await resolve(args);
      const availability = await getShareAvailability({
        emailAccountId: emailAccount.id,
        logger,
        days: typeof args.days === "number" ? args.days : undefined,
        durationMinutes:
          typeof args.durationMinutes === "number"
            ? args.durationMinutes
            : undefined,
        fallbackTimeZone:
          typeof args.timeZone === "string" ? args.timeZone : undefined,
      });
      return { emailAccount, ...availability };
    }),
  );
}
