import { NextResponse } from "next/server";
import { z } from "zod";
import { snoozeThreadsBody } from "@/utils/actions/snooze.validation";
import { withEmailProvider } from "@/utils/middleware";
import { listSnoozedThreadsWithDetails } from "@/utils/snooze/list";
import { toSnoozeMode } from "@/utils/snooze/mode";
import { snoozeThreads } from "@/utils/snooze/snooze";
import { unsnoozeThreads } from "@/utils/snooze/unsnooze";

const unsnoozeThreadsBody = z.object({
  threadIds: z.array(z.string().min(1).max(512)).min(1).max(100),
});

export type SnoozedThreadsResponse = Awaited<
  ReturnType<typeof listSnoozedThreadsWithDetails>
>;
export type SnoozeThreadsResponse = Awaited<ReturnType<typeof snoozeThreads>>;
export type UnsnoozeThreadsResponse = Awaited<
  ReturnType<typeof unsnoozeThreads>
>;

export const GET = withEmailProvider("user/snoozed-threads", async (request) =>
  NextResponse.json(
    (await listSnoozedThreadsWithDetails(
      request.auth.emailAccountId,
      request.emailProvider,
    )) satisfies SnoozedThreadsResponse,
  ),
);

export const POST = withEmailProvider(
  "user/snoozed-threads/create",
  async (request) => {
    const body = snoozeThreadsBody.parse(await request.json());
    const result = await snoozeThreads({
      emailAccountId: request.auth.emailAccountId,
      logger: request.logger,
      mode: toSnoozeMode(body.mode),
      ownerEmail: request.auth.email,
      provider: request.emailProvider,
      snoozedUntil: body.snoozedUntil ?? null,
      threadIds: body.threadIds,
    });
    return NextResponse.json(result satisfies SnoozeThreadsResponse);
  },
);

export const DELETE = withEmailProvider(
  "user/snoozed-threads/delete",
  async (request) => {
    const body = unsnoozeThreadsBody.parse(await request.json());
    const result = await unsnoozeThreads({
      emailAccountId: request.auth.emailAccountId,
      logger: request.logger,
      provider: request.emailProvider,
      threadIds: body.threadIds,
    });
    return NextResponse.json(result satisfies UnsnoozeThreadsResponse);
  },
);
