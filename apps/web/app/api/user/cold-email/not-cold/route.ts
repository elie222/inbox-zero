import { NextResponse } from "next/server";
import { markNotColdEmailBody } from "@/utils/actions/cold-email.validation";
import { markSenderNotCold } from "@/utils/cold-email/mark-not-cold";
import { withEmailProvider } from "@/utils/middleware";
import { readRequestJson } from "@/utils/read-request-json";

export type MarkNotColdResponse = Awaited<ReturnType<typeof markSenderNotCold>>;

export const maxDuration = 120;

/**
 * REST equivalent of `markNotColdEmailAction` for clients that cannot call
 * server actions, such as the mobile apps opening a "Mark not cold" link from
 * the weekly summary email. Takes the same body and shares its implementation.
 */
export const POST = withEmailProvider(
  "user/cold-email/not-cold",
  async (request) => {
    const body = await readRequestJson(request);
    if ("response" in body) return body.response;

    const { senderId } = markNotColdEmailBody.parse(body.json);

    const result = await markSenderNotCold({
      emailAccountId: request.auth.emailAccountId,
      senderId,
      logger: request.logger,
      getEmailProvider: async () => request.emailProvider,
    });

    return NextResponse.json(result satisfies MarkNotColdResponse);
  },
);
