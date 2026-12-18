import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { SnoozedThreadStatus } from "@/generated/prisma/enums";
import { mapWithConcurrency } from "@/utils/async";
import { createEmailProvider } from "@/utils/email/provider";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { toSnoozeModeName } from "@/utils/snooze/mode";

// Microsoft Graph allows four concurrent requests per mailbox. Listing stays
// below that, as the Outlook folder lookups and thread writes do, so a slot is
// left for sync and mail actions; Graph's retry absorbs an overlap with another
// open page.
export const DETAIL_LOOKUP_CONCURRENCY = 3;
// Each reminder on a page costs one mailbox lookup, so the list is paged.
export const SNOOZED_THREADS_PAGE_SIZE = 50;

// A page starts after the last reminder of the one before, by its place in the
// list order (due time, then creation time, then id), so a reminder that
// leaves the list meanwhile shifts nothing. Someday reminders have no due time.
const ISO_DATE = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z`;
const REMINDER_CURSOR = new RegExp(
  `^(${ISO_DATE}|someday)_(${ISO_DATE})_(.{1,512})$`,
);

export const reminderCursorSchema = z
  .string()
  .regex(REMINDER_CURSOR)
  .transform((cursor) => {
    const [, scheduledFor = "", createdAt = "", id = ""] =
      REMINDER_CURSOR.exec(cursor) ?? [];
    return {
      scheduledFor: scheduledFor === "someday" ? null : new Date(scheduledFor),
      createdAt: new Date(createdAt),
      id,
    };
  })
  .refine(
    (cursor) =>
      Number.isFinite(cursor.createdAt.getTime()) &&
      (cursor.scheduledFor === null ||
        Number.isFinite(cursor.scheduledFor.getTime())),
  );

type ReminderCursor = z.infer<typeof reminderCursorSchema>;

function reminderCursor(row: {
  scheduledFor: Date | null;
  createdAt: Date;
  id: string;
}) {
  return `${row.scheduledFor?.toISOString() ?? "someday"}_${row.createdAt.toISOString()}_${row.id}`;
}

// The rows that follow the cursor in the list order below: later due times,
// then Someday reminders, and within one due time, older ones or a higher id.
function startingAfter(after: ReminderCursor): Prisma.SnoozedThreadWhereInput {
  const sameDueTime = [
    { scheduledFor: after.scheduledFor, createdAt: { lt: after.createdAt } },
    {
      scheduledFor: after.scheduledFor,
      createdAt: after.createdAt,
      id: { gt: after.id },
    },
  ];
  if (after.scheduledFor === null) return { OR: sameDueTime };
  return {
    OR: [
      { scheduledFor: { gt: after.scheduledFor } },
      { scheduledFor: null },
      ...sameDueTime,
    ],
  };
}

// The threads the Reminders view shows: snoozes waiting to wake, plus ones
// whose archive has already happened. Without a page, every one is returned.
export async function listSnoozedThreads(emailAccountId: string) {
  const rows = await findReminderRows(emailAccountId);
  return { threads: rows.map(toReminder) };
}

function findReminderRows(
  emailAccountId: string,
  page?: { after?: ReminderCursor; take: number },
) {
  return prisma.snoozedThread.findMany({
    ...(page && { take: page.take }),
    where: {
      emailAccountId,
      ...(page?.after && { AND: [startingAfter(page.after)] }),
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
      createdAt: true,
      status: true,
      mode: true,
    },
  });
}

function toReminder(row: Awaited<ReturnType<typeof findReminderRows>>[number]) {
  return {
    id: row.id,
    threadId: row.threadId,
    /** Null for Someday reminders, which have no date. */
    scheduledFor: row.scheduledFor?.toISOString() ?? null,
    status: row.status,
    mode: toSnoozeModeName(row.mode),
  };
}

// The Reminders view cannot read these from the local mail store, which drops
// snoozed (archived) conversations on its next sync, so the server adds them.
// The reminders live in our database, so listing them must not depend on the
// mailbox: a provider that is rate limited or failing only drops the details.
export async function listSnoozedThreadsWithDetails({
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
  const rows = await findReminderRows(emailAccountId, {
    after,
    take: SNOOZED_THREADS_PAGE_SIZE + 1,
  });
  const pageRows = rows.slice(0, SNOOZED_THREADS_PAGE_SIZE);
  const lastRow = pageRows.at(-1);
  const nextCursor: string | null =
    rows.length > SNOOZED_THREADS_PAGE_SIZE && lastRow
      ? reminderCursor(lastRow)
      : null;
  const threads = pageRows.map(toReminder);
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
