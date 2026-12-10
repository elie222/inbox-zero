import { NextResponse } from "next/server";
import { getEmailAccounts } from "@/utils/email-accounts.server";
import { withAuth } from "@/utils/middleware";

export type GetEmailAccountsResponse = Awaited<
  ReturnType<typeof getEmailAccounts>
>;

export const GET = withAuth("user/email-accounts", async (request) => {
  const userId = request.auth.userId;
  const result = await getEmailAccounts({ userId });
  return NextResponse.json(result);
});
