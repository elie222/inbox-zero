import { describe, it, expect, vi, beforeEach } from "vitest";
import { CONVERSATION_TRACKING_META_RULE_ID } from "@/utils/reply-tracker/conversation-status-config";
import {
  ensureConversationRuleContinuity,
  ensureConversationRuleForAiCalendarMatch,
  limitDraftEmailActions,
  runRules,
} from "./run-rules";
import {
  ActionType,
  ExecutedRuleStatus,
  GroupItemSource,
  GroupItemType,
  SystemType,
} from "@/generated/prisma/enums";
import {
  hasIncludePatternOnAnotherRule,
  saveLearnedPattern,
} from "@/utils/rule/learned-patterns";
import { shouldLearnAiSenderPatterns } from "@/utils/rule/ai-sender-pattern-learning";
import type { Action } from "@/generated/prisma/client";
import { ConditionType } from "@/utils/config";
import prisma from "@/utils/__mocks__/prisma";
import type { RuleWithActions } from "@/utils/types";
import {
  getAction,
  getEmail,
  getEmailAccount,
  createTestLogger,
} from "@/__tests__/helpers";
import { findMatchingRules } from "@/utils/ai/choose-rule/match-rules";
import { getActionItemsWithAiArgs } from "@/utils/ai/choose-rule/choose-args";
import { executeAct } from "@/utils/ai/choose-rule/execute";
import { determineConversationStatus } from "@/utils/reply-tracker/handle-conversation-status";
import { isDraftReplyActionType } from "@/utils/actions/draft-reply";

const logger = createTestLogger();

vi.mock("@/utils/prisma");
vi.mock("@/utils/ai/choose-rule/match-rules", () => ({
  findMatchingRules: vi.fn(),
}));
vi.mock("@/utils/reply-tracker/handle-conversation-status", () => ({
  determineConversationStatus: vi.fn(),
  updateThreadTrackers: vi.fn(),
}));
vi.mock("@/utils/ai/choose-rule/choose-args", () => ({
  getActionItemsWithAiArgs: vi.fn(),
}));
vi.mock("@/utils/ai/choose-rule/execute", () => ({
  executeAct: vi.fn(),
}));
vi.mock("@/utils/reply-tracker/label-helpers", () => ({
  removeConflictingThreadStatusLabels: vi.fn(),
}));
vi.mock("@/utils/rule/learned-patterns", () => ({
  saveLearnedPattern: vi.fn(),
  saveLearnedPatterns: vi.fn(),
  hasIncludePatternOnAnotherRule: vi.fn().mockResolvedValue(false),
}));
// Runs in the background after a rule matches; left real, it fails without a
// queue and logs after the file's tests end, which Vitest reports as an
// unhandled teardown error.
vi.mock("@/utils/ai/choose-rule/analyze-sender-pattern", () => ({
  analyzeSenderPattern: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/utils/rule/ai-sender-pattern-learning", () => ({
  shouldLearnAiSenderPatterns: vi.fn(() => true),
}));
vi.mock("@/utils/scheduled-actions/scheduler", () => ({
  scheduleDelayedActions: vi.fn(),
  cancelScheduledActions: vi.fn(),
}));

const emailAccountId = "account-1";
const threadId = "thread-1";

const createRule = (
  id: string,
  systemType: SystemType | null = null,
  actions: Action[] = [],
): RuleWithActions => ({
  id,
  name: `Rule ${id}`,
  instructions: `Instructions for ${id}`,
  enabled: true,
  emailAccountId,
  createdAt: new Date(),
  updatedAt: new Date(),
  actions,
  runOnThreads: false,
  from: null,
  to: null,
  subject: null,
  body: null,
  groupId: null,
  conditionalOperator: "AND" as const,
  systemType,
  automate: true,
  promptText: null,
  categoryFilterType: null,
});

const conversationMetaRule = createRule(CONVERSATION_TRACKING_META_RULE_ID);
const toReplyRule = createRule("to-reply-rule", SystemType.TO_REPLY);
const regularRule = createRule("regular-rule");

describe("ensureConversationRuleContinuity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns matches unchanged when there are no conversation rules", async () => {
    const matches = [{ rule: regularRule }];

    const result = await ensureConversationRuleContinuity({
      emailAccountId,
      threadId,
      conversationRules: [],
      regularRules: [regularRule],
      matches,
      logger,
    });

    expect(result).toEqual(matches);
    expect(prisma.executedRule.findFirst).not.toHaveBeenCalled();
  });

  it("returns matches unchanged when no previous conversation rule was applied in thread", async () => {
    prisma.executedRule.findFirst.mockResolvedValue(null);

    const matches = [{ rule: regularRule }];

    const result = await ensureConversationRuleContinuity({
      emailAccountId,
      threadId,
      conversationRules: [toReplyRule],
      regularRules: [regularRule, conversationMetaRule],
      matches,
      logger,
    });

    expect(result).toEqual(matches);
    expect(prisma.executedRule.findFirst).toHaveBeenCalledWith({
      where: {
        emailAccountId,
        threadId,
        status: ExecutedRuleStatus.APPLIED,
        rule: {
          systemType: {
            in: expect.arrayContaining([
              SystemType.TO_REPLY,
              SystemType.AWAITING_REPLY,
              SystemType.FYI,
              SystemType.ACTIONED,
            ]),
          },
        },
      },
      select: { id: true },
    });
  });

  it("returns matches unchanged when conversation meta rule is already in matches", async () => {
    prisma.executedRule.findFirst.mockResolvedValue({
      id: "executed-rule-1",
    } as any);

    const matches = [{ rule: conversationMetaRule }, { rule: regularRule }];

    const result = await ensureConversationRuleContinuity({
      emailAccountId,
      threadId,
      conversationRules: [toReplyRule],
      regularRules: [regularRule, conversationMetaRule],
      matches,
      logger,
    });

    expect(result).toEqual(matches);
  });

  it("adds conversation meta rule when previous conversation rule was applied and meta rule not in matches", async () => {
    prisma.executedRule.findFirst.mockResolvedValue({
      id: "executed-rule-1",
    } as any);

    const matches = [{ rule: regularRule }];

    const result = await ensureConversationRuleContinuity({
      emailAccountId,
      threadId,
      conversationRules: [toReplyRule],
      regularRules: [regularRule, conversationMetaRule],
      matches,
      logger,
    });

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ rule: regularRule });
    expect(result[1]).toEqual({
      rule: conversationMetaRule,
      matchReasons: [{ type: ConditionType.STATIC }],
    });
  });

  it("returns original matches when conversation meta rule cannot be found in regularRules", async () => {
    prisma.executedRule.findFirst.mockResolvedValue({
      id: "executed-rule-1",
    } as any);

    const matches = [{ rule: regularRule }];

    const result = await ensureConversationRuleContinuity({
      emailAccountId,
      threadId,
      conversationRules: [toReplyRule],
      regularRules: [regularRule], // No meta rule
      matches,
      logger,
    });

    expect(result).toEqual(matches);
  });

  it("does not mutate the original matches array", async () => {
    prisma.executedRule.findFirst.mockResolvedValue({
      id: "executed-rule-1",
    } as any);

    const matches = [{ rule: regularRule }];
    const originalMatches = [...matches];

    const result = await ensureConversationRuleContinuity({
      emailAccountId,
      threadId,
      conversationRules: [toReplyRule],
      regularRules: [regularRule, conversationMetaRule],
      matches,
      logger,
    });

    expect(matches).toEqual(originalMatches);
    expect(result).not.toBe(matches);
  });

  it("queries database with correct parameters", async () => {
    prisma.executedRule.findFirst.mockResolvedValue(null);

    const matches = [{ rule: regularRule }];

    await ensureConversationRuleContinuity({
      emailAccountId,
      threadId,
      conversationRules: [toReplyRule],
      regularRules: [regularRule, conversationMetaRule],
      matches,
      logger,
    });

    expect(prisma.executedRule.findFirst).toHaveBeenCalledWith({
      where: {
        emailAccountId,
        threadId,
        status: ExecutedRuleStatus.APPLIED,
        rule: {
          systemType: {
            in: expect.any(Array),
          },
        },
      },
      select: { id: true },
    });
  });
});

describe("ensureConversationRuleForAiCalendarMatch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("adds the conversation meta rule for AI-selected calendar matches", () => {
    const calendarRule = createRule("calendar-rule", SystemType.CALENDAR);
    const matches = [
      {
        rule: calendarRule,
        matchReasons: [{ type: ConditionType.AI }],
      },
    ];

    const result = ensureConversationRuleForAiCalendarMatch({
      conversationRules: [toReplyRule],
      regularRules: [calendarRule, conversationMetaRule],
      matches,
      logger,
    });

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual(matches[0]);
    expect(result[1]).toEqual({
      rule: conversationMetaRule,
      matchReasons: [{ type: ConditionType.STATIC }],
    });
  });

  it("does not add the conversation meta rule for preset calendar matches", () => {
    const calendarRule = createRule("calendar-rule", SystemType.CALENDAR);
    const matches = [
      {
        rule: calendarRule,
        matchReasons: [
          { type: ConditionType.PRESET, systemType: SystemType.CALENDAR },
        ],
      },
    ];

    const result = ensureConversationRuleForAiCalendarMatch({
      conversationRules: [toReplyRule],
      regularRules: [calendarRule, conversationMetaRule],
      matches,
      logger,
    });

    expect(result).toEqual(matches);
  });

  it("does not add the conversation meta rule when a preset calendar match also has an AI reason", () => {
    const calendarRule = createRule("calendar-rule", SystemType.CALENDAR);
    const matches = [
      {
        rule: calendarRule,
        matchReasons: [
          { type: ConditionType.PRESET, systemType: SystemType.CALENDAR },
          { type: ConditionType.AI },
        ],
      },
    ];

    const result = ensureConversationRuleForAiCalendarMatch({
      conversationRules: [toReplyRule],
      regularRules: [calendarRule, conversationMetaRule],
      matches,
      logger,
    });

    expect(result).toEqual(matches);
  });

  it("does not add the conversation meta rule when conversation rules are disabled", () => {
    const calendarRule = createRule("calendar-rule", SystemType.CALENDAR);
    const disabledToReplyRule = {
      ...toReplyRule,
      enabled: false,
    };
    const matches = [
      {
        rule: calendarRule,
        matchReasons: [{ type: ConditionType.AI }],
      },
    ];

    const result = ensureConversationRuleForAiCalendarMatch({
      conversationRules: [disabledToReplyRule],
      regularRules: [calendarRule, conversationMetaRule],
      matches,
      logger,
    });

    expect(result).toEqual(matches);
  });

  it("does not add a duplicate conversation meta rule", () => {
    const calendarRule = createRule("calendar-rule", SystemType.CALENDAR);
    const matches = [
      {
        rule: calendarRule,
        matchReasons: [{ type: ConditionType.AI }],
      },
      {
        rule: conversationMetaRule,
        matchReasons: [{ type: ConditionType.STATIC }],
      },
    ];

    const result = ensureConversationRuleForAiCalendarMatch({
      conversationRules: [toReplyRule],
      regularRules: [calendarRule, conversationMetaRule],
      matches,
      logger,
    });

    expect(result).toEqual(matches);
  });

  it("does not add the conversation meta rule for non-calendar AI matches", () => {
    const marketingRule = createRule("marketing-rule", SystemType.MARKETING);
    const matches = [
      {
        rule: marketingRule,
        matchReasons: [{ type: ConditionType.AI }],
      },
    ];

    const result = ensureConversationRuleForAiCalendarMatch({
      conversationRules: [toReplyRule],
      regularRules: [marketingRule, conversationMetaRule],
      matches,
      logger,
    });

    expect(result).toEqual(matches);
  });
});

describe("runRules draft attribution persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("persists generated draft attribution on executed draft actions", async () => {
    const draftRule = createRule("draft-rule", SystemType.TO_REPLY, [
      getAction({
        id: "draft-action-1",
        type: ActionType.DRAFT_EMAIL,
      }),
    ]);

    mockMatchingRules([{ rule: draftRule, matchReasons: [] }]);
    prisma.executedRule.findFirst.mockResolvedValue(null);
    vi.mocked(getActionItemsWithAiArgs).mockResolvedValue([
      {
        ...getAction({
          id: "draft-action-1",
          type: ActionType.DRAFT_EMAIL,
          content: "Generated draft content",
        }),
        draftModelProvider: "openai",
        draftModelName: "gpt-5.1",
        draftPipelineVersion: 1,
        selectedAttachments: [
          {
            driveConnectionId: "drive-1",
            fileId: "file-1",
            filename: "attachment.pdf",
            mimeType: "application/pdf",
          },
        ],
      } as any,
    ]);

    const createSpy = mockExecutedRuleCreate({ rule: draftRule });

    await runRulesWithDefaults({ rules: [draftRule] });

    expect(createSpy).toHaveBeenCalledTimes(1);
    const createdActions = getCreatedActionItems(createSpy);
    expect(createdActions).toEqual([
      expect.objectContaining({
        type: ActionType.DRAFT_EMAIL,
        content: "Generated draft content",
        draftModelProvider: "openai",
        draftModelName: "gpt-5.1",
        draftPipelineVersion: 1,
        selectedAttachments: [
          expect.objectContaining({
            driveConnectionId: "drive-1",
            fileId: "file-1",
          }),
        ],
      }),
    ]);
  });

  it.each([
    ActionType.DRAFT_EMAIL,
    ActionType.DRAFT_MESSAGING_CHANNEL,
  ])("skips %s before generating action args when requested", async (draftType) => {
    const bulkRule = createRule("bulk-rule", SystemType.TO_REPLY, [
      getAction({
        id: "label-action-1",
        type: ActionType.LABEL,
        label: "To Reply",
      }),
      getAction({
        id: "draft-action-1",
        type: draftType,
      }),
    ]);

    mockMatchingRules([{ rule: bulkRule, matchReasons: [] }]);
    prisma.executedRule.findFirst.mockResolvedValue(null);
    vi.mocked(getActionItemsWithAiArgs).mockImplementation(
      async ({ selectedRule }) => {
        expect(
          selectedRule.actions.some((action) =>
            isDraftReplyActionType(action.type),
          ),
        ).toBe(false);

        return selectedRule.actions.map((action) => ({
          ...action,
          type: action.type as ActionType,
        }));
      },
    );

    const createSpy = mockExecutedRuleCreate({ rule: bulkRule });

    await runRulesWithDefaults({
      rules: [bulkRule],
      skipDraftReplies: true,
    });

    const createdActions = getCreatedActionItems(createSpy);
    expect(createdActions).toEqual([
      expect.objectContaining({
        type: ActionType.LABEL,
        label: "To Reply",
      }),
    ]);
  });

  it("records draft-only historical matches as skipped after draft replies are removed", async () => {
    const draftOnlyRule = createRule("draft-only-rule", SystemType.TO_REPLY, [
      getAction({
        id: "draft-action-1",
        type: ActionType.DRAFT_EMAIL,
      }),
    ]);

    mockMatchingRules([{ rule: draftOnlyRule, matchReasons: [] }]);
    prisma.executedRule.findFirst.mockResolvedValue(null);
    prisma.executedRule.create.mockResolvedValue({} as any);

    const result = await runRulesWithDefaults({
      rules: [draftOnlyRule],
      skipDraftReplies: true,
    });

    expect(getActionItemsWithAiArgs).not.toHaveBeenCalled();
    expect(result).toEqual([
      expect.objectContaining({
        rule: expect.objectContaining({ id: "draft-only-rule" }),
        status: ExecutedRuleStatus.SKIPPED,
      }),
    ]);
    expect(prisma.executedRule.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        status: ExecutedRuleStatus.SKIPPED,
      }),
    });
  });

  it("records a skipped draft-only rule alongside another applied rule", async () => {
    const draftRule = createRule("draft-only-rule", null, [
      getAction({ id: "draft-action", type: ActionType.DRAFT_EMAIL }),
    ]);
    const labelRule = createRule("label-rule", null, [
      getAction({
        id: "label-action",
        type: ActionType.LABEL,
        label: "Review",
      }),
    ]);
    mockMatchingRules([
      { rule: draftRule, matchReasons: [] },
      { rule: labelRule, matchReasons: [] },
    ]);
    prisma.executedRule.findFirst.mockResolvedValue(null);
    vi.mocked(getActionItemsWithAiArgs).mockResolvedValue(labelRule.actions);
    const createSpy = mockExecutedRuleCreate({ rule: labelRule });
    vi.mocked(executeAct).mockResolvedValueOnce(ExecutedRuleStatus.APPLIED);

    const results = await runRulesWithDefaults({
      rules: [draftRule, labelRule],
      skipDraftReplies: true,
    });

    expect(results).toEqual([
      expect.objectContaining({
        rule: expect.objectContaining({ id: draftRule.id }),
        status: ExecutedRuleStatus.SKIPPED,
      }),
      expect.objectContaining({
        rule: expect.objectContaining({ id: labelRule.id }),
        status: ExecutedRuleStatus.APPLIED,
      }),
    ]);
    expect(getActionItemsWithAiArgs).toHaveBeenCalledTimes(1);
    expect(getActionItemsWithAiArgs).toHaveBeenCalledWith(
      expect.objectContaining({ selectedRule: labelRule }),
    );
    expect(createSpy).toHaveBeenCalledWith({
      data: expect.objectContaining({
        rule: { connect: { id: draftRule.id } },
        status: ExecutedRuleStatus.SKIPPED,
      }),
    });
  });

  it("persists a null draft pipeline version when draft attribution is missing", async () => {
    const draftRule = createRule("draft-rule", SystemType.TO_REPLY, [
      getAction({
        id: "draft-action-1",
        type: ActionType.DRAFT_EMAIL,
      }),
    ]);

    mockMatchingRules([{ rule: draftRule, matchReasons: [] }]);
    prisma.executedRule.findFirst.mockResolvedValue(null);
    vi.mocked(getActionItemsWithAiArgs).mockResolvedValue([
      {
        ...getAction({
          id: "draft-action-1",
          type: ActionType.DRAFT_EMAIL,
          content: "Generated draft content",
        }),
        draftModelProvider: null,
        draftModelName: null,
        draftPipelineVersion: null,
      } as any,
    ]);

    const createSpy = mockExecutedRuleCreate({ rule: draftRule });

    await runRulesWithDefaults({ rules: [draftRule] });

    expect(createSpy).toHaveBeenCalledTimes(1);
    const createdActions = getCreatedActionItems(createSpy);
    expect(createdActions).toHaveLength(1);
    expect(createdActions?.[0]).toEqual(
      expect.objectContaining({
        type: ActionType.DRAFT_EMAIL,
        content: "Generated draft content",
        draftModelProvider: null,
        draftModelName: null,
        draftPipelineVersion: null,
      }),
    );
  });

  it("skips draft messaging channel actions without a channel", async () => {
    const draftRule = createRule("draft-rule", SystemType.TO_REPLY, [
      getAction({
        id: "draft-action-1",
        type: ActionType.DRAFT_EMAIL,
      }),
      getAction({
        id: "stale-channel-action",
        type: ActionType.DRAFT_MESSAGING_CHANNEL,
        messagingChannelId: null,
      }),
      getAction({
        id: "channel-action-1",
        type: ActionType.DRAFT_MESSAGING_CHANNEL,
        messagingChannelId: "channel-1",
      }),
    ]);

    mockMatchingRules([{ rule: draftRule, matchReasons: [] }]);
    prisma.executedRule.findFirst.mockResolvedValue(null);
    vi.mocked(getActionItemsWithAiArgs).mockResolvedValue([
      getAction({
        id: "draft-action-1",
        type: ActionType.DRAFT_EMAIL,
        content: "Generated draft content",
      }),
      getAction({
        id: "stale-channel-action",
        type: ActionType.DRAFT_MESSAGING_CHANNEL,
        messagingChannelId: null,
        content: "Generated draft content",
      }),
      getAction({
        id: "channel-action-1",
        type: ActionType.DRAFT_MESSAGING_CHANNEL,
        messagingChannelId: "channel-1",
        content: "Generated draft content",
      }),
    ] as any);

    const createSpy = mockExecutedRuleCreate({ rule: draftRule });

    await runRulesWithDefaults({ rules: [draftRule] });

    const createdActions = getCreatedActionItems(createSpy);
    expect(createdActions).toEqual([
      expect.objectContaining({
        type: ActionType.DRAFT_EMAIL,
      }),
      expect.objectContaining({
        type: ActionType.DRAFT_MESSAGING_CHANNEL,
        messagingChannelId: "channel-1",
      }),
    ]);
  });

  it("keeps a configured draft messaging channel when another matched rule has no channel", async () => {
    const emailOnlyRule = createRule("email-only-rule", null, [
      getAction({
        id: "email-draft-action",
        type: ActionType.DRAFT_EMAIL,
        content: null,
        ruleId: "email-only-rule",
      }),
    ]);
    const channelRule = createRule("channel-rule", null, [
      getAction({
        id: "channel-draft-action",
        type: ActionType.DRAFT_EMAIL,
        content: null,
        ruleId: "channel-rule",
      }),
      getAction({
        id: "channel-delivery-action",
        type: ActionType.DRAFT_MESSAGING_CHANNEL,
        content: null,
        messagingChannelId: "channel-1",
        ruleId: "channel-rule",
      }),
    ]);

    mockMatchingRules([
      {
        rule: emailOnlyRule,
        matchReasons: [{ type: ConditionType.STATIC }],
      },
      {
        rule: channelRule,
        matchReasons: [{ type: ConditionType.STATIC }],
      },
    ]);
    prisma.executedRule.findFirst.mockResolvedValue(null);
    vi.mocked(getActionItemsWithAiArgs).mockImplementation(
      async ({ selectedRule }) =>
        selectedRule.actions.map((action) => ({
          ...action,
          content: isDraftReplyActionType(action.type)
            ? "Generated draft content"
            : action.content,
        })),
    );

    const createdActionsByRule = new Map<string | null, ActionType[]>();
    const createdMessagingChannelsByRule = new Map<
      string | null,
      Array<string | null | undefined>
    >();
    (prisma.executedRule.create as any).mockImplementation(
      async (args: any) => {
        const actionItems = args.data.actionItems?.createMany?.data || [];
        const ruleId = args.data.rule?.connect?.id ?? null;
        createdActionsByRule.set(
          ruleId,
          actionItems.map((action: any) => action.type),
        );
        createdMessagingChannelsByRule.set(
          ruleId,
          actionItems.map((action: any) => action.messagingChannelId),
        );

        return {
          id: `exec-${createdActionsByRule.size}`,
          status: ExecutedRuleStatus.APPLYING,
          ruleId,
          threadId,
          messageId: "message-1",
          actionItems: actionItems.map((action: any, index: number) => ({
            ...action,
            id: action.id || `action-${createdActionsByRule.size}-${index}`,
            executedRuleId: `exec-${createdActionsByRule.size}`,
          })),
        };
      },
    );

    await runRulesWithDefaults({
      rules: [emailOnlyRule, channelRule],
    });

    expect(createdActionsByRule.get("email-only-rule")).toEqual([
      ActionType.DRAFT_EMAIL,
      ActionType.DRAFT_MESSAGING_CHANNEL,
    ]);
    expect(createdMessagingChannelsByRule.get("email-only-rule")).toEqual([
      null,
      "channel-1",
    ]);
    expect(createdActionsByRule.get("channel-rule")).toEqual([]);
  });

  it("returns the final status after immediate actions execute", async () => {
    const draftRule = createRule("draft-rule", SystemType.TO_REPLY, [
      getAction({
        id: "draft-action-1",
        type: ActionType.DRAFT_EMAIL,
      }),
    ]);

    mockMatchingRules([{ rule: draftRule, matchReasons: [] }]);
    prisma.executedRule.findFirst.mockResolvedValue(null);
    vi.mocked(getActionItemsWithAiArgs).mockResolvedValue([
      getAction({
        id: "draft-action-1",
        type: ActionType.DRAFT_EMAIL,
        content: "Generated draft content",
      }),
    ] as any);
    vi.mocked(executeAct).mockResolvedValue(ExecutedRuleStatus.APPLIED);
    mockExecutedRuleCreate({
      rule: draftRule,
      actionItems: [
        getAction({
          id: "draft-action-1",
          type: ActionType.DRAFT_EMAIL,
          content: "Generated draft content",
        }),
      ],
    });

    const results = await runRulesWithDefaults({ rules: [draftRule] });

    expect(results[0]?.status).toBe(ExecutedRuleStatus.APPLIED);
  });
});

describe("runRules saved delays on actions that can't be delayed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("runs the action now instead of dropping it", async () => {
    const webhookAction = getAction({
      id: "webhook-action-1",
      type: ActionType.CALL_WEBHOOK,
      url: "https://example.com/webhook",
      delayInMinutes: 30,
    });
    const webhookRule = createRule("webhook-rule", null, [webhookAction]);

    mockMatchingRules([{ rule: webhookRule, matchReasons: [] }]);
    prisma.executedRule.findFirst.mockResolvedValue(null);
    vi.mocked(getActionItemsWithAiArgs).mockResolvedValue([
      webhookAction,
    ] as any);
    vi.mocked(executeAct).mockResolvedValue(ExecutedRuleStatus.APPLIED);
    mockExecutedRuleCreate({ rule: webhookRule, actionItems: [webhookAction] });

    const results = await runRulesWithDefaults({ rules: [webhookRule] });

    expect(executeAct).toHaveBeenCalled();
    expect(results[0]?.status).toBe(ExecutedRuleStatus.APPLIED);
  });
});

describe("runRules outbound guardrails", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("skips legacy low-trust from rules with FORWARD actions", async () => {
    const forwardRule = {
      ...createRule("forward-rule", null, [
        getAction({
          id: "forward-action-1",
          type: ActionType.FORWARD,
          to: "forward@example.com",
        }),
      ]),
      from: "Team *",
    };

    vi.mocked(findMatchingRules).mockResolvedValue({
      matches: [
        { rule: forwardRule, matchReasons: [{ type: ConditionType.STATIC }] },
      ],
      reasoning: "Matched forward rule",
    } as any);

    const createSpy = mockExecutedRuleCreate({
      id: "exec-guard-1",
      status: ExecutedRuleStatus.SKIPPED,
      rule: forwardRule,
    });

    const result = await runRulesWithDefaults({
      message: getRunRulesMessage({
        headers: {
          from: "Team Billing <billing@example.com>",
          to: "user@example.com",
          subject: "Subject",
          date: "Mon, 1 Jan 2026 12:00:00 +0000",
          "message-id": "<message-1>",
        },
      }),
      rules: [forwardRule],
    });

    expect(getActionItemsWithAiArgs).not.toHaveBeenCalled();
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: ExecutedRuleStatus.SKIPPED,
        }),
      }),
    );
    expect(result[0]?.status).toBe(ExecutedRuleStatus.SKIPPED);
    expect(result[0]?.reason).toContain(
      "email- or domain-based From condition",
    );
  });
});

describe("runRules selection metadata", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("preserves skipped-thread metadata on no-match results", async () => {
    vi.mocked(findMatchingRules).mockResolvedValue({
      matches: [],
      reasoning: "No rules matched",
      selectionMetadata: {
        isThread: true,
        skippedThreadRuleNames: ["Notification"],
        continuedThreadRuleNames: [],
        learnedPatternExcludedRules: [],
        filteredConversationRuleNames: [],
        conversationFilterReason: undefined,
        remainingAiRuleNames: [],
      },
    } as any);

    const result = await runRulesWithDefaults({
      message: getRunRulesMessage({
        headers: {
          from: "alerts@example.com",
          to: "user@example.com",
          subject: "Subject",
          date: "Mon, 1 Jan 2026 12:00:00 +0000",
          "message-id": "<message-1>",
        },
      }),
      rules: [regularRule],
      isTest: true,
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      status: ExecutedRuleStatus.SKIPPED,
      selectionMetadata: {
        isThread: true,
        skippedThreadRuleNames: ["Notification"],
      },
    });
  });
});

describe("runRules conversation meta rule", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not inherit a status rule's sender patterns or static conditions", async () => {
    vi.mocked(findMatchingRules).mockResolvedValue({
      matches: [],
      reasoning: "No rules matched",
    } as any);

    await runRulesWithDefaults({
      rules: [
        {
          ...createRule("to-reply-rule", SystemType.TO_REPLY),
          groupId: "to-reply-group",
          from: "@example.com",
        },
        createRule("fyi-rule", SystemType.FYI),
      ],
      isTest: true,
    });

    const { rules } = vi.mocked(findMatchingRules).mock.calls[0][0];
    const metaRule = rules.find(
      (rule) => rule.id === CONVERSATION_TRACKING_META_RULE_ID,
    );
    expect(metaRule).toMatchObject({
      groupId: null,
      from: null,
      to: null,
      subject: null,
      body: null,
    });
  });
});

describe("limitDraftEmailActions", () => {
  it("returns original matches when there are no draft actions", () => {
    const matches = [
      {
        rule: createRule("rule-1", null, [
          getAction({
            id: "label-1",
            type: ActionType.LABEL,
            label: "Important",
            ruleId: "rule-1",
          }),
        ]),
      },
      {
        rule: createRule("rule-2", null, [
          getAction({
            id: "move-1",
            type: ActionType.LABEL,
            label: "Handled",
            ruleId: "rule-2",
          }),
        ]),
      },
    ];

    const result = limitDraftEmailActions(matches, logger);

    expect(result).toBe(matches);
  });

  it("returns original matches when there are fewer than two draft actions", () => {
    const matches = [
      {
        rule: createRule("rule-1", null, [
          getAction({ id: "draft-1", type: ActionType.DRAFT_EMAIL }),
        ]),
      },
    ];

    const result = limitDraftEmailActions(matches, createTestLogger());

    expect(result).toBe(matches);
  });

  it("keeps only the draft action with fixed content when multiple drafts exist", () => {
    const matches = [
      {
        rule: createRule("rule-1", null, [
          getAction({
            id: "draft-1",
            type: ActionType.DRAFT_EMAIL,
            content: null,
            ruleId: "rule-1",
          }),
        ]),
      },
      {
        rule: createRule("rule-2", null, [
          getAction({
            id: "draft-2",
            type: ActionType.DRAFT_EMAIL,
            content: "Hello {{name}}",
            ruleId: "rule-2",
          }),
        ]),
      },
    ];

    const result = limitDraftEmailActions(matches, logger);

    expect(result[0].rule.actions).toEqual([]);
    expect(result[1].rule.actions).toHaveLength(1);
    expect(result[1].rule.actions[0].id).toBe("draft-2");
  });

  it("retains non-draft actions when removing extra drafts", () => {
    const matches = [
      {
        rule: createRule("rule-1", null, [
          getAction({
            id: "draft-1",
            type: ActionType.DRAFT_EMAIL,
            content: null,
            ruleId: "rule-1",
          }),
          getAction({
            id: "label-1",
            type: ActionType.LABEL,
            label: "Important",
            ruleId: "rule-1",
          }),
        ]),
      },
      {
        rule: createRule("rule-2", null, [
          getAction({
            id: "draft-2",
            type: ActionType.DRAFT_EMAIL,
            content: "Template",
            ruleId: "rule-2",
          }),
        ]),
      },
    ];

    const result = limitDraftEmailActions(matches, logger);

    expect(result[0].rule.actions).toHaveLength(1);
    expect(result[0].rule.actions[0].type).toBe(ActionType.LABEL);
    expect(result[1].rule.actions[0].id).toBe("draft-2");
  });

  it("keeps the first draft when multiple drafts share identical fixed content", () => {
    const matches = [
      {
        rule: createRule("rule-1", null, [
          getAction({
            id: "draft-1",
            type: ActionType.DRAFT_EMAIL,
            content: "Hello there",
            ruleId: "rule-1",
          }),
        ]),
      },
      {
        rule: createRule("rule-2", null, [
          getAction({
            id: "draft-2",
            type: ActionType.DRAFT_EMAIL,
            content: "Hello there",
            ruleId: "rule-2",
          }),
        ]),
      },
    ];

    const result = limitDraftEmailActions(matches, logger);

    expect(result[0].rule.actions).toHaveLength(1);
    expect(result[0].rule.actions[0].id).toBe("draft-1");
    expect(result[1].rule.actions).toEqual([]);
  });

  it("keeps the first draft when none have fixed content", () => {
    const matches = [
      {
        rule: createRule("rule-1", null, [
          getAction({
            id: "draft-1",
            type: ActionType.DRAFT_EMAIL,
            content: null,
            ruleId: "rule-1",
          }),
        ]),
      },
      {
        rule: createRule("rule-2", null, [
          getAction({
            id: "draft-2",
            type: ActionType.DRAFT_EMAIL,
            content: null,
            ruleId: "rule-2",
          }),
        ]),
      },
    ];

    const result = limitDraftEmailActions(matches, logger);

    expect(result[0].rule.actions).toHaveLength(1);
    expect(result[0].rule.actions[0].id).toBe("draft-1");
    expect(result[1].rule.actions).toEqual([]);
  });

  it("prefers static drafts over fully dynamic drafts", () => {
    const matches = [
      {
        rule: createRule("rule-1", null, [
          getAction({
            id: "draft-1",
            type: ActionType.DRAFT_EMAIL,
            content: null,
            ruleId: "rule-1",
          }),
        ]),
      },
      {
        rule: createRule("rule-2", null, [
          getAction({
            id: "draft-2",
            type: ActionType.DRAFT_EMAIL,
            content:
              "Hello {{name}}, this is a template with some fixed content",
            ruleId: "rule-2",
          }),
        ]),
      },
    ];

    const result = limitDraftEmailActions(matches, logger);

    expect(result[0].rule.actions).toEqual([]);
    expect(result[1].rule.actions).toHaveLength(1);
    expect(result[1].rule.actions[0].id).toBe("draft-2");
  });

  it("limits drafts when custom rule and resolved TO_REPLY both have DRAFT_EMAIL", () => {
    const guestsRule = createRule("guests-rule", null, [
      getAction({
        id: "label-guest",
        type: ActionType.LABEL,
        label: "Guest Suggestion",
        ruleId: "guests-rule",
      }),
      getAction({
        id: "draft-guest",
        type: ActionType.DRAFT_EMAIL,
        content: "Hi {{name}}, Thank you for reaching out.",
        ruleId: "guests-rule",
      }),
    ]);

    const toReplyRuleResolved = createRule(
      "to-reply-resolved",
      SystemType.TO_REPLY,
      [
        getAction({
          id: "label-to-reply",
          type: ActionType.LABEL,
          label: "To Reply",
          ruleId: "to-reply-resolved",
        }),
        getAction({
          id: "draft-to-reply",
          type: ActionType.DRAFT_EMAIL,
          content: null,
          ruleId: "to-reply-resolved",
        }),
      ],
    );

    const resolvedMatches = [
      {
        rule: guestsRule,
        matchReasons: undefined,
        resolvedReason: undefined,
        isConversationRule: false,
      },
      {
        rule: toReplyRuleResolved,
        matchReasons: undefined,
        resolvedReason: "Needs reply",
        isConversationRule: true,
      },
    ];

    const result = limitDraftEmailActions(resolvedMatches, logger);

    expect(result[0].rule.actions).toHaveLength(2);
    expect(
      result[0].rule.actions.find((a) => a.type === ActionType.DRAFT_EMAIL)?.id,
    ).toBe("draft-guest");
    expect(result[1].rule.actions).toHaveLength(1);
    expect(result[1].rule.actions[0].type).toBe(ActionType.LABEL);

    const typedResult = result as typeof resolvedMatches;
    expect(typedResult[0].isConversationRule).toBe(false);
    expect(typedResult[1].isConversationRule).toBe(true);
    expect(typedResult[1].resolvedReason).toBe("Needs reply");
  });

  it("keeps every DRAFT_EMAIL action on the selected drafting rule", () => {
    const guestsRule = createRule("guests-rule", null, [
      getAction({
        id: "draft-email",
        type: ActionType.DRAFT_EMAIL,
        content: "Thanks for your note.",
        ruleId: "guests-rule",
      }),
      getAction({
        id: "draft-slack",
        type: ActionType.DRAFT_EMAIL,
        content: "Thanks for your note.",
        ruleId: "guests-rule",
      }),
    ]);

    const toReplyRuleResolved = createRule(
      "to-reply-resolved",
      SystemType.TO_REPLY,
      [
        getAction({
          id: "draft-to-reply",
          type: ActionType.DRAFT_EMAIL,
          content: null,
          ruleId: "to-reply-resolved",
        }),
      ],
    );

    const result = limitDraftEmailActions(
      [{ rule: guestsRule }, { rule: toReplyRuleResolved }],
      logger,
    );

    expect(
      result[0].rule.actions.filter((a) => a.type === ActionType.DRAFT_EMAIL),
    ).toHaveLength(2);
    expect(
      result[1].rule.actions.some((a) => a.type === ActionType.DRAFT_EMAIL),
    ).toBe(false);
  });

  it("keeps first draft when both rules have AI-generated DRAFT_EMAIL", () => {
    const guestsRule = createRule("guests-rule", null, [
      getAction({
        id: "draft-guest",
        type: ActionType.DRAFT_EMAIL,
        content: null,
        ruleId: "guests-rule",
      }),
    ]);

    const toReplyRuleResolved = createRule(
      "to-reply-resolved",
      SystemType.TO_REPLY,
      [
        getAction({
          id: "draft-to-reply",
          type: ActionType.DRAFT_EMAIL,
          content: null,
          ruleId: "to-reply-resolved",
        }),
      ],
    );

    const result = limitDraftEmailActions(
      [{ rule: guestsRule }, { rule: toReplyRuleResolved }],
      logger,
    );

    expect(result[0].rule.actions).toHaveLength(1);
    expect(result[0].rule.actions[0].id).toBe("draft-guest");
    expect(result[1].rule.actions).toEqual([]);
  });

  it("moves configured draft messaging delivery to the selected draft rule", () => {
    const emailOnlyRule = createRule("email-only-rule", null, [
      getAction({
        id: "email-draft-action",
        type: ActionType.DRAFT_EMAIL,
        content: null,
        ruleId: "email-only-rule",
      }),
    ]);
    const channelRule = createRule("channel-rule", null, [
      getAction({
        id: "channel-draft-action",
        type: ActionType.DRAFT_EMAIL,
        content: null,
        ruleId: "channel-rule",
      }),
      getAction({
        id: "channel-delivery-action",
        type: ActionType.DRAFT_MESSAGING_CHANNEL,
        content: null,
        messagingChannelId: "channel-1",
        ruleId: "channel-rule",
      }),
    ]);

    const result = limitDraftEmailActions(
      [{ rule: emailOnlyRule }, { rule: channelRule }],
      logger,
    );

    expect(result[0].rule.actions.map((action) => action.type)).toEqual([
      ActionType.DRAFT_EMAIL,
      ActionType.DRAFT_MESSAGING_CHANNEL,
    ]);
    expect(result[0].rule.actions[1]).toEqual(
      expect.objectContaining({
        type: ActionType.DRAFT_MESSAGING_CHANNEL,
        messagingChannelId: "channel-1",
      }),
    );
    expect(result[1].rule.actions).toEqual([]);
  });
});

describe("runRules - double draft prevention", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps a reply draft when an AI-selected calendar message needs a response", async () => {
    const calendarRule = createRule("calendar-rule", SystemType.CALENDAR, [
      getAction({
        id: "label-calendar",
        type: ActionType.LABEL,
        label: "Calendar",
        ruleId: "calendar-rule",
      }),
    ]);
    const toReplyWithDraft = createRule("to-reply-rule", SystemType.TO_REPLY, [
      getAction({
        id: "label-to-reply",
        type: ActionType.LABEL,
        label: "To Reply",
        ruleId: "to-reply-rule",
      }),
      getAction({
        id: "draft-to-reply",
        type: ActionType.DRAFT_EMAIL,
        content: null,
        ruleId: "to-reply-rule",
      }),
    ]);

    vi.mocked(findMatchingRules).mockResolvedValue({
      matches: [
        {
          rule: calendarRule,
          matchReasons: [{ type: ConditionType.AI }],
        },
      ],
      reasoning: "Scheduling conversation",
    });

    vi.mocked(determineConversationStatus).mockResolvedValue({
      rule: toReplyWithDraft,
      reason: "Email needs a reply",
    });

    vi.mocked(getActionItemsWithAiArgs).mockImplementation(
      async ({ selectedRule }) =>
        selectedRule.actions.map((action) => ({
          ...action,
          type: action.type as ActionType,
        })),
    );

    prisma.executedRule.findFirst.mockResolvedValue(null);

    const createdActionTypes: ActionType[][] = [];
    (prisma.executedRule.create as any).mockImplementation(
      async (args: any) => {
        const actionItems = args.data.actionItems?.createMany?.data || [];
        createdActionTypes.push(actionItems.map((action: any) => action.type));
        return {
          id: `exec-${createdActionTypes.length}`,
          status: ExecutedRuleStatus.APPLYING,
          ruleId: args.data.rule?.connect?.id ?? null,
          threadId: args.data.threadId,
          messageId: args.data.messageId,
          actionItems: actionItems.map((action: any, index: number) => ({
            ...action,
            id: action.id || `action-${createdActionTypes.length}-${index}`,
            executedRuleId: `exec-${createdActionTypes.length}`,
          })),
        };
      },
    );

    await runRulesWithDefaults({
      message: getRunRulesMessage({
        headers: {
          from: "sender@example.com",
          to: "user@example.com",
          subject: "Lunch next week?",
          date: "Mon, 1 Jan 2026 12:00:00 +0000",
          "message-id": "<message-1>",
        },
      }),
      rules: [calendarRule, toReplyWithDraft],
    });

    expect(createdActionTypes).toEqual([
      [ActionType.LABEL],
      [ActionType.LABEL, ActionType.DRAFT_EMAIL],
    ]);
  });

  it("does not resolve conversation status for calendar invite preset matches", async () => {
    const calendarRule = createRule("calendar-rule", SystemType.CALENDAR, [
      getAction({
        id: "label-calendar",
        type: ActionType.LABEL,
        label: "Calendar",
        ruleId: "calendar-rule",
      }),
    ]);
    const toReplyWithDraft = createRule("to-reply-rule", SystemType.TO_REPLY, [
      getAction({
        id: "draft-to-reply",
        type: ActionType.DRAFT_EMAIL,
        content: null,
        ruleId: "to-reply-rule",
      }),
    ]);

    vi.mocked(findMatchingRules).mockResolvedValue({
      matches: [
        {
          rule: calendarRule,
          matchReasons: [
            { type: ConditionType.PRESET, systemType: SystemType.CALENDAR },
            { type: ConditionType.AI },
          ],
        },
      ],
      reasoning: "Calendar invite",
    });

    vi.mocked(getActionItemsWithAiArgs).mockImplementation(
      async ({ selectedRule }) =>
        selectedRule.actions.map((action) => ({
          ...action,
          type: action.type as ActionType,
        })),
    );

    prisma.executedRule.findFirst.mockResolvedValue(null);

    const createdActionTypes: ActionType[][] = [];
    (prisma.executedRule.create as any).mockImplementation(
      async (args: any) => {
        const actionItems = args.data.actionItems?.createMany?.data || [];
        createdActionTypes.push(actionItems.map((action: any) => action.type));
        return {
          id: `exec-${createdActionTypes.length}`,
          status: ExecutedRuleStatus.APPLYING,
          ruleId: args.data.rule?.connect?.id ?? null,
          threadId: args.data.threadId,
          messageId: args.data.messageId,
          actionItems: actionItems.map((action: any, index: number) => ({
            ...action,
            id: action.id || `action-${createdActionTypes.length}-${index}`,
            executedRuleId: `exec-${createdActionTypes.length}`,
          })),
        };
      },
    );

    await runRulesWithDefaults({
      message: getRunRulesMessage({
        headers: {
          from: "sender@example.com",
          to: "user@example.com",
          subject: "Calendar invite",
          date: "Mon, 1 Jan 2026 12:00:00 +0000",
          "message-id": "<message-1>",
        },
      }),
      rules: [calendarRule, toReplyWithDraft],
    });

    expect(determineConversationStatus).not.toHaveBeenCalled();
    expect(createdActionTypes).toEqual([[ActionType.LABEL]]);
  });

  it("executes only one DRAFT_EMAIL when custom rule and TO_REPLY both have drafts", async () => {
    const guestsRule = createRule("guests-rule", null, [
      getAction({
        id: "label-guest",
        type: ActionType.LABEL,
        label: "Guest Suggestion",
        ruleId: "guests-rule",
      }),
      getAction({
        id: "draft-guest",
        type: ActionType.DRAFT_EMAIL,
        content: "Hi {{name}}, Please submit via our form.",
        ruleId: "guests-rule",
      }),
    ]);

    const metaRule = createRule(CONVERSATION_TRACKING_META_RULE_ID, null, []);

    const toReplyWithDraft = createRule("to-reply-rule", SystemType.TO_REPLY, [
      getAction({
        id: "label-to-reply",
        type: ActionType.LABEL,
        label: "To Reply",
        ruleId: "to-reply-rule",
      }),
      getAction({
        id: "draft-to-reply",
        type: ActionType.DRAFT_EMAIL,
        content: null,
        ruleId: "to-reply-rule",
      }),
    ]);

    vi.mocked(findMatchingRules).mockResolvedValue({
      matches: [{ rule: guestsRule }, { rule: metaRule }],
      reasoning: "Both rules matched",
    });

    vi.mocked(determineConversationStatus).mockResolvedValue({
      rule: toReplyWithDraft,
      reason: "Email needs a reply",
    });

    vi.mocked(getActionItemsWithAiArgs).mockImplementation(
      async ({ selectedRule }) =>
        selectedRule.actions.map((a) => ({ ...a, type: a.type as ActionType })),
    );

    const executedDraftContents: (string | null)[] = [];
    vi.mocked(executeAct).mockImplementation(async ({ executedRule }) => {
      for (const action of executedRule.actionItems) {
        if (action.type === ActionType.DRAFT_EMAIL) {
          executedDraftContents.push(action.content);
        }
      }
    });

    prisma.executedRule.findFirst.mockResolvedValue(null);

    let createCallCount = 0;
    (prisma.executedRule.create as any).mockImplementation(
      async (args: any) => {
        const actionItems = args.data.actionItems?.createMany?.data || [];
        createCallCount++;
        return {
          id: `exec-${createCallCount}`,
          status: ExecutedRuleStatus.APPLYING,
          ruleId: args.data.rule?.connect?.id ?? null,
          threadId: args.data.threadId,
          messageId: args.data.messageId,
          actionItems: actionItems.map((a: any, idx: number) => ({
            ...a,
            id: a.id || `action-${createCallCount}-${idx}`,
            executedRuleId: `exec-${createCallCount}`,
          })),
        };
      },
    );

    const message = {
      ...getEmail(),
      threadId,
      snippet: "Test snippet",
      historyId: "12345",
      inline: [],
      headers: { "message-id": "msg-1" },
      attachments: [],
    } as any;

    await runRulesWithDefaults({
      message,
      rules: [guestsRule, toReplyWithDraft],
      modelType: "actionable",
    });

    expect(executedDraftContents).toHaveLength(1);
    expect(executedDraftContents[0]).toBe(
      "Hi {{name}}, Please submit via our form.",
    );
  });
});

describe("runRules cold email pattern learning", () => {
  const coldEmailRule = createRule("cold-email-rule", SystemType.COLD_EMAIL, [
    getAction({ id: "label-action-1", type: ActionType.LABEL }),
  ]);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(shouldLearnAiSenderPatterns).mockReturnValue(true);
    prisma.executedRule.findFirst.mockResolvedValue(null);
    vi.mocked(getActionItemsWithAiArgs).mockResolvedValue([]);
    vi.mocked(hasIncludePatternOnAnotherRule).mockResolvedValue(false);
    mockExecutedRuleCreate({ rule: coldEmailRule });
  });

  it("learns the sender when the classification was fresh", async () => {
    mockMatchingRules([
      { rule: coldEmailRule, matchReasons: [{ type: ConditionType.AI }] },
    ]);

    await runRulesWithDefaults({ rules: [coldEmailRule] });

    expect(saveLearnedPattern).toHaveBeenCalledWith(
      expect.objectContaining({ source: GroupItemSource.AI }),
    );
  });

  it("does not learn the sender when AI sender pattern learning is disabled", async () => {
    vi.mocked(shouldLearnAiSenderPatterns).mockReturnValue(false);
    mockMatchingRules([
      { rule: coldEmailRule, matchReasons: [{ type: ConditionType.AI }] },
    ]);

    await runRulesWithDefaults({ rules: [coldEmailRule] });

    expect(saveLearnedPattern).not.toHaveBeenCalled();
  });

  it("does not learn a sender another enabled rule already includes", async () => {
    vi.mocked(hasIncludePatternOnAnotherRule).mockResolvedValue(true);
    mockMatchingRules([
      { rule: coldEmailRule, matchReasons: [{ type: ConditionType.AI }] },
    ]);

    await runRulesWithDefaults({ rules: [coldEmailRule] });

    expect(saveLearnedPattern).not.toHaveBeenCalled();
  });

  it("still runs the rule's actions when the ownership lookup fails", async () => {
    vi.mocked(hasIncludePatternOnAnotherRule).mockRejectedValue(
      new Error("database unavailable"),
    );
    vi.mocked(getActionItemsWithAiArgs).mockResolvedValue(
      coldEmailRule.actions,
    );
    mockExecutedRuleCreate({
      rule: coldEmailRule,
      actionItems: coldEmailRule.actions,
    });
    vi.mocked(executeAct).mockResolvedValue(ExecutedRuleStatus.APPLIED);
    mockMatchingRules([
      { rule: coldEmailRule, matchReasons: [{ type: ConditionType.AI }] },
    ]);

    await runRulesWithDefaults({ rules: [coldEmailRule] });

    expect(executeAct).toHaveBeenCalled();
    expect(saveLearnedPattern).not.toHaveBeenCalled();
  });

  it("does not re-save a pattern that was itself the match", async () => {
    mockMatchingRules([
      {
        rule: coldEmailRule,
        matchReasons: [
          {
            type: ConditionType.LEARNED_PATTERN,
            group: { id: "group-1", name: "Cold Email" },
            groupItem: {
              id: "group-item-1",
              type: GroupItemType.FROM,
              value: "sender@example.com",
              exclude: false,
            },
          } as any,
        ],
      },
    ]);

    await runRulesWithDefaults({ rules: [coldEmailRule] });

    expect(saveLearnedPattern).not.toHaveBeenCalled();
  });
});

function mockMatchingRules(
  matches: {
    rule: RuleWithActions;
    matchReasons?: { type: ConditionType }[];
  }[],
  reasoning = "Matched draft rule",
) {
  vi.mocked(findMatchingRules).mockResolvedValue({
    matches,
    reasoning,
  } as any);
}

function mockExecutedRuleCreate({
  id = "exec-1",
  rule,
  status = ExecutedRuleStatus.APPLYING,
  actionItems = [],
}: {
  id?: string;
  rule: RuleWithActions;
  status?: ExecutedRuleStatus;
  actionItems?: Action[];
}) {
  return prisma.executedRule.create.mockResolvedValue({
    id,
    status,
    ruleId: rule.id,
    threadId,
    messageId: "message-1",
    actionItems,
  } as any);
}

function getCreatedActionItems(
  createSpy: ReturnType<typeof mockExecutedRuleCreate>,
) {
  return createSpy.mock.calls[0]?.[0]?.data?.actionItems?.createMany?.data;
}

function runRulesWithDefaults(
  overrides: Partial<Parameters<typeof runRules>[0]> & { modelType?: string },
) {
  return runRules({
    provider: {} as any,
    message: getRunRulesMessage(),
    rules: [],
    emailAccount: getEmailAccount(),
    isTest: false,
    modelType: "default",
    logger,
    ...overrides,
  } as Parameters<typeof runRules>[0]);
}

function getRunRulesMessage(
  overrides: Record<string, unknown> & {
    headers?: Record<string, string>;
  } = {},
) {
  const { headers, ...messageOverrides } = overrides;

  return {
    ...getEmail(),
    id: "message-1",
    threadId,
    snippet: "",
    historyId: "history-1",
    inline: [],
    attachments: [],
    headers: {
      from: "sender@example.com",
      to: "user@example.com",
      subject: "Subject",
      date: "Mon, 1 Jan 2026 12:00:00 +0000",
      "message-id": "<message-1>",
      ...headers,
    },
    ...messageOverrides,
  } as any;
}
