import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger, getMockMessage } from "@/__tests__/helpers";
import {
  ActionType,
  ExecutedRuleStatus,
  SystemType,
} from "@/generated/prisma/enums";
import { runRules } from "@/utils/ai/choose-rule/run-rules";
import { testRulesOnEmailTool } from "./test-rules-on-email-tool";

vi.mock("@/utils/prisma");
vi.mock("@/utils/posthog", () => ({
  posthogCaptureEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/utils/ai/choose-rule/run-rules", () => ({
  runRules: vi.fn(),
}));
vi.mock("@/utils/user/get", () => ({
  getEmailAccountForRuleExecution: vi.fn().mockResolvedValue({
    id: "email-account-1",
  }),
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn().mockResolvedValue({
    getMessage: vi.fn().mockResolvedValue(getMockMessage({ id: "msg-1" })),
  }),
}));

const logger = createTestLogger();

describe("testRulesOnEmailTool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.rule.findMany.mockResolvedValue([]);
  });

  it("dry-runs the rules and reports a learned pattern that forced the match", async () => {
    vi.mocked(runRules).mockResolvedValue([
      {
        rule: { name: "Notification" } as any,
        actionItems: [
          {
            id: "action-1",
            type: ActionType.LABEL,
            label: "Notification",
            content: "should not be returned",
          },
        ],
        reason: "Matched learned pattern",
        status: ExecutedRuleStatus.APPLIED,
        matchReasons: [
          {
            type: "LEARNED_PATTERN",
            group: { id: "group-1", name: "Notification" },
            groupItem: {
              id: "item-1",
              type: "FROM",
              value: "noreply@example.com",
              exclude: false,
            },
          } as any,
        ],
        createdAt: new Date(),
      },
    ]);

    const result = await testRulesOnEmailTool({
      email: "user@example.com",
      emailAccountId: "email-account-1",
      provider: "google",
      logger,
    }).execute!({ messageId: "msg-1" }, {} as any);

    expect(runRules).toHaveBeenCalledWith(
      expect.objectContaining({
        isTest: true,
        useRealThread: true,
        skipDraftReplies: true,
      }),
    );
    expect(result).toMatchObject({
      messageId: "msg-1",
      dryRunOutcome: {
        labelsToApply: ["Notification"],
        foldersToMoveTo: [],
        wouldArchive: false,
        wouldDelete: false,
        wouldMarkSpam: false,
        wouldMarkAsRead: false,
        staysInInbox: true,
        conversationStatus: null,
        wouldBeMarkedToReply: false,
        conversationSkippedReason: null,
      },
      matchedRules: [
        {
          ruleName: "Notification",
          matchMetadata: [
            {
              type: "LEARNED_PATTERN",
              groupItem: { value: "noreply@example.com", exclude: false },
            },
          ],
          actions: [
            { type: ActionType.LABEL, label: "Notification", folderName: null },
          ],
        },
      ],
      noMatchReason: null,
    });
  });

  it("explains when no rule would match", async () => {
    vi.mocked(runRules).mockResolvedValue([
      {
        rule: null,
        reason: "No rules matched",
        status: ExecutedRuleStatus.SKIPPED,
        createdAt: new Date(),
      },
    ]);

    const result = await testRulesOnEmailTool({
      email: "user@example.com",
      emailAccountId: "email-account-1",
      provider: "google",
      logger,
    }).execute!({ messageId: "msg-1" }, {} as any);

    expect(result).toMatchObject({
      matchedRules: [],
      noMatchReason: "No rules matched",
      rulesSkippedByLearnedExclusions: [],
      skippedThreadRuleNames: [],
      filteredConversationRuleNames: [],
      conversationFilterReason: null,
    });
  });

  it("reports thread, conversation, and learned-exclusion skip reasons", async () => {
    vi.mocked(runRules).mockResolvedValue([
      {
        rule: null,
        reason: "No rules matched",
        status: ExecutedRuleStatus.SKIPPED,
        selectionMetadata: {
          isThread: true,
          skippedThreadRuleNames: ["Newsletter"],
          continuedThreadRuleNames: [],
          filteredConversationRuleNames: ["Cold Email"],
          conversationFilterReason:
            "Email is a reply in an active conversation",
          remainingAiRuleNames: [],
          learnedPatternExcludedRules: [
            {
              ruleId: "rule-3",
              ruleName: "Receipt",
              groupId: "group-3",
              groupName: "Receipt",
              itemType: "FROM",
              itemValue: "billing@example.com",
            },
          ],
        },
        createdAt: new Date(),
      },
    ]);

    const result = await testRulesOnEmailTool({
      email: "user@example.com",
      emailAccountId: "email-account-1",
      provider: "google",
      logger,
    }).execute!({ messageId: "msg-1" }, {} as any);

    expect(result).toMatchObject({
      matchedRules: [],
      noMatchReason: "No rules matched",
      skippedThreadRuleNames: ["Newsletter"],
      filteredConversationRuleNames: ["Cold Email"],
      conversationFilterReason: "Email is a reply in an active conversation",
      rulesSkippedByLearnedExclusions: [
        { ruleName: "Receipt", excludedValue: "billing@example.com" },
      ],
    });
  });

  it("summarizes landing outcome when a custom rule and To Reply both match or To Reply is excluded", async () => {
    vi.mocked(runRules).mockResolvedValueOnce([
      {
        rule: { name: "Support", systemType: null } as any,
        actionItems: [
          { id: "a1", type: ActionType.LABEL, label: "Support" },
          { id: "a2", type: ActionType.ARCHIVE },
        ],
        reason: "Static match",
        status: ExecutedRuleStatus.APPLIED,
        createdAt: new Date(),
      },
      {
        rule: { name: "To Reply", systemType: SystemType.TO_REPLY } as any,
        actionItems: [{ id: "a3", type: ActionType.LABEL, label: "To Reply" }],
        reason: "Needs a response",
        status: ExecutedRuleStatus.APPLIED,
        createdAt: new Date(),
      },
    ]);

    const bothMatched = await testRulesOnEmailTool({
      email: "user@example.com",
      emailAccountId: "email-account-1",
      provider: "google",
      logger,
    }).execute!({ messageId: "msg-1" }, {} as any);

    expect(bothMatched).toMatchObject({
      dryRunOutcome: {
        labelsToApply: ["Support", "To Reply"],
        wouldArchive: true,
        staysInInbox: false,
        conversationStatus: SystemType.TO_REPLY,
        wouldBeMarkedToReply: true,
        conversationSkippedReason: null,
      },
    });

    vi.mocked(runRules).mockResolvedValueOnce([
      {
        rule: { name: "Support", systemType: null } as any,
        actionItems: [{ id: "a1", type: ActionType.LABEL, label: "Support" }],
        reason: "Static match",
        status: ExecutedRuleStatus.APPLIED,
        skippedConversationReason:
          "Conversation status determined as TO_REPLY, but the message does not meet that rule's conditions",
        createdAt: new Date(),
      },
    ]);

    const toReplyExcluded = await testRulesOnEmailTool({
      email: "user@example.com",
      emailAccountId: "email-account-1",
      provider: "google",
      logger,
    }).execute!({ messageId: "msg-1" }, {} as any);

    expect(toReplyExcluded).toMatchObject({
      dryRunOutcome: {
        labelsToApply: ["Support"],
        wouldArchive: false,
        staysInInbox: true,
        conversationStatus: null,
        wouldBeMarkedToReply: false,
        conversationSkippedReason:
          "Conversation status determined as TO_REPLY, but the message does not meet that rule's conditions",
      },
    });
  });
});
