import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import prisma from "@/utils/prisma";
import {
  domainBlocksMatchLongerDomains,
  listBlockedSenders,
} from "@/utils/senders/block";

export type BlockedSendersResponse = {
  blockedSenders: Awaited<ReturnType<typeof listBlockedSenders>>;
  /** Outlook: a domain block also catches longer domains that start with it. */
  domainBlocksMatchLongerDomains: boolean;
};

export const GET = withEmailAccount("user/blocked-senders", async (request) => {
  const { emailAccountId } = request.auth;
  const [blockedSenders, emailAccount] = await Promise.all([
    listBlockedSenders(emailAccountId),
    prisma.emailAccount.findUnique({
      where: { id: emailAccountId },
      select: { account: { select: { provider: true } } },
    }),
  ]);
  return NextResponse.json({
    blockedSenders,
    domainBlocksMatchLongerDomains: domainBlocksMatchLongerDomains(
      emailAccount?.account?.provider,
    ),
  } satisfies BlockedSendersResponse);
});
