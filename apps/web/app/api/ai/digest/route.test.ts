vi.mock("server-only", () => ({}));

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createWithErrorTestMiddleware,
  getEmailAccount,
} from "@/__tests__/helpers";
import { POST } from "./route";
import prisma from "@/utils/__mocks__/prisma";

const {
  mockAiSummarizeEmailForDigest,
  mockCheckHasAccess,
  mockGetEmailAccountWithAi,
  mockReserveDigestSummarySlot,
} = vi.hoisted(() => ({
  mockAiSummarizeEmailForDigest: vi.fn(),
  mockCheckHasAccess: vi.fn(),
  mockGetEmailAccountWithAi: vi.fn(),
  mockReserveDigestSummarySlot: vi.fn(),
}));

vi.mock("@/utils/prisma");

vi.mock("@/env", () => ({
  env: {
    DIGEST_MAX_SUMMARIES_PER_24H: 50,
    RESEND_FROM_EMAIL: "digest@example.com",
  },
}));

vi.mock("@/utils/middleware", () => createWithErrorTestMiddleware());

vi.mock("@/utils/qstash", () => ({
  withQstashOrInternal: (handler: unknown) => handler,
}));

vi.mock("@/utils/user/get", () => ({
  getEmailAccountWithAi: mockGetEmailAccountWithAi,
}));

vi.mock("@/utils/premium/server", () => ({
  checkHasAccess: mockCheckHasAccess,
}));

vi.mock("@/utils/digest/summary-limit", () => ({
  reserveDigestSummarySlot: mockReserveDigestSummarySlot,
  releaseDigestSummarySlot: vi.fn(),
}));

vi.mock("@/utils/ai/digest/summarize-email-for-digest", () => ({
  aiSummarizeEmailForDigest: mockAiSummarizeEmailForDigest,
}));

describe("digest route action ownership", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.schedule.findUnique.mockResolvedValue({
      id: "current",
      createdAt: new Date("2026-01-01"),
    } as never);

    mockGetEmailAccountWithAi.mockResolvedValue({
      ...getEmailAccount(),
      id: "account-a",
      userId: "user-a",
    });
    mockCheckHasAccess.mockResolvedValue(true);
    mockReserveDigestSummarySlot.mockResolvedValue({
      reserved: true,
      reservationId: null,
      reservationSource: null,
    });
    mockAiSummarizeEmailForDigest.mockResolvedValue({
      content: "Summarized",
    });
  });

  it("returns a retryable error before reserving quota when every schedule read fails", async () => {
    prisma.schedule.findUnique.mockRejectedValue(
      new Error("schedule unavailable"),
    );
    const response = await POST(createRequest("owned-action-id", "current"));
    expect(response.status).toBe(500);
    expect(prisma.schedule.findUnique).toHaveBeenCalledTimes(3);
    expect(mockReserveDigestSummarySlot).not.toHaveBeenCalled();
    expect(mockAiSummarizeEmailForDigest).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { id: "replacement" },
  ])("skips queued items after disabling or replacing the schedule (%j)", async (schedule) => {
    prisma.schedule.findUnique.mockResolvedValue(schedule as never);
    prisma.executedAction.findFirst.mockResolvedValue({
      createdAt: new Date("2026-01-02"),
      executedRule: { rule: { name: "Newsletters" } },
    } as never);
    const response = await POST(createRequest("owned-action-id", "current"));
    expect(response.status).toBe(200);
    expect(mockReserveDigestSummarySlot).not.toHaveBeenCalled();
    expect(mockAiSummarizeEmailForDigest).not.toHaveBeenCalled();
  });

  it.each([
    "2025-12-31",
    "2026-01-01",
  ])("skips legacy actions at or before schedule creation (%s)", async (date) => {
    prisma.executedAction.findFirst.mockResolvedValue({
      createdAt: new Date(date),
      executedRule: { rule: { name: "Newsletters" } },
    } as never);
    const response = await POST(createRequest("legacy-action"));
    expect(response.status).toBe(200);
    expect(mockReserveDigestSummarySlot).not.toHaveBeenCalled();
    expect(mockAiSummarizeEmailForDigest).not.toHaveBeenCalled();
  });

  it.each([
    "foreign-action-id",
    "missing-action-id",
  ])("skips %s without summarizing or reserving quota", async (actionId) => {
    prisma.executedAction.findFirst.mockResolvedValue(null);
    const response = await POST(createRequest(actionId));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("OK");
    expect(prisma.executedAction.findFirst).toHaveBeenCalledWith({
      where: {
        id: actionId,
        executedRule: {
          emailAccountId: "account-a",
        },
      },
      select: {
        createdAt: true,
        executionStartedAt: true,
        executionStatus: true,
        executedRule: {
          select: {
            rule: {
              select: {
                name: true,
              },
            },
          },
        },
      },
    });
    expect(mockAiSummarizeEmailForDigest).not.toHaveBeenCalled();
    expect(mockReserveDigestSummarySlot).not.toHaveBeenCalled();
    expect(prisma.digestItem.upsert).not.toHaveBeenCalled();
  });

  it.each([
    "active",
    "disabled",
    "no access",
  ])("repairs a lost retry success write on receipt (%s)", async (state) => {
    if (state === "disabled")
      prisma.schedule.findUnique.mockResolvedValue(null);
    if (state === "no access") mockCheckHasAccess.mockResolvedValue(false);
    prisma.executedAction.updateManyAndReturn.mockResolvedValue([]);
    const executionStartedAt = new Date("2026-01-03");
    prisma.executedAction.findFirst.mockResolvedValue({
      executionStatus: "FAILED",
      executionStartedAt,
      createdAt: new Date("2026-01-02"),
      executedRule: { rule: { name: "Newsletters" } },
    } as never);
    mockReserveDigestSummarySlot.mockResolvedValue({ reserved: false });
    const response = await POST(createRequest("owned-action-id", "current"));
    expect(response.status).toBe(200);
    expect(prisma.executedAction.updateManyAndReturn).toHaveBeenCalledWith({
      select: { executedRuleId: true },
      where: expect.objectContaining({
        id: "owned-action-id",
        type: "DIGEST",
        executionStartedAt,
        executionStatus: "FAILED",
        executionError: {
          path: ["code"],
          equals: "DIGEST_SCHEDULE_LOOKUP_FAILED",
        },
      }),
      data: expect.objectContaining({ executionStatus: "SUCCEEDED" }),
    });
  });

  it.each([
    "current",
    undefined,
  ])("summarizes an owned action for a matching or legacy job (%s)", async (scheduleId) => {
    prisma.executedAction.findFirst.mockResolvedValue({
      createdAt: new Date("2026-01-02"),
      executedRule: { rule: { name: "Newsletters" } },
    } as unknown as Awaited<
      ReturnType<typeof prisma.executedAction.findFirst>
    >);
    prisma.digest.findFirst.mockResolvedValue({
      id: "digest-a",
      items: [],
    } as unknown as Awaited<ReturnType<typeof prisma.digest.findFirst>>);

    prisma.schedule.findUnique.mockRejectedValueOnce(
      new Error("temporary failure"),
    );
    const response = await POST(createRequest("owned-action-id", scheduleId));

    expect(response.status).toBe(200);
    expect(mockAiSummarizeEmailForDigest).toHaveBeenCalledTimes(1);
    expect(mockAiSummarizeEmailForDigest).toHaveBeenCalledWith(
      expect.objectContaining({
        ruleName: "Newsletters",
        emailAccount: expect.objectContaining({ id: "account-a" }),
      }),
    );
    expect(mockReserveDigestSummarySlot).toHaveBeenCalledWith({
      emailAccountId: "account-a",
      maxSummariesPer24h: 50,
    });
    expect(prisma.digestItem.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: {
          digestId: "digest-a",
          actionId: "owned-action-id",
          messageId: "message-1",
          threadId: "thread-1",
          content: JSON.stringify({ content: "Summarized" }),
        },
      }),
    );
  });
});

function createRequest(actionId: string, scheduleId?: string) {
  return new NextRequest("http://localhost:3000/api/ai/digest", {
    method: "POST",
    body: JSON.stringify({
      emailAccountId: "account-a",
      actionId,
      scheduleId,
      message: {
        id: "message-1",
        threadId: "thread-1",
        from: "sender@example.com",
        to: "user@example.com",
        subject: "Important update",
        content: "Please summarize this.",
      },
    }),
  }) as Parameters<typeof POST>[0];
}
