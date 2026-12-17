import { SnoozedThreadStatus } from "@/generated/prisma/enums";
import { mapWithConcurrency } from "@/utils/async";
import type { EmailProvider } from "@/utils/email/types";
import prisma from "@/utils/prisma";
import { toSnoozeModeName } from "@/utils/snooze/mode";

const DETAIL_LOOKUP_CONCURRENCY = 5;
const MAX_DETAILED_THREADS = 50;

// The threads the Reminders view shows: snoozes waiting to wake, plus ones
// whose archive has already happened.
export async function listSnoozedThreads(emailAccountId: string) {
  const rows = await prisma.snoozedThread.findMany({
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
    // Dated reminders soonest first, then Someday ones, newest first.
    orderBy: [
      { scheduledFor: { sort: "asc", nulls: "last" } },
      { createdAt: "desc" },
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
export async function listSnoozedThreadsWithDetails(
  emailAccountId: string,
  provider: EmailProvider,
) {
  const { threads } = await listSnoozedThreads(emailAccountId);
  const details = await mapWithConcurrency(
    threads.slice(0, MAX_DETAILED_THREADS),
    DETAIL_LOOKUP_CONCURRENCY,
    (thread) => latestMessageDetails(provider, thread.threadId),
  );
  return {
    threads: threads.map((thread, index) => ({
      ...thread,
      ...(details[index] ?? {}),
    })),
  };
}

async function latestMessageDetails(provider: EmailProvider, threadId: string) {
  try {
    const message = await provider.getLatestMessageInThread(threadId);
    if (!message) return {};
    return {
      messageId: message.id,
      subject: message.subject ?? message.headers.subject ?? "",
      from: message.headers.from ?? "",
      snippet: message.snippet ?? "",
      date: message.date ?? message.headers.date ?? "",
    };
  } catch {
    return {};
  }
}
