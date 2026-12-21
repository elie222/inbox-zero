import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { enqueueBulkInboxActionChunk } from "@/utils/bulk-inbox-action/enqueue";
import { createScopedLogger } from "@/utils/logger";
import { BULK_RUN_UNDO_WINDOW_MS } from "./ages";
import {
  startGetMeToZero,
  startViewBulkAction,
  stopBulkRun,
  toSummary,
  undoBulkRun,
} from "./runs";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/bulk-inbox-action/enqueue", () => ({
  enqueueBulkInboxActionChunk: vi.fn(),
}));
vi.mock("@/utils/bulk-inbox-action/resume-stalled-job", () => ({
  resumeStalledBulkInboxActionJob: vi.fn(),
}));

const logger = createScopedLogger("bulk-runs-test");
const now = new Date("2026-12-17T12:00:00.000Z");

describe("startGetMeToZero", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.bulkInboxActionJob.create.mockResolvedValue({ id: "run-1" } as any);
  });

  it("records the cut-off and the keep phase, then queues the first chunk", async () => {
    const result = await startGetMeToZero({
      emailAccountId: "account-1",
      age: "1w",
      includeStarred: false,
      description: "Get Me To Zero: older than 1 week",
      logger,
      now,
    });

    expect(result).toEqual({ runId: "run-1" });
    const data = prisma.bulkInboxActionJob.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      emailAccountId: "account-1",
      action: "archive_threads",
      description: "Get Me To Zero: older than 1 week",
      mailboxRun: {
        kind: "older_than",
        age: "1w",
        cutoff: "2026-12-10T12:00:00.000Z",
        includeStarred: false,
        phase: "keep_newer",
      },
    });
    expect(data.confirmationKey).toMatch(/^mailbox-run:/);
    expect(enqueueBulkInboxActionChunk).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: "run-1", chunkToken: data.chunkToken }),
    );
  });

  it("removes the run when it could not be queued", async () => {
    vi.mocked(enqueueBulkInboxActionChunk).mockRejectedValueOnce(
      new Error("queue down"),
    );

    await expect(
      startGetMeToZero({
        emailAccountId: "account-1",
        age: "1d",
        includeStarred: true,
        description: "x",
        logger,
      }),
    ).rejects.toThrow("queue down");
    expect(prisma.bulkInboxActionJob.delete).toHaveBeenCalledWith({
      where: { id: "run-1" },
    });
  });
});

describe("startViewBulkAction", () => {
  it("stores the view's query without the list's paging", async () => {
    vi.clearAllMocks();
    prisma.bulkInboxActionJob.create.mockResolvedValue({ id: "run-2" } as any);

    await startViewBulkAction({
      emailAccountId: "account-1",
      action: "trash_threads",
      query: { type: "inbox", limit: 25, nextPageToken: "abc" },
      description: "Trash every conversation in Inbox",
      logger,
    });

    const data = prisma.bulkInboxActionJob.create.mock.calls[0][0].data;
    expect(data.action).toBe("trash_threads");
    expect(data.mailboxRun).toEqual({
      kind: "view",
      query: { type: "inbox" },
      passActed: false,
    });
  });
});

describe("undoBulkRun", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("asks a running run to undo itself without restarting it", async () => {
    prisma.bulkInboxActionJob.findFirst.mockResolvedValue(
      runRow({ status: "RUNNING" }) as any,
    );
    prisma.bulkInboxActionJob.updateMany.mockResolvedValueOnce({ count: 1 });

    const result = await undoBulkRun({
      emailAccountId: "account-1",
      runId: "run-1",
      logger,
      now,
    });

    expect(result).toEqual({ runId: "run-1", status: "undoing" });
    expect(prisma.bulkInboxActionJob.updateMany).toHaveBeenCalledTimes(1);
    expect(enqueueBulkInboxActionChunk).not.toHaveBeenCalled();
  });

  it("starts a finished run again in undo mode", async () => {
    prisma.bulkInboxActionJob.findFirst.mockResolvedValue(
      runRow({ status: "COMPLETED" }) as any,
    );
    prisma.bulkInboxActionJob.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    await undoBulkRun({
      emailAccountId: "account-1",
      runId: "run-1",
      logger,
      now,
    });

    const restart = prisma.bulkInboxActionJob.updateMany.mock.calls[1][0];
    expect(restart.data).toMatchObject({
      status: "RUNNING",
      undoRequestedAt: now,
    });
    // A stopped run's last chunk may still hold the lease and be changing
    // its page; the undo waits for it rather than running alongside it.
    expect(restart.data).not.toHaveProperty("leaseExpiresAt");
    expect(enqueueBulkInboxActionChunk).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: "run-1",
        chunkToken: restart.data.chunkToken,
      }),
    );
  });

  it("retries an undo that failed, including conversations it couldn't put back", async () => {
    prisma.bulkInboxActionJob.findFirst.mockResolvedValue(
      runRow({ status: "FAILED", undoRequestedAt: now }) as any,
    );
    prisma.$transaction.mockImplementation((async (operations: unknown) =>
      Promise.all(operations as Promise<unknown>[])) as any);
    prisma.bulkInboxActionThread.updateMany.mockResolvedValue({ count: 2 });
    prisma.bulkInboxActionJob.updateMany.mockResolvedValue({ count: 1 });

    const result = await undoBulkRun({
      emailAccountId: "account-1",
      runId: "run-1",
      logger,
      now,
    });

    expect(result).toEqual({ runId: "run-1", status: "undoing" });
    expect(
      prisma.bulkInboxActionThread.updateMany.mock.calls[0][0],
    ).toMatchObject({
      where: { jobId: "run-1", restoreFailedAt: { not: null } },
      data: { restoreFailedAt: null },
    });
    const restart = prisma.bulkInboxActionJob.updateMany.mock.calls[0][0];
    expect(restart.where).toMatchObject({
      id: "run-1",
      undoRequestedAt: { not: null },
      undoneAt: null,
    });
    expect(restart.data).toMatchObject({ status: "RUNNING", error: null });
    expect(enqueueBulkInboxActionChunk).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: "run-1",
        chunkToken: restart.data.chunkToken,
      }),
    );
  });

  it("leaves an undo that is still running alone", async () => {
    prisma.bulkInboxActionJob.findFirst.mockResolvedValue(
      runRow({ status: "RUNNING", undoRequestedAt: now }) as any,
    );

    await undoBulkRun({
      emailAccountId: "account-1",
      runId: "run-1",
      logger,
      now,
    });

    expect(prisma.bulkInboxActionJob.updateMany).not.toHaveBeenCalled();
    expect(enqueueBulkInboxActionChunk).not.toHaveBeenCalled();
  });

  it("refuses runs older than seven days", async () => {
    prisma.bulkInboxActionJob.findFirst.mockResolvedValue(
      runRow({
        createdAt: new Date(now.getTime() - BULK_RUN_UNDO_WINDOW_MS - 1),
      }) as any,
    );

    await expect(
      undoBulkRun({ emailAccountId: "account-1", runId: "run-1", logger, now }),
    ).rejects.toThrow(/7 days/);
  });

  it("refuses a run of another account", async () => {
    prisma.bulkInboxActionJob.findFirst.mockResolvedValue(null);

    await expect(
      undoBulkRun({ emailAccountId: "account-2", runId: "run-1", logger, now }),
    ).rejects.toThrow(/not found/);
    expect(prisma.bulkInboxActionJob.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "run-1",
          emailAccountId: "account-2",
        }),
      }),
    );
  });
});

describe("stopBulkRun", () => {
  it("cancels only a running run of the account", async () => {
    vi.clearAllMocks();
    prisma.bulkInboxActionJob.updateMany.mockResolvedValue({ count: 1 });

    expect(
      await stopBulkRun({ emailAccountId: "account-1", runId: "run-1" }),
    ).toEqual({ stopped: true });
    expect(
      prisma.bulkInboxActionJob.updateMany.mock.calls[0][0].where,
    ).toMatchObject({
      id: "run-1",
      emailAccountId: "account-1",
      status: "RUNNING",
      undoRequestedAt: null,
    });
  });
});

describe("toSummary", () => {
  it("offers undo for changed runs within seven days", () => {
    expect(toSummary(summaryRow({}), now)).toMatchObject({
      status: "completed",
      changed: 12,
      canUndo: true,
      canStop: false,
      undoing: false,
      undone: false,
    });
  });

  it("shows an undo in progress and a finished undo", () => {
    expect(
      toSummary(summaryRow({ status: "RUNNING", undoRequestedAt: now }), now),
    ).toMatchObject({ undoing: true, canUndo: false, canStop: false });
    expect(
      toSummary(summaryRow({ undoRequestedAt: now, undoneAt: now }), now),
    ).toMatchObject({ undone: true, undoing: false, canUndo: false });
  });

  it("offers to try a failed undo again", () => {
    expect(
      toSummary(
        summaryRow({
          status: "FAILED",
          undoRequestedAt: now,
          error: "2 conversations couldn't be put back.",
        }),
        now,
      ),
    ).toMatchObject({ undoing: false, undoFailed: true, canUndo: true });
  });

  it("lets a running run be stopped and maps cancelled to stopped", () => {
    expect(toSummary(summaryRow({ status: "RUNNING" }), now).canStop).toBe(
      true,
    );
    expect(toSummary(summaryRow({ status: "CANCELLED" }), now).status).toBe(
      "stopped",
    );
  });

  it("has nothing to undo when nothing changed", () => {
    expect(toSummary(summaryRow({ actedCount: 0 }), now).canUndo).toBe(false);
  });
});

function runRow(overrides: Record<string, unknown>) {
  return {
    id: "run-1",
    status: "COMPLETED",
    createdAt: new Date(now.getTime() - 60_000),
    undoRequestedAt: null,
    actedCount: 3,
    ...overrides,
  };
}

function summaryRow(overrides: Record<string, unknown>) {
  return {
    id: "run-1",
    description: "Get Me To Zero: older than 1 week",
    action: "archive_threads",
    status: "COMPLETED" as const,
    createdAt: new Date(now.getTime() - 60_000),
    completedAt: now,
    actedCount: 12,
    restoredCount: 0,
    undoRequestedAt: null,
    undoneAt: null,
    limitReached: false,
    error: null,
    ...overrides,
  } as Parameters<typeof toSummary>[0];
}
