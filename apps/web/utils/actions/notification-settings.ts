"use server";

import { actionClient } from "@/utils/actions/safe-action";
import {
  updateNotificationSettings,
  updateNotificationSettingsBody,
} from "@/utils/notifications/notification-settings";

export const updateNotificationSettingsAction = actionClient
  .metadata({ name: "updateNotificationSettings" })
  .inputSchema(updateNotificationSettingsBody)
  .action(
    async ({ ctx: { emailAccountId }, parsedInput: { mode, splitIds } }) =>
      updateNotificationSettings({ emailAccountId, mode, splitIds }),
  );
