import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { saveLearnedPatterns } from "@/utils/rule/learned-patterns";
import { updateLearnedPatternsTool } from "./update-learned-patterns-tool";

vi.mock("@/utils/prisma");
vi.mock("@/utils/posthog", () => ({
  posthogCaptureEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/utils/rule/learned-patterns", () => ({
  saveLearnedPatterns: vi.fn(),
}));

const logger = createTestLogger();

describe("updateLearnedPatternsTool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("marks stale-read guidance as hidden from user display", async () => {
    const toolInstance = updateLearnedPatternsTool({
      email: "user@example.com",
      emailAccountId: "email-account-1",
      logger,
      getRuleReadState: () => null,
    });

    const result = await toolInstance.execute({
      ruleName: "VIP senders",
      learnedPatterns: [
        {
          include: {
            from: "vip@example.com",
          },
        },
      ],
    });

    expect(result).toEqual({
      success: false,
      error:
        "No rule was changed. Call getUserRulesAndSettings immediately before updating this rule.",
      toolErrorVisibility: "hidden",
    });
    expect(prisma.rule.findUnique).not.toHaveBeenCalled();
  });

  it("marks missing-rule retry guidance as hidden from user display", async () => {
    prisma.rule.findUnique.mockResolvedValueOnce(null);

    const toolInstance = updateLearnedPatternsTool({
      email: "user@example.com",
      emailAccountId: "email-account-1",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["VIP senders", "2026-04-12T10:00:00.000Z"],
        ]),
      }),
    });

    const result = await toolInstance.execute({
      ruleName: "VIP senders",
      learnedPatterns: [
        {
          exclude: {
            from: "sender@example.com",
          },
        },
      ],
    });

    expect(result).toEqual({
      success: false,
      error:
        "Rule not found. Try listing the rules again. The user may have made changes since you last checked.",
      toolErrorVisibility: "hidden",
    });
  });

  it("reports that saved patterns improve matching without guaranteeing it", async () => {
    prisma.rule.findUnique.mockResolvedValue({
      id: "rule-1",
      name: "VIP senders",
      updatedAt: new Date("2026-04-12T10:00:00.000Z"),
      organizationRuleId: null,
      emailAccount: {
        rulesRevision: 3,
      },
    } as never);
    vi.mocked(saveLearnedPatterns).mockResolvedValue({} as never);

    const toolInstance = updateLearnedPatternsTool({
      email: "user@example.com",
      emailAccountId: "email-account-1",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["VIP senders", "2026-04-12T10:00:00.000Z"],
        ]),
      }),
    });

    const result = await toolInstance.execute({
      ruleName: "VIP senders",
      learnedPatterns: [
        {
          include: {
            from: "vip@example.com",
          },
        },
      ],
    });

    expect(result).toEqual({
      success: true,
      ruleId: "rule-1",
      futureMatchGuaranteed: false,
      summary:
        "The learned patterns were saved. They are intended to improve future matching but do not guarantee that every future message will match or execute.",
    });
  });

  it("returns a hidden failure for empty learned patterns", async () => {
    prisma.rule.findUnique.mockResolvedValue({
      id: "rule-1",
      name: "VIP senders",
      updatedAt: new Date("2026-04-12T10:00:00.000Z"),
      organizationRuleId: null,
      emailAccount: {
        rulesRevision: 3,
      },
    } as never);

    const toolInstance = updateLearnedPatternsTool({
      email: "user@example.com",
      emailAccountId: "email-account-1",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["VIP senders", "2026-04-12T10:00:00.000Z"],
        ]),
      }),
    });

    const result = await toolInstance.execute({
      ruleName: "VIP senders",
      learnedPatterns: [{ include: null, exclude: null }],
    });

    expect(saveLearnedPatterns).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      error:
        "No learned patterns were saved because no sender or subject pattern was provided.",
      toolErrorVisibility: "hidden",
    });
  });

  it("returns a failure when saving learned patterns fails", async () => {
    prisma.rule.findUnique
      .mockResolvedValueOnce({
        id: "rule-1",
        name: "VIP senders",
        updatedAt: new Date("2026-04-12T10:00:00.000Z"),
        emailAccount: {
          rulesRevision: 3,
        },
      } as any)
      .mockResolvedValueOnce({
        id: "rule-1",
        name: "VIP senders",
        updatedAt: new Date("2026-04-12T10:00:00.000Z"),
        emailAccount: {
          rulesRevision: 3,
        },
      } as any);

    vi.mocked(saveLearnedPatterns).mockResolvedValue({
      error: "Failed to update learned patterns",
    });

    const toolInstance = updateLearnedPatternsTool({
      email: "user@example.com",
      emailAccountId: "email-account-1",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["VIP senders", "2026-04-12T10:00:00.000Z"],
        ]),
      }),
    });

    const result = await toolInstance.execute({
      ruleName: "VIP senders",
      learnedPatterns: [
        {
          include: {
            from: "vip@example.com",
          },
        },
      ],
    });

    expect(result).toEqual({
      success: false,
      error: "Failed to update learned patterns",
    });
  });

  it.each([
    "user@example.com",
    "USER@EXAMPLE.COM",
    "Jane User <user@example.com>",
    "vendor@acme.com, user@example.com",
    "vendor@acme.com | user@example.com",
  ])("blocks adding the account's own email (%s) as an INCLUDE sender pattern", async (fromPattern) => {
    prisma.rule.findUnique.mockResolvedValue({
      id: "rule-1",
      name: "VIP senders",
      updatedAt: new Date("2026-04-12T10:00:00.000Z"),
      organizationRuleId: null,
      emailAccount: {
        rulesRevision: 3,
      },
    } as never);

    const toolInstance = updateLearnedPatternsTool({
      email: "user@example.com",
      emailAccountId: "email-account-1",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["VIP senders", "2026-04-12T10:00:00.000Z"],
        ]),
      }),
    });

    const result = await toolInstance.execute({
      ruleName: "VIP senders",
      learnedPatterns: [
        {
          include: {
            from: fromPattern,
          },
        },
      ],
    });

    expect(saveLearnedPatterns).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      error: expect.stringContaining("own email address (user@example.com)"),
      toolErrorVisibility: "hidden",
    });
  });

  it("still allows excluding the account's own email or including its domain", async () => {
    prisma.rule.findUnique.mockResolvedValue({
      id: "rule-1",
      name: "Team mail",
      updatedAt: new Date("2026-04-12T10:00:00.000Z"),
      organizationRuleId: null,
      emailAccount: {
        rulesRevision: 3,
      },
    } as never);
    vi.mocked(saveLearnedPatterns).mockResolvedValue({ success: true });

    const toolInstance = updateLearnedPatternsTool({
      email: "user@example.com",
      emailAccountId: "email-account-1",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["Team mail", "2026-04-12T10:00:00.000Z"],
        ]),
      }),
    });

    const result = await toolInstance.execute({
      ruleName: "Team mail",
      learnedPatterns: [
        {
          include: { from: "@example.com" },
          exclude: { from: "user@example.com" },
        },
        {
          include: {
            from: '"user@example.com, Billing" <billing@vendor.com>',
          },
        },
      ],
    });

    expect(saveLearnedPatterns).toHaveBeenCalledWith(
      expect.objectContaining({
        patterns: [
          { type: "FROM", value: "@example.com", exclude: false },
          { type: "FROM", value: "user@example.com", exclude: true },
          {
            type: "FROM",
            value: '"user@example.com, Billing" <billing@vendor.com>',
            exclude: false,
          },
        ],
      }),
    );
    expect(result).toMatchObject({ success: true, ruleId: "rule-1" });
  });

  it("blocks own email even when local part is a split keyword like or@example.com", async () => {
    prisma.rule.findUnique.mockResolvedValue({
      id: "rule-1",
      name: "VIP senders",
      updatedAt: new Date("2026-04-12T10:00:00.000Z"),
      organizationRuleId: null,
      emailAccount: {
        rulesRevision: 3,
      },
    } as never);

    const toolInstance = updateLearnedPatternsTool({
      email: "or@example.com",
      emailAccountId: "email-account-1",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["VIP senders", "2026-04-12T10:00:00.000Z"],
        ]),
      }),
    });

    const result = await toolInstance.execute({
      ruleName: "VIP senders",
      learnedPatterns: [{ include: { from: "or@example.com" } }],
    });

    expect(saveLearnedPatterns).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      error: expect.stringContaining("own email address (or@example.com)"),
      toolErrorVisibility: "hidden",
    });
  });

  it("rejects whitespace-only learned patterns before calling saveLearnedPatterns", async () => {
    prisma.rule.findUnique.mockResolvedValue({
      id: "rule-1",
      name: "VIP senders",
      updatedAt: new Date("2026-04-12T10:00:00.000Z"),
      organizationRuleId: null,
      emailAccount: {
        rulesRevision: 3,
      },
    } as never);

    const toolInstance = updateLearnedPatternsTool({
      email: "user@example.com",
      emailAccountId: "email-account-1",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["VIP senders", "2026-04-12T10:00:00.000Z"],
        ]),
      }),
    });

    const result = await toolInstance.execute({
      ruleName: "VIP senders",
      learnedPatterns: [{ include: { from: "   " } }],
    });

    expect(saveLearnedPatterns).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      error:
        "No learned patterns were saved because no sender or subject pattern was provided.",
      toolErrorVisibility: "hidden",
    });
  });

  it("does not advance ruleReadState if another rule changed externally during the write", async () => {
    const initialUpdatedAt = new Date("2026-04-12T10:00:00.000Z");
    const externallyUpdatedAt = new Date("2026-04-12T10:02:00.000Z");
    prisma.rule.findUnique.mockResolvedValue({
      id: "rule-1",
      name: "VIP senders",
      updatedAt: initialUpdatedAt,
      organizationRuleId: null,
      emailAccount: {
        rulesRevision: 3,
      },
    } as never);
    prisma.emailAccount.findUnique.mockResolvedValue({
      about: null,
      rulesRevision: 5,
      rules: [
        {
          name: "VIP senders",
          instructions: "VIPs",
          updatedAt: initialUpdatedAt,
          from: null,
          to: null,
          subject: null,
          conditionalOperator: "AND",
          enabled: true,
          runOnThreads: true,
          actions: [],
        },
        {
          name: "Billing",
          instructions: "Invoices",
          updatedAt: externallyUpdatedAt,
          from: null,
          to: null,
          subject: null,
          conditionalOperator: "AND",
          enabled: true,
          runOnThreads: true,
          actions: [],
        },
      ],
      messagingChannels: [],
    } as never);
    vi.mocked(saveLearnedPatterns).mockResolvedValue({ success: true });

    const setRuleReadState = vi.fn();
    const onRulesStateExposed = vi.fn();

    const toolInstance = updateLearnedPatternsTool({
      email: "user@example.com",
      emailAccountId: "email-account-1",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["VIP senders", initialUpdatedAt.toISOString()],
          ["Billing", initialUpdatedAt.toISOString()],
        ]),
      }),
      setRuleReadState,
      onRulesStateExposed,
    });

    const result = await toolInstance.execute({
      ruleName: "VIP senders",
      learnedPatterns: [{ include: { from: "vip@vendor.com" } }],
    });

    expect(result).toMatchObject({ success: true });
    expect(setRuleReadState).not.toHaveBeenCalled();
    expect(onRulesStateExposed).not.toHaveBeenCalled();
  });

  it("refreshes ruleReadState after saving learned patterns", async () => {
    const initialUpdatedAt = new Date("2026-04-12T10:00:00.000Z");
    const refreshedUpdatedAt = new Date("2026-04-12T10:01:00.000Z");
    prisma.rule.findUnique.mockResolvedValue({
      id: "rule-1",
      name: "VIP senders",
      updatedAt: initialUpdatedAt,
      organizationRuleId: null,
      emailAccount: {
        rulesRevision: 3,
      },
    } as never);
    prisma.emailAccount.findUnique.mockResolvedValue({
      about: null,
      rulesRevision: 4,
      rules: [
        {
          name: "VIP senders",
          instructions: "VIPs",
          updatedAt: refreshedUpdatedAt,
          from: null,
          to: null,
          subject: null,
          conditionalOperator: "AND",
          enabled: true,
          runOnThreads: true,
          actions: [],
        },
      ],
      messagingChannels: [],
    } as never);
    vi.mocked(saveLearnedPatterns).mockResolvedValue({ success: true });

    const setRuleReadState = vi.fn();
    const onRulesStateExposed = vi.fn();

    const toolInstance = updateLearnedPatternsTool({
      email: "user@example.com",
      emailAccountId: "email-account-1",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["VIP senders", initialUpdatedAt.toISOString()],
        ]),
      }),
      setRuleReadState,
      onRulesStateExposed,
    });

    const result = await toolInstance.execute({
      ruleName: "VIP senders",
      learnedPatterns: [{ include: { from: "vip@vendor.com" } }],
    });

    expect(result).toMatchObject({ success: true });
    expect(onRulesStateExposed).toHaveBeenCalledWith(4);
    expect(setRuleReadState).toHaveBeenCalledWith(
      expect.objectContaining({
        rulesRevision: 4,
        ruleUpdatedAtByName: new Map([
          ["VIP senders", refreshedUpdatedAt.toISOString()],
        ]),
      }),
    );
  });
});
