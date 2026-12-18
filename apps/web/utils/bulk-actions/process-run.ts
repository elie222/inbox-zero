import { randomUUID } from "node:crypto";
import type { BulkInboxActionJob, Prisma } from "@/generated/prisma/client";
import {
  type MailboxRun,
  type MailboxRunAction,
  mailboxRunSchema,
  type OlderThanRun,
  type ViewRun,
} from "@/utils/bulk-actions/validation";
import type { MessageRef } from "@/utils/bulk-actions/message-refs";
import {
  getRateLimitedUntil,
  isRateLimitError,
} from "@/utils/bulk-inbox-action/rate-limit";
import { createEmailProvider } from "@/utils/email/provider";
import type { EmailProvider, EmailThread } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import { notifyMailboxChanged } from "@/utils/mailbox-push";
import prisma from "@/utils/prisma";
import { sleep } from "@/utils/sleep";
import { resolveNativeThreadsQuery } from "@/utils/split-inbox/native-categories";
import { fetchThreadsPage } from "@/utils/threads/fetch-page";

/** Conversations one run changes at most. Running it again continues. */
export const MAILBOX_RUN_MAX_THREADS = 50_000;
const REF_PAGE_SIZE = 500;
const VIEW_PAGE_SIZE = 50;
const UNDO_BATCH_THREADS = 100;

type RunOutcome =
  | { status: "completed" | "stopped" }
  | { status: "continue"; nextChunkToken: string };

type RunMode = "apply" | "undo" | "stopped";

type RunContext = {
  job: Pick<
    BulkInboxActionJob,
    "id" | "emailAccountId" | "action" | "actedCount" | "rateLimitedUntil"
  >;
  action: MailboxRunAction;
  emailProvider: EmailProvider;
  provider: string;
  deadline: number;
  logger: Logger;
};

/**
 * One time-boxed chunk of a mail-screen run (Get Me To Zero, or Done, Trash
 * and Mark read or unread on every conversation of a view), or of its undo.
 * Every page is recorded before the mailbox is changed (write-ahead), so a
 * chunk can stop anywhere, even halfway through a page, and undo still knows
 * every message the run may have touched. The page's message ids stay on the
 * run as pending until the change went through, and are changed again first
 * when the run resumes.
 *
 * Changing mail removes it from the listing, so the same page is listed again
 * until it holds nothing new, and a run that changed anything makes one more
 * pass from the start: search indexes can lag behind a change and shift mail
 * past a page that was already left.
 */
export async function runMailboxRunChunk({
  job,
  deadline,
  logger: parentLogger,
}: {
  job: BulkInboxActionJob;
  deadline: number;
  logger: Logger;
}): Promise<RunOutcome> {
  const logger = parentLogger.with({ mailboxRunId: job.id });
  const parsed = mailboxRunSchema.safeParse(job.mailboxRun);
  if (!parsed.success) {
    await failRun(job.id, "This bulk action can't be read.");
    return { status: "stopped" };
  }

  const account = await prisma.emailAccount.findUnique({
    where: { id: job.emailAccountId },
    select: { account: { select: { provider: true } } },
  });
  const provider = account?.account.provider;
  if (!provider) {
    await failRun(job.id, "Email account not found");
    return { status: "stopped" };
  }

  const context: RunContext = {
    job,
    action: job.action as MailboxRunAction,
    emailProvider: await createEmailProvider({
      emailAccountId: job.emailAccountId,
      provider,
      logger,
    }),
    provider,
    deadline,
    logger,
  };

  if (job.undoRequestedAt) return runUndo(context);
  return parsed.data.kind === "older_than"
    ? runOlderThan(context, parsed.data, job.pageToken)
    : runView(context, parsed.data, job.pageToken);
}

async function runOlderThan(
  context: RunContext,
  initialRun: OlderThanRun,
  initialPageToken: string | null,
): Promise<RunOutcome> {
  const { job, emailProvider, deadline } = context;
  let run = initialRun;
  let pageToken = initialPageToken;
  let actedCount = job.actedCount;
  let rateLimitedUntil = job.rateLimitedUntil?.getTime() ?? 0;

  while (Date.now() < deadline) {
    const mode = await getRunMode(job.id);
    if (mode === "stopped") return { status: "stopped" };
    if (mode === "undo") return continueLater();

    const waited = await waitForRateLimit(rateLimitedUntil, deadline);
    if (waited === "out_of_time") return continueLater();
    rateLimitedUntil = 0;

    try {
      if (run.pendingMessageIds?.length) {
        run = await applyPending(context, run);
        continue;
      }

      if (run.phase !== "apply") {
        const page = await emailProvider.listInboxMessageRefs({
          // A conversation counts as starred when any of its messages is,
          // as the mail list shows it, even a sent reply outside the inbox.
          ...(run.phase === "keep_newer"
            ? { after: run.cutoff }
            : { starred: true, anyFolder: true }),
          pageToken: pageToken ?? undefined,
          maxResults: REF_PAGE_SIZE,
        });
        await keepThreads(job.id, page.messages);
        if (page.nextPageToken) {
          pageToken = page.nextPageToken;
          await saveRun(job.id, { pageToken });
          continue;
        }
        run = {
          ...run,
          phase:
            run.phase === "keep_newer" && !run.includeStarred
              ? "keep_starred"
              : "apply",
        };
        pageToken = null;
        await saveRun(job.id, { pageToken, run });
        continue;
      }

      if (actedCount >= MAILBOX_RUN_MAX_THREADS)
        return completeRun(job.id, { limitReached: true });

      const page = await emailProvider.listInboxMessageRefs({
        before: run.cutoff,
        pageToken: pageToken ?? undefined,
        maxResults: REF_PAGE_SIZE,
      });
      const changes = await planMessageChanges(
        job.id,
        page.messages,
        MAILBOX_RUN_MAX_THREADS - actedCount,
      );

      if (!changes.messageIds.length) {
        if (page.nextPageToken) {
          pageToken = page.nextPageToken;
          await saveRun(job.id, { pageToken });
          continue;
        }
        if (run.passActed) {
          run = { ...run, passActed: false };
          pageToken = null;
          await saveRun(job.id, { pageToken, run });
          continue;
        }
        return completeRun(job.id, { limitReached: false });
      }

      const recorded: OlderThanRun = {
        ...run,
        passActed: true,
        pendingMessageIds: changes.messageIds,
      };
      // A stop or undo that landed since the last check drops the page.
      if (!(await recordChanges(job.id, changes, recorded))) continue;
      actedCount += changes.newThreads.length;
      // Set first, so a failed change is retried from the pending ids.
      run = recorded;
      run = await applyPending(context, run);
    } catch (error) {
      if (!isRateLimitError(error, context.provider)) throw error;
      rateLimitedUntil = getRateLimitedUntil(error, context.provider);
      await saveRun(job.id, { rateLimitedUntil });
    }
  }

  return continueLater();
}

async function runView(
  context: RunContext,
  initialRun: ViewRun,
  initialPageToken: string | null,
): Promise<RunOutcome> {
  const { job, emailProvider, deadline } = context;
  let run = initialRun;
  let pageToken = initialPageToken;
  let actedCount = job.actedCount;
  let rateLimitedUntil = job.rateLimitedUntil?.getTime() ?? 0;
  const query = await resolveNativeThreadsQuery({
    emailAccountId: job.emailAccountId,
    emailProvider,
    query: run.query,
  });

  while (Date.now() < deadline) {
    const mode = await getRunMode(job.id);
    if (mode === "stopped") return { status: "stopped" };
    if (mode === "undo") return continueLater();

    const waited = await waitForRateLimit(rateLimitedUntil, deadline);
    if (waited === "out_of_time") return continueLater();
    rateLimitedUntil = 0;

    try {
      if (run.pendingMessageIds?.length) {
        run = await applyPending(context, run);
        continue;
      }

      if (actedCount >= MAILBOX_RUN_MAX_THREADS)
        return completeRun(job.id, { limitReached: true });

      const page = await fetchThreadsPage({
        query,
        emailProvider,
        emailAccountId: job.emailAccountId,
        maxResults: VIEW_PAGE_SIZE,
        pageToken: pageToken ?? undefined,
        messageFormat: "metadata",
      });
      const handled = await getHandledThreads(
        job.id,
        page.threads.map((thread) => thread.id),
      );
      const unseen = page.threads
        .filter((thread) => !handled.has(thread.id))
        .slice(0, MAILBOX_RUN_MAX_THREADS - actedCount);

      if (!unseen.length) {
        if (page.nextPageToken) {
          pageToken = page.nextPageToken;
          await saveRun(job.id, { pageToken });
          continue;
        }
        if (run.passActed) {
          run = { ...run, passActed: false };
          pageToken = null;
          await saveRun(job.id, { pageToken, run });
          continue;
        }
        return completeRun(job.id, { limitReached: false });
      }

      const changes = planThreadChanges(unseen, context.action);
      const recorded: ViewRun = {
        ...run,
        passActed: true,
        pendingMessageIds: changes.messageIds,
      };
      // A stop or undo that landed since the last check drops the page.
      if (!(await recordChanges(job.id, changes, recorded))) continue;
      actedCount += changes.newThreads.length;
      // Set first, so a failed change is retried from the pending ids.
      run = recorded;
      run = await applyPending(context, run);
    } catch (error) {
      if (!isRateLimitError(error, context.provider)) throw error;
      rateLimitedUntil = getRateLimitedUntil(error, context.provider);
      await saveRun(job.id, { rateLimitedUntil });
    }
  }

  return continueLater();
}

async function runUndo(context: RunContext): Promise<RunOutcome> {
  const { job, deadline } = context;
  let rateLimitedUntil = job.rateLimitedUntil?.getTime() ?? 0;

  while (Date.now() < deadline) {
    const waited = await waitForRateLimit(rateLimitedUntil, deadline);
    if (waited === "out_of_time") return continueLater();
    rateLimitedUntil = 0;

    const rows = await prisma.bulkInboxActionThread.findMany({
      where: {
        jobId: job.id,
        acted: true,
        restoredAt: null,
        restoreFailedAt: null,
      },
      select: { threadId: true, messageIds: true },
      take: UNDO_BATCH_THREADS,
    });
    if (!rows.length) return finishUndo(context);

    try {
      await restoreMessages(
        context,
        rows.flatMap((row) => row.messageIds),
      );
      await markRestored(job.id, rows);
    } catch (error) {
      if (isRateLimitError(error, context.provider)) {
        rateLimitedUntil = getRateLimitedUntil(error, context.provider);
        await saveRun(job.id, { rateLimitedUntil });
        continue;
      }
      // One bad message (deleted since, say) fails a whole batch call, so
      // the batch is put back one conversation at a time instead.
      context.logger.warn("Bulk undo batch failed, restoring one by one", {
        error,
      });
      const result = await restoreOneByOne(context, rows);
      if (result.rateLimitedUntil) {
        rateLimitedUntil = result.rateLimitedUntil;
        await saveRun(job.id, { rateLimitedUntil });
        continue;
      }
    }
    await notifyMailboxChanged({
      emailAccountId: job.emailAccountId,
      logger: context.logger,
    });
  }

  return continueLater();
}

type UndoRow = { threadId: string; messageIds: string[] };

async function restoreOneByOne(
  context: RunContext,
  rows: UndoRow[],
): Promise<{ rateLimitedUntil?: number }> {
  for (const row of rows) {
    try {
      await restoreMessages(context, row.messageIds);
      await markRestored(context.job.id, [row]);
    } catch (error) {
      if (isRateLimitError(error, context.provider))
        return {
          rateLimitedUntil: getRateLimitedUntil(error, context.provider),
        };
      context.logger.warn("Couldn't put a conversation back", {
        threadId: row.threadId,
        error,
      });
      await prisma.bulkInboxActionThread.updateMany({
        where: { jobId: context.job.id, threadId: row.threadId },
        data: { restoreFailedAt: new Date() },
      });
    }
  }
  return {};
}

async function markRestored(jobId: string, rows: UndoRow[]) {
  await prisma.$transaction([
    prisma.bulkInboxActionThread.updateMany({
      where: { jobId, threadId: { in: rows.map((row) => row.threadId) } },
      data: { restoredAt: new Date() },
    }),
    prisma.bulkInboxActionJob.update({
      where: { id: jobId },
      data: {
        restoredCount: { increment: rows.length },
        rateLimitedUntil: null,
      },
    }),
  ]);
}

// Conversations that couldn't be put back leave the undo failed, so asking
// for it again retries exactly those.
async function finishUndo(context: RunContext): Promise<RunOutcome> {
  const jobId = context.job.id;
  const failed = await prisma.bulkInboxActionThread.count({
    where: { jobId, acted: true, restoredAt: null },
  });
  if (failed) {
    await prisma.bulkInboxActionJob.updateMany({
      where: { id: jobId, status: "RUNNING" },
      data: {
        status: "FAILED",
        error: `${failed} conversation${failed === 1 ? "" : "s"} couldn't be put back.`,
        completedAt: new Date(),
        leaseExpiresAt: null,
      },
    });
    context.logger.warn("Bulk action undo left conversations unrestored", {
      failed,
    });
    return { status: "stopped" };
  }
  await prisma.bulkInboxActionJob.updateMany({
    where: { id: jobId, status: "RUNNING" },
    data: {
      status: "COMPLETED",
      undoneAt: new Date(),
      completedAt: new Date(),
      leaseExpiresAt: null,
      error: null,
    },
  });
  context.logger.info("Bulk action undone");
  return { status: "completed" };
}

type PlannedChanges = {
  /** Every message the action changes now. */
  messageIds: string[];
  /** Conversations changed for the first time, with their messages. */
  newThreads: { threadId: string; messageIds: string[] }[];
  /** Conversations changed before, with messages they gained since. */
  grownThreads: { threadId: string; messageIds: string[] }[];
  /** Conversations looked at and left alone. */
  skippedThreadIds: string[];
};

/**
 * From a page of old inbox messages, what to change: everything but kept
 * conversations and messages already changed, up to `remaining` new ones.
 */
export async function planMessageChanges(
  jobId: string,
  refs: MessageRef[],
  remaining: number,
): Promise<PlannedChanges> {
  const byThread = new Map<string, string[]>();
  for (const ref of refs) {
    const ids = byThread.get(ref.threadId) ?? [];
    ids.push(ref.id);
    byThread.set(ref.threadId, ids);
  }
  const rows = await prisma.bulkInboxActionThread.findMany({
    where: { jobId, threadId: { in: [...byThread.keys()] } },
    select: { threadId: true, acted: true, messageIds: true },
  });
  const known = new Map(rows.map((row) => [row.threadId, row]));

  const changes: PlannedChanges = {
    messageIds: [],
    newThreads: [],
    grownThreads: [],
    skippedThreadIds: [],
  };
  for (const [threadId, ids] of byThread) {
    const row = known.get(threadId);
    if (row && !row.acted) continue;
    if (row) {
      const changed = new Set(row.messageIds);
      const fresh = ids.filter((id) => !changed.has(id));
      if (!fresh.length) continue;
      changes.grownThreads.push({ threadId, messageIds: fresh });
      changes.messageIds.push(...fresh);
      continue;
    }
    if (changes.newThreads.length >= remaining) continue;
    changes.newThreads.push({ threadId, messageIds: ids });
    changes.messageIds.push(...ids);
  }
  return changes;
}

/**
 * Done takes a conversation's inbox messages out of the inbox; Trash takes
 * every message; Mark read reads its unread messages; Mark unread marks the
 * latest message of a conversation with nothing unread. A conversation with
 * nothing to change is only noted.
 */
export function planThreadChanges(
  threads: Pick<EmailThread, "id" | "messages">[],
  action: MailboxRunAction,
): PlannedChanges {
  const changes: PlannedChanges = {
    messageIds: [],
    newThreads: [],
    grownThreads: [],
    skippedThreadIds: [],
  };
  for (const thread of threads) {
    const ids = [
      ...new Set(
        messagesToChange(thread.messages, action)
          .map((message) => message.id)
          .filter(Boolean),
      ),
    ];
    if (!ids.length) {
      changes.skippedThreadIds.push(thread.id);
      continue;
    }
    changes.newThreads.push({ threadId: thread.id, messageIds: ids });
    changes.messageIds.push(...ids);
  }
  return changes;
}

function messagesToChange(
  messages: EmailThread["messages"],
  action: MailboxRunAction,
) {
  const has = (message: EmailThread["messages"][number], label: string) =>
    (message.labelIds ?? []).includes(label);
  switch (action) {
    case "trash_threads":
      return messages.filter((message) => !has(message, "TRASH"));
    case "mark_read_threads":
      return messages.filter((message) => has(message, "UNREAD"));
    case "mark_unread_threads": {
      if (messages.some((message) => has(message, "UNREAD"))) return [];
      const latest = messages.at(-1);
      return latest ? [latest] : [];
    }
    default:
      return messages.filter((message) => has(message, "INBOX"));
  }
}

async function applyAction(context: RunContext, messageIds: string[]) {
  const provider = context.emailProvider;
  switch (context.action) {
    case "trash_threads":
      return provider.trashMessages(messageIds);
    case "mark_read_threads":
      return provider.markMessagesReadState(messageIds, true);
    case "mark_unread_threads":
      return provider.markMessagesReadState(messageIds, false);
    default:
      return provider.archiveMessages(messageIds);
  }
}

/** The inverse of `applyAction`, harmless on messages it never changed. */
async function restoreMessages(context: RunContext, messageIds: string[]) {
  const provider = context.emailProvider;
  switch (context.action) {
    case "trash_threads":
      return provider.untrashMessages(messageIds);
    case "mark_read_threads":
      return provider.markMessagesReadState(messageIds, false);
    case "mark_unread_threads":
      return provider.markMessagesReadState(messageIds, true);
    default:
      return provider.unarchiveMessages(messageIds);
  }
}

/**
 * Changes the page recorded as pending, then clears it. Throws, with the
 * pending ids still saved, when the provider fails, so the next try (after a
 * rate limit, or the next chunk) changes them again.
 */
async function applyPending<Run extends MailboxRun>(
  context: RunContext,
  run: Run,
): Promise<Run> {
  const messageIds = run.pendingMessageIds ?? [];
  if (messageIds.length) await applyAction(context, messageIds);
  const done = { ...run, pendingMessageIds: undefined };
  await saveRun(context.job.id, { run: done });
  if (messageIds.length)
    await notifyMailboxChanged({
      emailAccountId: context.job.emailAccountId,
      logger: context.logger,
    });
  return done;
}

async function keepThreads(jobId: string, refs: MessageRef[]) {
  const threadIds = [...new Set(refs.map((ref) => ref.threadId))];
  if (!threadIds.length) return;
  await prisma.bulkInboxActionThread.createMany({
    data: threadIds.map((threadId) => ({ jobId, threadId, acted: false })),
    skipDuplicates: true,
  });
}

async function getHandledThreads(jobId: string, threadIds: string[]) {
  const rows = await prisma.bulkInboxActionThread.findMany({
    where: { jobId, threadId: { in: threadIds } },
    select: { threadId: true },
  });
  return new Set(rows.map((row) => row.threadId));
}

/**
 * Records a page before it is changed, with its message ids pending on the
 * run. One transaction, so the totals never disagree with the threads
 * recorded, and only while the run is going and no undo was asked for:
 * otherwise nothing is recorded, and false says to drop the page.
 */
async function recordChanges(
  jobId: string,
  changes: PlannedChanges,
  run: MailboxRun,
): Promise<boolean> {
  const newCount = changes.newThreads.length;
  return prisma.$transaction(async (tx) => {
    const claimed = await tx.bulkInboxActionJob.updateMany({
      where: { id: jobId, status: "RUNNING", undoRequestedAt: null },
      data: {
        mailboxRun: toRunJson(run),
        rateLimitedUntil: null,
        processedCount: {
          increment: newCount + changes.skippedThreadIds.length,
        },
        matchedCount: { increment: newCount },
        actedCount: { increment: newCount },
        skippedCount: { increment: changes.skippedThreadIds.length },
      },
    });
    if (!claimed.count) return false;
    await tx.bulkInboxActionThread.createMany({
      data: [
        ...changes.newThreads.map(({ threadId, messageIds }) => ({
          jobId,
          threadId,
          acted: true,
          messageIds,
        })),
        ...changes.skippedThreadIds.map((threadId) => ({
          jobId,
          threadId,
          acted: false,
        })),
      ],
      skipDuplicates: true,
    });
    for (const { threadId, messageIds } of changes.grownThreads)
      await tx.bulkInboxActionThread.update({
        where: { jobId_threadId: { jobId, threadId } },
        data: { messageIds: { push: messageIds } },
      });
    return true;
  });
}

async function saveRun(
  jobId: string,
  {
    pageToken,
    run,
    rateLimitedUntil,
  }: { pageToken?: string | null; run?: MailboxRun; rateLimitedUntil?: number },
) {
  await prisma.bulkInboxActionJob.update({
    where: { id: jobId },
    data: {
      ...(pageToken !== undefined && { pageToken }),
      ...(run && { mailboxRun: toRunJson(run) }),
      ...(rateLimitedUntil !== undefined && {
        rateLimitedUntil: new Date(rateLimitedUntil),
      }),
    },
  });
}

/** An undo asked for meanwhile takes over from the run at the next page. */
async function getRunMode(jobId: string): Promise<RunMode> {
  const job = await prisma.bulkInboxActionJob.findUnique({
    where: { id: jobId },
    select: { status: true, undoRequestedAt: true },
  });
  if (job?.status !== "RUNNING") return "stopped";
  return job.undoRequestedAt ? "undo" : "apply";
}

// Completes only while no undo was asked for, so an undo is never dropped.
async function completeRun(
  jobId: string,
  { limitReached }: { limitReached: boolean },
): Promise<RunOutcome> {
  const completed = await prisma.bulkInboxActionJob.updateMany({
    where: { id: jobId, status: "RUNNING", undoRequestedAt: null },
    data: {
      status: "COMPLETED",
      completedAt: new Date(),
      leaseExpiresAt: null,
      limitReached,
    },
  });
  if (completed.count) return { status: "completed" };
  return (await getRunMode(jobId)) === "undo"
    ? continueLater()
    : { status: "stopped" };
}

async function failRun(jobId: string, error: string) {
  await prisma.bulkInboxActionJob.updateMany({
    where: { id: jobId, status: "RUNNING" },
    data: {
      status: "FAILED",
      error,
      completedAt: new Date(),
      leaseExpiresAt: null,
    },
  });
}

async function waitForRateLimit(until: number, deadline: number) {
  const waitMs = until - Date.now();
  if (waitMs <= 0) return "ready" as const;
  const remainingMs = deadline - Date.now();
  if (waitMs >= remainingMs) {
    await sleep(Math.max(remainingMs, 0));
    return "out_of_time" as const;
  }
  await sleep(waitMs);
  return "ready" as const;
}

/** Dates are stored as ISO strings, which the schema reads back as dates. */
export function toRunJson(run: MailboxRun): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(run));
}

function continueLater(): RunOutcome {
  return { status: "continue", nextChunkToken: randomUUID() };
}
