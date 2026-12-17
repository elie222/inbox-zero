import { SnoozedThreadStatus } from "@/generated/prisma/enums";
import { mapWithConcurrency } from "@/utils/async";
import { createEmailProvider } from "@/utils/email/provider";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { toSnoozeModeName } from "@/utils/snooze/mode";

// Microsoft Graph allows four concurrent requests per mailbox.
const DETAIL_LOOKUP_CONCURRENCY = 4;
// Each reminder on a page costs one mailbox lookup, so the list is paged.
export const SNOOZED_THREADS_PAGE_SIZE = 50;

// The threads the Reminders view shows: snoozes waiting to wake, plus ones
// whose archive has already happened. Without a page, every one is returned.
export async function listSnoozedThreads(
  emailAccountId: string,
  page?: { skip: number; take: number },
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
    // Dated reminders soonest first, then Someday ones, newest first. The id
    // keeps the order stable, so pages neither repeat nor skip a reminder.
    orderBy: [
      { scheduledFor: { sort: "asc", nulls: "last" } },
      { createdAt: "desc" },
      { id: "asc" },
    ],
    select: {
      id: true,
      threadId: true,
      scheduledFor: true,
      status: true,
      mode: true,
    },
  });

  return {
    threads: rows.map((row) => ({
      id: row.id,
      threadId: row.threadId,
      /** Null for Someday reminders, which have no date. */
      scheduledFor: row.scheduledFor?.toISOString() ?? null,
      status: row.status,
      mode: toSnoozeModeName(row.mode),
    })),
  };
}

// The Reminders view cannot read these from the local mail store, which drops
// snoozed (archived) conversations on its next sync, so the server adds them.
// The reminders live in our database, so listing them must not depend on the
// mailbox: a provider that is rate limited or failing only drops the details.
export async function listSnoozedThreadsWithDetails({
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
