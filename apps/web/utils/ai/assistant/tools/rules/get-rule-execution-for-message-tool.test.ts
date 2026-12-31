import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutedRuleStatus } from "@/generated/prisma/enums";
import { createScopedLogger } from "@/utils/logger";
import { getRuleExecutionForMessageTool } from "./get-rule-execution-for-message-tool";

const { mockPrisma, mockCreateEmailProvider } = vi.hoisted(() => ({
  mockPrisma: {
    executedRule: {
      findMany: vi.fn(),
    },
  },
  mockCreateEmailProvider: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma", () => ({ default: mockPrisma }));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: mockCreateEmailProvider,
}));
vi.mock("@/utils/posthog", () => ({
  posthogCaptureEvent: vi.fn(),
}));

const logger = createScopedLogger("get-rule-execution-for-message-tool.test");

function makeExecutedRuleRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "exec-1",
    messageId: "msg-incoming-1",
    ruleId: "rule-to-reply",
    threadId: "thread-1",
    createdAt: new Date("2026-12-30T10:00:00.000Z"),
    status: ExecutedRuleStatus.APPLIED,
    reason: "Candidate asked to schedule a call",
    matchMetadata: null,
    automated: true,
    actionItems: [
      {
        type: "DRAFT_EMAIL",
        executionStatus: "COMPLETED",
        label: null,
        labelId: null,
        subject: null,
        to: null,
        cc: null,
        bcc: null,
        url: null,
        folderName: null,
      },
    ],
    rule: {
      id: "rule-to-reply",
      name: "To Reply",
    },
    ...overrides,
  };
}

describe("getRuleExecutionForMessageTool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns direct message matches without calling the email provider", async () => {
    mockPrisma.executedRule.findMany.mockResolvedValueOnce([
      makeExecutedRuleRow(),
    ]);

    const tool = getRuleExecutionForMessageTool({
      email: "user@example.com",
      emailAccountId: "acct-1",
      provider: "google",
      logger,
    });

    const result = await tool.execute(
      { messageId: "msg-incoming-1" },
      {} as never,
    );

    expect(mockCreateEmailProvider).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      messageId: "msg-incoming-1",
      threadId: "thread-1",
      matchedBy: "message",
      evidence: { state: "RECORDED_EXECUTIONS" },
    });
    if ("executions" in result) {
      expect(result.executions).toHaveLength(1);
      expect(result.executions[0]?.ruleName).toBe("To Reply");
    }
  });

  it("falls back to thread executions when the queried messageId is a draft on the same thread", async () => {
    mockPrisma.executedRule.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([makeExecutedRuleRow()]);
    mockCreateEmailProvider.mockResolvedValueOnce({
      getMessage: vi.fn().mockResolvedValueOnce({
        id: "msg-draft-1",
        threadId: "thread-1",
      }),
    });

    const tool = getRuleExecutionForMessageTool({
      email: "user@example.com",
      emailAccountId: "acct-1",
      provider: "google",
      logger,
    });

    const result = await tool.execute(
      { messageId: "msg-draft-1" },
      {} as never,
    );

    expect(mockPrisma.executedRule.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: { emailAccountId: "acct-1", threadId: "thread-1" },
      }),
    );
    expect(result).toMatchObject({
      messageId: "msg-draft-1",
      threadId: "thread-1",
      matchedBy: "thread",
      evidence: {
        state: "RECORDED_EXECUTIONS",
        summary: expect.stringContaining("same thread"),
      },
    });
    if ("executions" in result) {
      expect(result.executions[0]?.messageId).toBe("msg-incoming-1");
      expect(result.executions[0]?.actions[0]?.type).toBe("DRAFT_EMAIL");
    }
  });

  it("returns NO_EXECUTION_RECORDS cleanly when provider fallback lookup fails", async () => {
    mockPrisma.executedRule.findMany.mockResolvedValueOnce([]);
    mockCreateEmailProvider.mockRejectedValueOnce(new Error("Token expired"));

    const tool = getRuleExecutionForMessageTool({
      email: "user@example.com",
      emailAccountId: "acct-1",
      provider: "google",
      logger,
    });

    const result = await tool.execute(
      { messageId: "msg-draft-1" },
      {} as never,
    );

    expect(result).toMatchObject({
      messageId: "msg-draft-1",
      threadId: null,
      matchedBy: null,
      evidence: { state: "NO_EXECUTION_RECORDS", rootCauseKnown: false },
      executions: [],
    });
  });
});
