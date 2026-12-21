import { NextResponse } from "next/server";
import { withEmailProvider } from "@/utils/middleware";
import {
  decideDesktopNotifications,
  decideNotificationsBody,
} from "@/utils/notifications/desktop-decision";

export type DecideNotificationsResponse = Awaited<
  ReturnType<typeof decideDesktopNotifications>
>;

/**
 * Asked by the desktop app before it shows new-mail notifications, so the
 * account's notification mode (All, High priority, Split, Off) applies there.
 */
export const POST = withEmailProvider(
  "mail/notifications/decide",
  async (request) => {
    const { messageIds } = decideNotificationsBody.parse(await request.json());
    const decision = await decideDesktopNotifications({
      emailAccountId: request.auth.emailAccountId,
      messageIds,
      provider: request.emailProvider,
      logger: request.logger,
    });
    return NextResponse.json(decision satisfies DecideNotificationsResponse);
  },
);
