import { NextResponse } from "next/server";
import { z } from "zod";
import { createEmailProvider } from "@/utils/email/provider";
import {
  listRecentOpens,
  RECENT_OPENS_DEFAULT_LIMIT,
  RECENT_OPENS_MAX_LIMIT,
} from "@/utils/email/sent-message-open/recent-opens";
import { withEmailAccount } from "@/utils/middleware";
import prisma from "@/utils/prisma";

const limitSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(RECENT_OPENS_MAX_LIMIT)
  .default(RECENT_OPENS_DEFAULT_LIMIT);

export type GetRecentOpensResponse = Awaited<
  ReturnType<typeof listRecentOpens>
>;

/** Superhuman's Recent Opens feed for the selected account. */
export const GET = withEmailAccount(
  "user/sent-message-opens/recent",
  async (request) => {
    const limit = limitSchema.safeParse(
      request.nextUrl.searchParams.get("limit") ?? undefined,
    );
    if (!limit.success)
      return NextResponse.json({ error: "Invalid limit" }, { status: 400 });

    const { emailAccountId } = request.auth;
    const result = await listRecentOpens({
      emailAccountId,
      limit: limit.data,
      logger: request.logger,
      getProvider: async () => {
        const account = await prisma.emailAccount.findUnique({
          where: { id: emailAccountId },
          select: { account: { select: { provider: true } } },
        });
        if (!account) throw new Error("Email account not found");
        return createEmailProvider({
          emailAccountId,
          provider: account.account.provider,
          logger: request.logger,
        });
      },
    });

    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
  },
);
