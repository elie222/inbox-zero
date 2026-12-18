import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import {
  type AwaitingReplyMessages,
  getAwaitingReplyMessages,
} from "@/utils/reply-tracker/awaiting-reply-messages";

export type AwaitingReplyResponse = AwaitingReplyMessages;

export const GET = withEmailAccount("user/awaiting-reply", async (request) =>
  NextResponse.json(
    (await getAwaitingReplyMessages(
      request.auth.emailAccountId,
    )) satisfies AwaitingReplyResponse,
  ),
);
