import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import { getNotificationSettings } from "@/utils/notifications/notification-settings";

export type NotificationSettingsResponse = Awaited<
  ReturnType<typeof getNotificationSettings>
>;

export const GET = withEmailAccount("mail/notifications", async (request) => {
  const settings = await getNotificationSettings({
    emailAccountId: request.auth.emailAccountId,
  });
  return NextResponse.json(settings satisfies NotificationSettingsResponse);
});
