import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import { smartSendBody } from "@/utils/actions/smart-send.validation";
import { getSmartSendSuggestion } from "@/utils/smart-send/suggest";

export type SmartSendResponse = Awaited<
  ReturnType<typeof getSmartSendSuggestion>
>;

/** REST equivalent of `getSmartSendTimeAction`: Send later's Smart Send. */
export const POST = withEmailAccount("user/smart-send", async (request) => {
  const body = smartSendBody.parse(await request.json());
  const suggestion = await getSmartSendSuggestion({
    emailAccountId: request.auth.emailAccountId,
    recipients: body.recipients,
    timeZone: body.timeZone,
    logger: request.logger,
  });
  return NextResponse.json(suggestion);
});
