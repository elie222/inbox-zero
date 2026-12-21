import { NextResponse } from "next/server";
import { z } from "zod";
import { snoozeThreadsBody } from "@/utils/actions/snooze.validation";
import { withEmailAccount, withEmailProvider } from "@/utils/middleware";
import {
  listSnoozedThreadsWithDetails,
  reminderCursorSchema,
} from "@/utils/snooze/list";
import { toSnoozeMode } from "@/utils/snooze/mode";
import { snoozeThreads } from "@/utils/snooze/snooze";
import { unsnoozeThreads } from "@/utils/snooze/unsnooze";

const listSnoozedThreadsQuery = z.object({
  after: reminderCursorSchema.optional(),
});

const unsnoozeThreadsBody = z.object({
  threadIds: z.array(z.string().min(1).max(512)).min(1).max(100),
  ids: z.array(z.string().min(1).max(512)).min(1).max(100).optional(),
});

export type SnoozedThreadsResponse = Awaited<
  ReturnType<typeof listSnoozedThreadsWithDetails>
>;
export type SnoozeThreadsResponse = Awaited<ReturnType<typeof snoozeThreads>>;
export type UnsnoozeThreadsResponse = Awaited<
  ReturnType<typeof unsnoozeThreads>
>;

// The reminders live in our database, so listing them must not depend on the
// mailbox: a provider that is rate limited or failing only drops the details.
export const GET = withEmailAccount("user/snoozed-threads", async (request) => {
  const { after } = listSnoozedThreadsQuery.parse({
    after: new URL(request.url).searchParams.get("after") ?? undefined,
  });
  return NextResponse.json(
    (await listSnoozedThreadsWithDetails({
      emailAccountId: request.auth.emailAccountId,
      userId: request.auth.userId,
      logger: request.logger,
      after,
    })) satisfies SnoozedThreadsResponse,
  );
});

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
      snoozedThreadIds: body.ids,
    });
    return NextResponse.json(result satisfies UnsnoozeThreadsResponse);
  },
);
