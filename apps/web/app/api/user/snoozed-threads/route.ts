import { NextResponse } from "next/server";
import { z } from "zod";
import { SnoozedThreadStatus } from "@/generated/prisma/enums";
import { snoozeThreadsBody } from "@/utils/actions/snooze.validation";
import { mapWithConcurrency } from "@/utils/async";
import type { EmailProvider } from "@/utils/email/types";
import { withEmailProvider } from "@/utils/middleware";
import prisma from "@/utils/prisma";
import { snoozeThreads } from "@/utils/snooze/snooze";
import { unsnoozeThreads } from "@/utils/snooze/unsnooze";

const DETAIL_LOOKUP_CONCURRENCY = 5;
const MAX_DETAILED_THREADS = 50;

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
    });
    return NextResponse.json(result satisfies UnsnoozeThreadsResponse);
  },
);

async function listSnoozedThreads(emailAccountId: string) {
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
    orderBy: { scheduledFor: "asc" },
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
async function listSnoozedThreadsWithDetails(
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
