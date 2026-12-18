import { NextResponse } from "next/server";
import { listBulkRuns } from "@/utils/bulk-actions/runs";
import { withEmailAccount } from "@/utils/middleware";

export type GetBulkActionsResponse = Awaited<ReturnType<typeof getData>>;

// ⌘K Bulk Actions: the account's runs from the last 7 days, newest first.
export const GET = withEmailAccount("user/bulk-actions", async (request) => {
  const data = await getData({
    emailAccountId: request.auth.emailAccountId,
    logger: request.logger,
  });
  return NextResponse.json(data);
});

async function getData({
  emailAccountId,
  logger,
}: Parameters<typeof listBulkRuns>[0]) {
  return { runs: await listBulkRuns({ emailAccountId, logger }) };
}
