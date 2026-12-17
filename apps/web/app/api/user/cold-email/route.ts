import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import { ColdEmailStatus } from "@/generated/prisma/enums";
import { getColdEmails } from "@/utils/cold-email/cold-email-senders";

export type ColdEmailsResponse = Awaited<ReturnType<typeof getColdEmails>>;

export const GET = withEmailAccount("user/cold-email", async (request) => {
  const emailAccountId = request.auth.emailAccountId;

  const url = new URL(request.url);
  const senderId = url.searchParams.get("senderId") || undefined;
  const page = Number.parseInt(url.searchParams.get("page") || "1");
  const status =
    (url.searchParams.get("status") as ColdEmailStatus | undefined) ||
    ColdEmailStatus.AI_LABELED_COLD;

  const result = await getColdEmails(
    { emailAccountId, status, senderId },
    page,
  );

  return NextResponse.json(result);
});
