import { NextResponse } from "next/server";
import { z } from "zod";
import { SnoozedThreadStatus } from "@/generated/prisma/enums";
import { snoozeThreadsBody } from "@/utils/actions/snooze.validation";
import { mapWithConcurrency } from "@/utils/async";
import { createEmailProvider } from "@/utils/email/provider";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import { withEmailAccount, withEmailProvider } from "@/utils/middleware";
import prisma from "@/utils/prisma";
import { snoozeThreads } from "@/utils/snooze/snooze";
import { unsnoozeThreads } from "@/utils/snooze/unsnooze";

// Microsoft Graph allows four concurrent requests per mailbox. Listing stays
// below that, as the Outlook folder lookups and thread writes do, so a slot is
// left for sync and mail actions; Graph's retry absorbs an overlap with another
// open page.
export const DETAIL_LOOKUP_CONCURRENCY = 3;
// Each reminder on a page costs one mailbox lookup, so the list is paged.
export const SNOOZED_THREADS_PAGE_SIZE = 50;

// A page starts after the last reminder of the one before, by its due time
// and id, so a reminder that leaves the list meanwhile shifts nothing.
const REMINDER_CURSOR =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)_(.{1,512})$/;

const listSnoozedThreadsQuery = z.object({
  after: z
    .string()
    .regex(REMINDER_CURSOR)
    .transform((cursor) => {
      const [, scheduledFor, id] = REMINDER_CURSOR.exec(cursor) ?? [];
      return { scheduledFor: new Date(scheduledFor ?? ""), id: id ?? "" };
    })
    .refine((cursor) => Number.isFinite(cursor.scheduledFor.getTime()))
    .optional(),
});

type ReminderCursor = NonNullable<
  z.infer<typeof listSnoozedThreadsQuery>["after"]
>;

function reminderCursor(row: { scheduledFor: string; id: string }) {
  return `${row.scheduledFor}_${row.id}`;
}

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
      ownerEmail: request.auth.email,
      provider: request.emailProvider,
      snoozedUntil: body.snoozedUntil,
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

async function listSnoozedThreads(
  emailAccountId: string,
  page: { after?: ReminderCursor; take: number },
) {
  const rows = await prisma.snoozedThread.findMany({
    take: page.take,
    where: {
      emailAccountId,
      ...(page.after && {
        AND: [
          {
            OR: [
              { scheduledFor: { gt: page.after.scheduledFor } },
              {
                scheduledFor: page.after.scheduledFor,
                id: { gt: page.after.id },
              },
            ],
          },
        ],
      }),
      OR: [
        {
          status: {
            in: [SnoozedThreadStatus.PENDING, SnoozedThreadStatus.EXECUTING],
          },
        },
        {
          status: SnoozedThreadStatus.PREPARING,
          // Older workers could archive before this receipt tracked dispatch.
          OR: [{ archiveStarted: true }, { clientMutationPayloadHash: null }],
        },
      ],
    },
    orderBy: [{ scheduledFor: "asc" }, { id: "asc" }],
    select: {
      id: true,
      threadId: true,
      scheduledFor: true,
      status: true,
    },
  });

  return {
    threads: rows.map((row) => ({
      id: row.id,
      threadId: row.threadId,
      scheduledFor: row.scheduledFor.toISOString(),
      status: row.status,
    })),
  };
}

// The Reminders view cannot read these from the local mail store, which drops
// snoozed (archived) conversations on its next sync, so the server adds them.
async function listSnoozedThreadsWithDetails({
  emailAccountId,
  userId,
  logger,
  after,
}: {
  emailAccountId: string;
  userId: string;
  logger: Logger;
  after?: ReminderCursor;
}) {
  const { threads: rows } = await listSnoozedThreads(emailAccountId, {
    after,
    take: SNOOZED_THREADS_PAGE_SIZE + 1,
  });
  const threads = rows.slice(0, SNOOZED_THREADS_PAGE_SIZE);
  const lastThread = threads.at(-1);
  const nextCursor: string | null =
    rows.length > SNOOZED_THREADS_PAGE_SIZE && lastThread
      ? reminderCursor(lastThread)
      : null;
  const provider = threads.length
    ? await createDetailsProvider({ emailAccountId, userId, logger })
    : null;
  const details = provider
    ? await mapWithConcurrency(threads, DETAIL_LOOKUP_CONCURRENCY, (thread) =>
        latestMessageDetails(provider, thread.threadId),
      )
    : [];
  return {
    threads: threads.map((thread, index) => ({
      ...thread,
      ...(details[index] ?? {}),
    })),
    nextCursor,
  };
}

async function createDetailsProvider({
  emailAccountId,
  userId,
  logger,
}: {
  emailAccountId: string;
  userId: string;
  logger: Logger;
}) {
  try {
    // Checked against the user again here: the middleware's ownership check
    // can be served from a cache, and these details come from the mailbox.
    const emailAccount = await prisma.emailAccount.findFirst({
      where: { id: emailAccountId, userId },
      select: { account: { select: { provider: true } } },
    });
    if (!emailAccount) return null;
    const provider = await createEmailProvider({
      emailAccountId,
      provider: emailAccount.account.provider,
      logger,
    });
    // Cold, each parallel lookup below would load Outlook's folder IDs and
    // categories itself, well past Graph's limit per mailbox. If this fails,
    // the lookups still load them on their own.
    await provider.prepareMessageReads?.().catch((error) => {
      logger.warn("Could not prepare reminder detail lookups", { error });
    });
    return provider;
  } catch (error) {
    logger.warn("Listing reminders without mailbox details", { error });
    return null;
  }
}

async function latestMessageDetails(provider: EmailProvider, threadId: string) {
  try {
    const message = await provider.getLatestMessageInThread(threadId);
    if (!message) return {};
    return {
      messageId: message.id,
      // Outlook links can't be built from the IDs, so Graph's own is kept.
      externalUrl: message.externalUrl,
      subject: message.subject ?? message.headers.subject ?? "",
      from: message.headers.from ?? "",
      snippet: message.snippet ?? "",
      date: message.date ?? message.headers.date ?? "",
    };
  } catch {
    return {};
  }
}
