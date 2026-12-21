import { randomUUID } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import type { BulkInboxActionJobStatus } from "@/generated/prisma/enums";
import {
  ageToCutoff,
  BULK_RUN_UNDO_WINDOW_MS,
  type GetMeToZeroAge,
  isWithinUndoWindow,
} from "@/utils/bulk-actions/ages";
import { toRunJson } from "@/utils/bulk-actions/process-run";
import type {
  MailboxRun,
  MailboxRunAction,
} from "@/utils/bulk-actions/validation";
import { enqueueBulkInboxActionChunk } from "@/utils/bulk-inbox-action/enqueue";
import { resumeStalledBulkInboxActionJob } from "@/utils/bulk-inbox-action/resume-stalled-job";
import { SafeError } from "@/utils/error";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import type { ThreadsQuery } from "@/utils/threads/validation";

const MAX_LISTED_RUNS = 25;

export type BulkRunSummary = {
  id: string;
  description: string;
  action: MailboxRunAction;
  status: "running" | "completed" | "failed" | "stopped";
  createdAt: Date;
  completedAt: Date | null;
  /** Conversations the run changed. */
  changed: number;
  /** Conversations undo has restored so far. */
  restored: number;
  undoing: boolean;
  /** An undo stopped before it put everything back; Undo tries again. */
  undoFailed: boolean;
  undone: boolean;
  canUndo: boolean;
  canStop: boolean;
  limitReached: boolean;
  error: string | null;
};

/**
 * Get Me To Zero: archives inbox conversations whose newest inbox mail is
 * older than `age`, in the background, as one run that can be undone.
 */
export async function startGetMeToZero({
  emailAccountId,
  age,
  includeStarred,
  description,
  logger,
  now = new Date(),
}: {
  emailAccountId: string;
  age: GetMeToZeroAge;
  includeStarred: boolean;
  description: string;
  logger: Logger;
  now?: Date;
}) {
  return startMailboxRun({
    emailAccountId,
    action: "archive_threads",
    run: {
      kind: "older_than",
      age,
      cutoff: ageToCutoff(age, now),
      includeStarred,
      phase: "keep_newer",
      passActed: false,
    },
    description,
    logger,
  });
}

/** Done or Trash on every conversation a view shows, loaded or not. */
export async function startViewBulkAction({
  emailAccountId,
  action,
  query,
  description,
  logger,
}: {
  emailAccountId: string;
  action: MailboxRunAction;
  query: ThreadsQuery;
  description: string;
  logger: Logger;
}) {
  // Paging belongs to the run, not to the page the list had loaded.
  const { nextPageToken: _nextPageToken, limit: _limit, ...viewQuery } = query;
  return startMailboxRun({
    emailAccountId,
    action,
    run: { kind: "view", query: viewQuery, passActed: false },
    description,
    logger,
  });
}

async function startMailboxRun({
  emailAccountId,
  action,
  run,
  description,
  logger,
}: {
  emailAccountId: string;
  action: MailboxRunAction;
  run: MailboxRun;
  description: string;
  logger: Logger;
}) {
  const chunkToken = randomUUID();
  const job = await prisma.bulkInboxActionJob.create({
    data: {
      emailAccountId,
      action,
      mailboxRun: toRunJson(run),
      description,
      confirmationKey: `mailbox-run:${randomUUID()}`,
      chunkToken,
    },
    select: { id: true },
  });

  try {
    await enqueueBulkInboxActionChunk({ jobId: job.id, chunkToken, logger });
  } catch (error) {
    // Nothing would ever run it, so it must not look like it is running.
    await prisma.bulkInboxActionJob.delete({ where: { id: job.id } });
    throw error;
  }

  return { runId: job.id };
}

/** Recent runs, newest first, as Bulk Actions lists them. */
export async function listBulkRuns({
  emailAccountId,
  logger,
  now = new Date(),
}: {
  emailAccountId: string;
  logger: Logger;
  now?: Date;
}): Promise<BulkRunSummary[]> {
  const jobs = await prisma.bulkInboxActionJob.findMany({
    where: {
      emailAccountId,
      mailboxRun: { not: Prisma.DbNull },
      createdAt: { gte: new Date(now.getTime() - BULK_RUN_UNDO_WINDOW_MS) },
    },
    orderBy: { createdAt: "desc" },
    take: MAX_LISTED_RUNS,
    select: {
      id: true,
      description: true,
      action: true,
      status: true,
      createdAt: true,
      completedAt: true,
      actedCount: true,
      restoredCount: true,
      undoRequestedAt: true,
      undoneAt: true,
      limitReached: true,
      error: true,
      chunkToken: true,
      leaseExpiresAt: true,
      updatedAt: true,
      recoveryCount: true,
    },
  });

  // Reading a running run is when a stalled one gets noticed and resumed.
  for (const job of jobs)
    await resumeStalledBulkInboxActionJob({ job, logger });

  return jobs.map((job) => toSummary(job, now));
}

export function toSummary(
  job: {
    id: string;
    description: string | null;
    action: string;
    status: BulkInboxActionJobStatus;
    createdAt: Date;
    completedAt: Date | null;
    actedCount: number;
    restoredCount: number;
    undoRequestedAt: Date | null;
    undoneAt: Date | null;
    limitReached: boolean;
    error: string | null;
  },
  now: Date = new Date(),
): BulkRunSummary {
  const undoAsked = Boolean(job.undoRequestedAt) && !job.undoneAt;
  const undoing = undoAsked && job.status === "RUNNING";
  const undoFailed = undoAsked && job.status !== "RUNNING";
  return {
    id: job.id,
    description: job.description ?? "",
    action: job.action as MailboxRunAction,
    status: STATUS[job.status],
    createdAt: job.createdAt,
    completedAt: job.completedAt,
    changed: job.actedCount,
    restored: job.restoredCount,
    undoing,
    undoFailed,
    undone: Boolean(job.undoneAt),
    canUndo:
      (!job.undoRequestedAt || undoFailed) &&
      job.actedCount > 0 &&
      isWithinUndoWindow(job.createdAt, now),
    canStop: job.status === "RUNNING" && !job.undoRequestedAt,
    limitReached: job.limitReached,
    error: job.error,
  };
}

const STATUS: Record<BulkInboxActionJobStatus, BulkRunSummary["status"]> = {
  RUNNING: "running",
  COMPLETED: "completed",
  FAILED: "failed",
  CANCELLED: "stopped",
};

/**
 * Puts back everything a run changed. A run still going stops at its next
 * page and undoes from there; a finished one is started again to undo. An
 * undo that failed (a provider error, or conversations it couldn't put back)
 * is started again and retries what is still left.
 */
export async function undoBulkRun({
  emailAccountId,
  runId,
  logger,
  now = new Date(),
}: {
  emailAccountId: string;
  runId: string;
  logger: Logger;
  now?: Date;
}) {
  const job = await prisma.bulkInboxActionJob.findFirst({
    where: { id: runId, emailAccountId, mailboxRun: { not: Prisma.DbNull } },
    select: {
      id: true,
      status: true,
      createdAt: true,
      undoRequestedAt: true,
      undoneAt: true,
      actedCount: true,
    },
  });
  if (!job) throw new SafeError("Bulk action not found");
  if (job.undoneAt || (job.undoRequestedAt && job.status === "RUNNING"))
    return { runId: job.id, status: "undoing" as const };
  if (!isWithinUndoWindow(job.createdAt, now))
    throw new SafeError("Bulk actions can only be undone for 7 days");
  if (job.undoRequestedAt) return retryUndo({ jobId: job.id, logger });

  // A running run's chunk notices the request at its next page.
  const running = await prisma.bulkInboxActionJob.updateMany({
    where: { id: job.id, status: "RUNNING", undoRequestedAt: null },
    data: { undoRequestedAt: now },
  });
  if (running.count) return { runId: job.id, status: "undoing" as const };

  // The lease stays: a stopped run's last chunk may still be changing its
  // page, and the undo must not start until that chunk lets go.
  const chunkToken = randomUUID();
  const restarted = await prisma.bulkInboxActionJob.updateMany({
    where: {
      id: job.id,
      status: { not: "RUNNING" },
      undoRequestedAt: null,
    },
    data: {
      undoRequestedAt: now,
      status: "RUNNING",
      chunkToken,
      rateLimitedUntil: null,
      recoveryCount: 0,
      completedAt: null,
      error: null,
    },
  });
  if (!restarted.count) return { runId: job.id, status: "undoing" as const };

  await enqueueBulkInboxActionChunk({ jobId: job.id, chunkToken, logger });
  return { runId: job.id, status: "undoing" as const };
}

async function retryUndo({ jobId, logger }: { jobId: string; logger: Logger }) {
  const chunkToken = randomUUID();
  const [, restarted] = await prisma.$transaction([
    prisma.bulkInboxActionThread.updateMany({
      where: { jobId, restoreFailedAt: { not: null } },
      data: { restoreFailedAt: null },
    }),
    prisma.bulkInboxActionJob.updateMany({
      where: {
        id: jobId,
        status: { in: ["FAILED", "CANCELLED", "COMPLETED"] },
        undoRequestedAt: { not: null },
        undoneAt: null,
      },
      data: {
        status: "RUNNING",
        chunkToken,
        rateLimitedUntil: null,
        recoveryCount: 0,
        completedAt: null,
        error: null,
      },
    }),
  ]);
  if (restarted.count)
    await enqueueBulkInboxActionChunk({ jobId, chunkToken, logger });
  return { runId: jobId, status: "undoing" as const };
}

/** Stops a run that is still going. What it already changed stays changed. */
export async function stopBulkRun({
  emailAccountId,
  runId,
}: {
  emailAccountId: string;
  runId: string;
}) {
  const stopped = await prisma.bulkInboxActionJob.updateMany({
    where: {
      id: runId,
      emailAccountId,
      status: "RUNNING",
      undoRequestedAt: null,
      mailboxRun: { not: Prisma.DbNull },
    },
    data: { status: "CANCELLED", completedAt: new Date() },
  });
  return { stopped: stopped.count > 0 };
}
