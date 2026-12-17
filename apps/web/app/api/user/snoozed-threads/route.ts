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

// Microsoft Graph allows four concurrent requests per mailbox.
const DETAIL_LOOKUP_CONCURRENCY = 4;
// Each reminder on a page costs one mailbox lookup, so the list is paged.
export const SNOOZED_THREADS_PAGE_SIZE = 50;

const listSnoozedThreadsQuery = z.object({
  offset: z.coerce.number().int().min(0).default(0),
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
  const { offset } = listSnoozedThreadsQuery.parse({
    offset: new URL(request.url).searchParams.get("offset") ?? undefined,
  });
  return NextResponse.json(
    (await listSnoozedThreadsWithDetails({
      emailAccountId: request.auth.emailAccountId,
      logger: request.logger,
      offset,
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
  page: { skip: number; take: number },
) {
  const rows = await prisma.snoozedThread.findMany({
    ...page,
    where: {
      emailAccountId,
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
  logger,
  offset,
}: {
  emailAccountId: string;
  logger: Logger;
  offset: number;
}) {
  const { threads: rows } = await listSnoozedThreads(emailAccountId, {
    skip: offset,
    take: SNOOZED_THREADS_PAGE_SIZE + 1,
  });
  const threads = rows.slice(0, SNOOZED_THREADS_PAGE_SIZE);
  const nextOffset =
    rows.length > SNOOZED_THREADS_PAGE_SIZE
      ? offset + SNOOZED_THREADS_PAGE_SIZE
      : null;
  const provider = threads.length
    ? await createDetailsProvider(emailAccountId, logger)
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
    nextOffset,
  };
}

async function createDetailsProvider(emailAccountId: string, logger: Logger) {
  try {
    const emailAccount = await prisma.emailAccount.findUnique({
      where: { id: emailAccountId },
      select: { account: { select: { provider: true } } },
    });
    if (!emailAccount) return null;
    return await createEmailProvider({
      emailAccountId,
      provider: emailAccount.account.provider,
      logger,
    });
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
