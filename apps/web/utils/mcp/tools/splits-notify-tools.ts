import { z } from "zod";
import { MailNotificationMode } from "@/generated/prisma/enums";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  accountSelector,
  type McpToolContext,
  optionalStringArray,
  readOnlyAnnotations,
  settingsWriteAnnotations,
} from "@/utils/mcp/tools/context";
import {
  getNotificationSettings,
  updateNotificationSettings,
  updateNotificationSettingsBody,
} from "@/utils/notifications/notification-settings";

// Notification modes (Superhuman's Notifications command). They change Inbox
// Zero's own settings and never touch the mailbox, so they register whether or
// not the mailbox tools are on. Split filter kinds and Hide when empty are on
// create_split and update_split in organize-tools.

export function registerSplitsNotifyTools({
  server,
  userId,
  runTool,
}: McpToolContext) {
  const account = (args: Record<string, unknown>) =>
    resolveMcpEmailAccount({ userId, ...accountSelector(args) });

  server.registerTool(
    "get_notification_settings",
    {
      title: "Get notification settings",
      description:
        "Read one mailbox's notification mode (ALL, HIGH_PRIORITY, SPLITS or OFF) and, for each split, whether new mail in it notifies in SPLITS mode. mode is null when none was ever picked: the phone then notifies for HIGH_PRIORITY mail and the desktop app for all new mail.",
      inputSchema: mcpAccountSelectorShape,
      annotations: {
        ...readOnlyAnnotations,
        title: "Get notification settings",
      },
    },
    runTool("get_notification_settings", "mcp:read", async (args) => {
      const emailAccount = await account(args);
      const settings = await getNotificationSettings({
        emailAccountId: emailAccount.id,
      });
      return { emailAccount, ...settings };
    }),
  );

  server.registerTool(
    "update_notification_settings",
    {
      title: "Update notification settings",
      description:
        "Set which new mail notifies on the phone and desktop apps for one mailbox. ALL: every new email that lands in the inbox. HIGH_PRIORITY: mail the assistant sorts into To Reply or marks important. SPLITS: new mail in the splits given in splitIds (or those already chosen). OFF: none. Verification codes always notify.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        mode: z.enum(MailNotificationMode),
        splitIds: z
          .array(z.string())
          .optional()
          .describe(
            "Split IDs from list_splits that notify in SPLITS mode; replaces the current choice. Left out keeps it.",
          ),
      },
      annotations: {
        ...settingsWriteAnnotations,
        title: "Update notification settings",
      },
    },
    runTool("update_notification_settings", "mcp:write", async (args) => {
      const emailAccount = await account(args);
      const input = updateNotificationSettingsBody.parse({
        mode: args.mode,
        splitIds: optionalStringArray(args.splitIds),
      });
      const settings = await updateNotificationSettings({
        emailAccountId: emailAccount.id,
        ...input,
      });
      return { emailAccount, ...settings };
    }),
  );
}
