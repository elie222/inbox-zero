import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActionType,
  GroupItemType,
  SystemType,
} from "@/generated/prisma/enums";
import { Prisma } from "@/generated/prisma/client";
import { createTestLogger } from "@/__tests__/helpers";
import { createRuleTool } from "./tools/rules/create-rule-tool";
import { updateRuleTool } from "./tools/rules/update-rule-tool";
import { deleteRuleTool } from "./tools/rules/delete-rule-tool";
import { updateLearnedPatternsTool } from "./tools/rules/update-learned-patterns-tool";
import { createRuleOperationSerializer } from "./tools/rules/shared";

const {
  mockCreateRule,
  mockActionsNeedChatRiskConfirmation,
  mockPartialUpdateRule,
  mockPrisma,
  mockSaveLearnedPatterns,
  mockSetRuleEnabled,
  mockSetRuleRunOnThreads,
  mockUpdateRuleActions,
} = vi.hoisted(() => ({
  mockCreateRule: vi.fn(),
  mockActionsNeedChatRiskConfirmation: vi.fn(),
  mockPartialUpdateRule: vi.fn(),
  mockSaveLearnedPatterns: vi.fn(),
  mockSetRuleEnabled: vi.fn(),
  mockSetRuleRunOnThreads: vi.fn(),
  mockUpdateRuleActions: vi.fn(),
  mockPrisma: {
    emailAccount: {
      findUnique: vi.fn(),
    },
    rule: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
    },
  },
}));

vi.mock("@/utils/prisma", () => ({
  default: mockPrisma,
}));

vi.mock("@/utils/rule/learned-patterns", () => ({
  saveLearnedPatterns: mockSaveLearnedPatterns,
}));

vi.mock("@/utils/rule/rule", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/rule/rule")>();

  return {
    ...actual,
    createRule: mockCreateRule,
    actionsNeedChatRiskConfirmation: mockActionsNeedChatRiskConfirmation,
    partialUpdateRule: mockPartialUpdateRule,
    setRuleEnabled: mockSetRuleEnabled,
    setRuleRunOnThreads: mockSetRuleRunOnThreads,
    updateRuleActions: mockUpdateRuleActions,
  };
});

const logger = createTestLogger();

const defaultActions = [
  {
    type: ActionType.LABEL,
    fields: { label: "Action" },
    delayInMinutes: null,
  },
];

describe("createRuleTool overlap guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockActionsNeedChatRiskConfirmation.mockReturnValue({
      needsConfirmation: false,
      riskMessages: [],
    });
    mockCreateRule.mockResolvedValue({ id: "new-rule-id" });
    mockAssistantRuleSnapshot([
      {
        name: "Urgent Action Mail",
        instructions: "Only urgent requests from this sender domain.",
        from: "@company.example",
      },
      {
        name: "Vendor Billing",
        instructions: "Updated billing instructions.",
        from: "billing@vendor.example",
        subject: "invoice",
        conditionalOperator: "AND",
      },
    ]);
    mockPrisma.rule.findMany.mockResolvedValue([
      {
        name: "Team Mail",
        instructions: null,
        from: "@company.example",
        to: null,
        subject: null,
        group: {
          items: [
            {
              value: "store@company.example",
              exclude: true,
              type: GroupItemType.FROM,
            },
          ],
        },
      },
    ]);
  });

  it.each([
    "google",
    "microsoft",
  ])("preserves requested archive delays for %s", async (provider) => {
    const result = await createRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      provider,
      logger,
    }).execute({
      name: "Archive invoices tomorrow",
      condition: {
        aiInstructions: "Invoices",
        static: null,
        conditionalOperator: null,
      },
      actions: [
        { type: ActionType.ARCHIVE, fields: null, delayInMinutes: 1440 },
      ],
    });
    expect(result.success).toBe(true);
    expect(mockCreateRule).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({
          actions: [expect.objectContaining({ delayInMinutes: 1440 })],
        }),
      }),
    );
  });

  it("waits for confirmation instead of creating a risky rule", async () => {
    mockActionsNeedChatRiskConfirmation.mockReturnValue({
      needsConfirmation: true,
      riskMessages: ["Review the generated recipients and content"],
    });
    const result = await createRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      provider: "google",
      logger,
    }).execute({
      name: "Forward invoices",
      condition: {
        aiInstructions: "Invoices",
        static: null,
        conditionalOperator: null,
      },
      actions: [
        {
          type: ActionType.FORWARD,
          fields: { to: "{{invoice destination}}" },
          delayInMinutes: null,
        },
      ],
    });
    expect(result).toMatchObject({
      requiresConfirmation: true,
      confirmationState: "pending",
    });
    expect(mockCreateRule).not.toHaveBeenCalled();
  });

  it("blocks overlapping sender-only rules", async () => {
    const result = await createRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      provider: "google",
      logger,
    }).execute({
      name: "Action Mail",
      condition: {
        aiInstructions: null,
        static: { from: "@company.example" },
        conditionalOperator: null,
      },
      actions: defaultActions,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('overlaps the existing "Team Mail"');
    expect(mockCreateRule).not.toHaveBeenCalled();
  });

  it("allows sender rules narrowed by semantic instructions", async () => {
    const result = await createRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      provider: "google",
      logger,
    }).execute({
      name: "Urgent Action Mail",
      condition: {
        aiInstructions: "Only urgent requests from this sender domain.",
        static: { from: "@company.example" },
        conditionalOperator: null,
      },
      actions: defaultActions,
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        ruleId: "new-rule-id",
        currentRule: expect.objectContaining({
          name: "Urgent Action Mail",
        }),
      }),
    );
    expect(mockCreateRule).toHaveBeenCalledOnce();
  });

  it("explains a duplicate rule name instead of a generic failure", async () => {
    mockCreateRule.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "test",
        meta: { target: ["name", "emailAccountId"] },
      }),
    );

    const result = await createRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      provider: "google",
      logger,
    }).execute({
      name: "Receipts",
      condition: {
        aiInstructions: "Receipts and order confirmations",
        static: null,
        conditionalOperator: null,
      },
      actions: defaultActions,
    });

    expect(result).toEqual({
      success: false,
      error: expect.stringContaining('A rule named "Receipts" already exists'),
    });
  });
});

describe("updateRuleTool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPartialUpdateRule.mockResolvedValue({ id: "rule-id" });
    mockAssistantRuleSnapshot([
      {
        name: "Vendor Billing",
        instructions: "Updated billing instructions.",
        from: "billing@vendor.example",
        subject: "invoice",
        conditionalOperator: "AND",
      },
    ]);
    mockPrisma.rule.findUnique.mockResolvedValue({
      id: "rule-id",
      name: "Vendor Billing",
      enabled: true,
      updatedAt: new Date("2026-04-27T00:00:00.000Z"),
      emailAccount: { rulesRevision: 3 },
      instructions: "Billing notices.",
      from: "billing@vendor.example",
      to: null,
      subject: "invoice",
      conditionalOperator: "AND",
      actions: [],
    });
  });

  it("preserves omitted static fields when patching one static condition", async () => {
    const result = await updateRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      provider: "google",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["Vendor Billing", "2026-04-27T00:00:00.000Z"],
        ]),
      }),
    }).execute({
      ruleName: "Vendor Billing",
      updates: {
        condition: {
          conditionalOperator: null,
          static: {
            subject: null,
          },
        },
      },
    });

    expect(result.success).toBe(true);
    expect(result.currentRule).toEqual(
      expect.objectContaining({
        name: "Vendor Billing",
        conditions: expect.objectContaining({
          aiInstructions: "Updated billing instructions.",
        }),
      }),
    );
    expect(mockPartialUpdateRule).toHaveBeenCalledWith({
      ruleId: "rule-id",
      emailAccountId: "email-account-id",
      data: {
        subject: null,
      },
    });
  });

  it("strips copied rule fields from status-only updates before writing", async () => {
    const result = await updateRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      provider: "google",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["Vendor Billing", "2026-04-27T00:00:00.000Z"],
        ]),
      }),
    }).execute({
      ruleName: "Vendor Billing",
      updates: {
        name: "Vendor Billing",
        enabled: false,
        condition: {
          aiInstructions: "Billing notices.",
          clearAiInstructions: true,
          static: {
            from: "billing@vendor.example",
            subject: "invoice",
          },
          conditionalOperator: "AND",
        },
        actions: [],
      },
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        updatedEnabled: false,
        updatedName: "Vendor Billing",
        updatedConditions: undefined,
        updatedActions: undefined,
      }),
    );
    expect(mockPartialUpdateRule).not.toHaveBeenCalled();
    expect(mockUpdateRuleActions).not.toHaveBeenCalled();
    expect(mockSetRuleEnabled).toHaveBeenCalledWith({
      ruleId: "rule-id",
      emailAccountId: "email-account-id",
      enabled: false,
    });
  });

  it("returns alreadyApplied without writing when all requested fields match the rule", async () => {
    mockPrisma.rule.findUnique.mockResolvedValue(
      vendorBillingRuleWithActions(),
    );

    const result = await updateRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      provider: "google",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["Vendor Billing", "2026-04-27T00:00:00.000Z"],
        ]),
      }),
    }).execute({
      ruleName: "Vendor Billing",
      updates: {
        name: "Vendor Billing",
        condition: {
          aiInstructions: "Billing notices.",
          static: {
            from: "billing@vendor.example",
            subject: "invoice",
          },
          conditionalOperator: "AND",
        },
        actions: vendorBillingActionsInput(),
      },
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        alreadyApplied: true,
        currentRule: expect.objectContaining({
          name: "Vendor Billing",
        }),
      }),
    );
    expect(mockPartialUpdateRule).not.toHaveBeenCalled();
    expect(mockUpdateRuleActions).not.toHaveBeenCalled();
    expect(mockSetRuleEnabled).not.toHaveBeenCalled();
  });

  it("strips copied actions while applying a real condition change", async () => {
    mockPrisma.rule.findUnique.mockResolvedValue(
      vendorBillingRuleWithActions(),
    );

    const result = await updateRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      provider: "google",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["Vendor Billing", "2026-04-27T00:00:00.000Z"],
        ]),
      }),
    }).execute({
      ruleName: "Vendor Billing",
      updates: {
        condition: {
          aiInstructions: "Billing notices that need finance review.",
        },
        actions: vendorBillingActionsInput(),
      },
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        updatedConditions: {
          aiInstructions: "Billing notices that need finance review.",
        },
        updatedActions: undefined,
      }),
    );
    expect(result.alreadyApplied).toBeUndefined();
    expect(mockPartialUpdateRule).toHaveBeenCalledWith({
      ruleId: "rule-id",
      emailAccountId: "email-account-id",
      data: {
        instructions: "Billing notices that need finance review.",
      },
    });
    expect(mockUpdateRuleActions).not.toHaveBeenCalled();
  });

  it("applies static condition changes when copied instructions are included", async () => {
    mockPrisma.rule.findUnique.mockResolvedValue(
      vendorBillingRuleWithActions(),
    );

    const result = await updateRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      provider: "google",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["Vendor Billing", "2026-04-27T00:00:00.000Z"],
        ]),
      }),
    }).execute({
      ruleName: "Vendor Billing",
      updates: {
        condition: {
          aiInstructions: "Billing notices.",
          static: {
            from: "accounts@vendor.example",
            subject: "invoice",
          },
          conditionalOperator: "AND",
        },
      },
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        updatedConditions: {
          aiInstructions: "Billing notices.",
          static: {
            from: "accounts@vendor.example",
            subject: "invoice",
          },
          conditionalOperator: "AND",
        },
      }),
    );
    expect(result.alreadyApplied).toBeUndefined();
    expect(mockPartialUpdateRule).toHaveBeenCalledWith({
      ruleId: "rule-id",
      emailAccountId: "email-account-id",
      data: {
        instructions: "Billing notices.",
        from: "accounts@vendor.example",
        subject: "invoice",
        conditionalOperator: "AND",
      },
    });
  });

  it("blocks updates after deletion is pending for the same rule", async () => {
    const result = await updateRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      provider: "google",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["Vendor Billing", "2026-04-27T00:00:00.000Z"],
        ]),
      }),
      hasPendingRuleDeletion: (ruleName) => ruleName === "Vendor Billing",
    }).execute({
      ruleName: "Vendor Billing",
      updates: {
        enabled: false,
      },
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Deletion is already pending");
    expect(mockSetRuleEnabled).not.toHaveBeenCalled();
  });

  it("keeps replacement AI instructions when clear flag is also present", async () => {
    const result = await updateRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      provider: "google",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["Vendor Billing", "2026-04-27T00:00:00.000Z"],
        ]),
      }),
    }).execute({
      ruleName: "Vendor Billing",
      updates: {
        condition: {
          aiInstructions: "Updated billing instructions.",
          clearAiInstructions: true,
        },
      },
    });

    expect(result.success).toBe(true);
    expect(mockPartialUpdateRule).toHaveBeenCalledWith({
      ruleId: "rule-id",
      emailAccountId: "email-account-id",
      data: {
        instructions: "Updated billing instructions.",
      },
    });
  });

  it("serializes concurrent updates before reading each rule revision", async () => {
    const ruleStates = new Map([
      [
        "Marketing",
        {
          id: "marketing-rule-id",
          enabled: true,
          updatedAt: new Date("2026-04-27T00:00:00.000Z"),
        },
      ],
      [
        "Newsletter",
        {
          id: "newsletter-rule-id",
          enabled: true,
          updatedAt: new Date("2026-04-27T00:00:00.000Z"),
        },
      ],
    ]);
    let rulesRevision = 3;
    let releaseFirstWrite!: () => void;
    let markFirstWriteStarted!: () => void;
    const firstWriteCanFinish = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    const firstWriteStarted = new Promise<void>((resolve) => {
      markFirstWriteStarted = resolve;
    });
    let ruleReadState = {
      readAt: Date.now(),
      rulesRevision,
      ruleUpdatedAtByName: new Map(
        [...ruleStates].map(([name, rule]) => [
          name,
          rule.updatedAt.toISOString(),
        ]),
      ),
    };

    mockPrisma.rule.findUnique.mockImplementation(async ({ where }) => {
      const ruleName = where.name_emailAccountId.name;
      const rule = ruleStates.get(ruleName);
      if (!rule) return null;

      return {
        ...rule,
        name: ruleName,
        emailAccount: { rulesRevision },
        organizationRuleId: null,
        instructions: null,
        from: null,
        to: null,
        subject: null,
        conditionalOperator: "AND",
        actions: [],
      };
    });
    mockPrisma.emailAccount.findUnique.mockImplementation(async () => ({
      about: null,
      rulesRevision,
      rules: [...ruleStates].map(([name, rule]) => ({
        name,
        instructions: null,
        updatedAt: rule.updatedAt,
        from: null,
        to: null,
        subject: null,
        conditionalOperator: "AND",
        enabled: rule.enabled,
        runOnThreads: true,
        actions: [],
      })),
      messagingChannels: [],
    }));
    mockSetRuleEnabled.mockImplementation(
      async ({ ruleId, enabled }: { ruleId: string; enabled: boolean }) => {
        if (ruleId === "marketing-rule-id") {
          markFirstWriteStarted();
          await firstWriteCanFinish;
        }

        const rule = [...ruleStates.values()].find(
          (candidate) => candidate.id === ruleId,
        );
        if (rule) {
          rulesRevision += 1;
          rule.enabled = enabled;
          rule.updatedAt = new Date(rule.updatedAt.getTime() + 60_000);
        }

        return { id: ruleId };
      },
    );

    const tool = updateRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      provider: "google",
      logger,
      getRuleReadState: () => ruleReadState,
      setRuleReadState: (state) => {
        ruleReadState = state;
      },
    });
    const marketingUpdate = tool.execute({
      ruleName: "Marketing",
      updates: { enabled: false },
    });
    const newsletterUpdate = tool.execute({
      ruleName: "Newsletter",
      updates: { enabled: false },
    });

    await firstWriteStarted;
    expect(mockPrisma.rule.findUnique).toHaveBeenCalledTimes(1);

    releaseFirstWrite();
    const results = await Promise.all([marketingUpdate, newsletterUpdate]);

    expect(results.every((result) => result.success)).toBe(true);
    expect(
      mockSetRuleEnabled.mock.calls.map(([input]) => input.ruleId),
    ).toEqual(["marketing-rule-id", "newsletter-rule-id"]);
    expect(rulesRevision).toBe(5);
  });

  it("serializes concurrent updateRule and updateLearnedPatterns without false stale-revision errors", async () => {
    const ruleStates = new Map([
      [
        "Marketing",
        {
          id: "marketing-rule-id",
          enabled: true,
          updatedAt: new Date("2026-04-27T00:00:00.000Z"),
        },
      ],
      [
        "Newsletter",
        {
          id: "newsletter-rule-id",
          enabled: true,
          updatedAt: new Date("2026-04-27T00:00:00.000Z"),
        },
      ],
    ]);
    let rulesRevision = 3;
    let releaseFirstWrite!: () => void;
    let markFirstWriteStarted!: () => void;
    const firstWriteCanFinish = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    const firstWriteStarted = new Promise<void>((resolve) => {
      markFirstWriteStarted = resolve;
    });
    let ruleReadState = {
      readAt: Date.now(),
      rulesRevision,
      ruleUpdatedAtByName: new Map(
        [...ruleStates].map(([name, rule]) => [
          name,
          rule.updatedAt.toISOString(),
        ]),
      ),
    };

    mockPrisma.rule.findUnique.mockImplementation(async ({ where }) => {
      const ruleName = where.name_emailAccountId.name;
      const rule = ruleStates.get(ruleName);
      if (!rule) return null;

      return {
        ...rule,
        name: ruleName,
        emailAccount: { rulesRevision },
        organizationRuleId: null,
        instructions: null,
        from: null,
        to: null,
        subject: null,
        conditionalOperator: "AND",
        actions: [],
      };
    });
    mockPrisma.emailAccount.findUnique.mockImplementation(async () => ({
      about: null,
      rulesRevision,
      rules: [...ruleStates].map(([name, rule]) => ({
        name,
        instructions: null,
        updatedAt: rule.updatedAt,
        from: null,
        to: null,
        subject: null,
        conditionalOperator: "AND",
        enabled: rule.enabled,
        runOnThreads: true,
        actions: [],
      })),
      messagingChannels: [],
    }));
    mockSetRuleEnabled.mockImplementation(
      async ({ ruleId, enabled }: { ruleId: string; enabled: boolean }) => {
        markFirstWriteStarted();
        await firstWriteCanFinish;

        const rule = [...ruleStates.values()].find(
          (candidate) => candidate.id === ruleId,
        );
        if (rule) {
          rulesRevision += 1;
          rule.enabled = enabled;
          rule.updatedAt = new Date(rule.updatedAt.getTime() + 60_000);
        }

        return { id: ruleId };
      },
    );
    mockSaveLearnedPatterns.mockImplementation(async ({ ruleName }) => {
      const rule = ruleStates.get(ruleName);
      if (rule) {
        rulesRevision += 1;
        rule.updatedAt = new Date(rule.updatedAt.getTime() + 60_000);
      }
      return { success: true };
    });

    const runSerializedRuleOperation = createRuleOperationSerializer();
    const sharedOptions = {
      email: "user@example.com",
      emailAccountId: "email-account-id",
      logger,
      getRuleReadState: () => ruleReadState,
      setRuleReadState: (state: typeof ruleReadState) => {
        ruleReadState = state;
      },
      runSerializedRuleOperation,
    };

    const updateTool = updateRuleTool({
      ...sharedOptions,
      provider: "google",
    });
    const learnedPatternsTool = updateLearnedPatternsTool(sharedOptions);

    const updatePromise = updateTool.execute({
      ruleName: "Marketing",
      updates: { enabled: false },
    });
    const learnedPatternsPromise = learnedPatternsTool.execute({
      ruleName: "Newsletter",
      learnedPatterns: [{ include: { from: "news@vendor.com" } }],
    });

    await firstWriteStarted;
    expect(mockPrisma.rule.findUnique).toHaveBeenCalledTimes(1);

    releaseFirstWrite();
    const [updateResult, learnedResult] = await Promise.all([
      updatePromise,
      learnedPatternsPromise,
    ]);

    expect(updateResult.success).toBe(true);
    expect(learnedResult.success).toBe(true);
    expect(ruleReadState.rulesRevision).toBe(5);
  });

  it("still rejects genuine external edits made before serialized rule writes", async () => {
    const ruleUpdatedAt = new Date("2026-04-27T00:00:00.000Z");
    mockPrisma.rule.findUnique.mockResolvedValue({
      id: "rule-id",
      name: "Vendor Billing",
      enabled: true,
      updatedAt: ruleUpdatedAt,
      organizationRuleId: null,
      instructions: null,
      from: null,
      to: null,
      subject: null,
      conditionalOperator: "AND",
      actions: [],
      emailAccount: { rulesRevision: 4 },
    });

    const runSerializedRuleOperation = createRuleOperationSerializer();
    const sharedOptions = {
      email: "user@example.com",
      emailAccountId: "email-account-id",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["Vendor Billing", ruleUpdatedAt.toISOString()],
        ]),
      }),
      runSerializedRuleOperation,
    };

    const [updateResult, learnedResult] = await Promise.all([
      updateRuleTool({ ...sharedOptions, provider: "google" }).execute({
        ruleName: "Vendor Billing",
        updates: { enabled: false },
      }),
      updateLearnedPatternsTool(sharedOptions).execute({
        ruleName: "Vendor Billing",
        learnedPatterns: [{ include: { from: "billing@vendor.com" } }],
      }),
    ]);

    expect(updateResult.success).toBe(false);
    expect(updateResult.error).toContain(
      "Rule state changed since the last read",
    );
    expect(learnedResult.success).toBe(false);
    expect(learnedResult.error).toContain(
      "Rule state changed since the last read",
    );
    expect(mockSetRuleEnabled).not.toHaveBeenCalled();
    expect(mockSaveLearnedPatterns).not.toHaveBeenCalled();
  });

  it("allows updateRule during a long turn (>2m since read) when DB revision is unchanged, but rejects past the 15m window", async () => {
    const ruleUpdatedAt = new Date("2026-04-27T00:00:00.000Z");
    mockPrisma.rule.findUnique.mockResolvedValue({
      id: "rule-id",
      name: "Newsletter",
      enabled: true,
      updatedAt: ruleUpdatedAt,
      organizationRuleId: null,
      instructions: "Match newsletters",
      from: null,
      to: null,
      subject: null,
      conditionalOperator: "AND",
      actions: [],
      emailAccount: { rulesRevision: 3 },
    });
    mockPrisma.emailAccount.findUnique.mockResolvedValue({
      about: "",
      rulesRevision: 4,
      rules: [
        {
          name: "Newsletter",
          instructions: "Match newsletters",
          updatedAt: new Date("2026-04-27T00:01:00.000Z"),
          from: null,
          to: null,
          subject: null,
          conditionalOperator: "AND",
          enabled: false,
          runOnThreads: true,
          actions: [],
        },
      ],
      messagingChannels: [],
    });

    const fiveMinutesAgo = Date.now() - 5 * 60 * 1000;
    const validResult = await updateRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      provider: "google",
      logger,
      getRuleReadState: () => ({
        readAt: fiveMinutesAgo,
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["Newsletter", ruleUpdatedAt.toISOString()],
        ]),
      }),
    }).execute({
      ruleName: "Newsletter",
      updates: { enabled: false },
    });

    expect(validResult.success).toBe(true);

    const sixteenMinutesAgo = Date.now() - 16 * 60 * 1000;
    const expiredResult = await updateRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      provider: "google",
      logger,
      getRuleReadState: () => ({
        readAt: sixteenMinutesAgo,
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["Newsletter", ruleUpdatedAt.toISOString()],
        ]),
      }),
    }).execute({
      ruleName: "Newsletter",
      updates: { enabled: false },
    });

    expect(expiredResult.success).toBe(false);
    expect(expiredResult.error).toContain("Rules may be stale");
  });

  it("updates runOnThreads via setRuleRunOnThreads", async () => {
    const ruleUpdatedAt = new Date("2026-04-27T00:00:00.000Z");
    mockPrisma.rule.findUnique.mockResolvedValue({
      id: "rule-cold",
      name: "Cold Email",
      enabled: true,
      runOnThreads: false,
      updatedAt: ruleUpdatedAt,
      organizationRuleId: null,
      instructions: "Match cold outreach",
      from: null,
      to: null,
      subject: null,
      conditionalOperator: "AND",
      actions: [],
      emailAccount: { rulesRevision: 5 },
    });
    mockSetRuleRunOnThreads.mockResolvedValue({ id: "rule-cold" });
    mockPrisma.emailAccount.findUnique.mockResolvedValue({
      about: "",
      rulesRevision: 6,
      rules: [
        {
          name: "Cold Email",
          instructions: "Match cold outreach",
          updatedAt: new Date("2026-04-27T00:01:00.000Z"),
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
    });

    const result = await updateRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      provider: "google",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 5,
        ruleUpdatedAtByName: new Map([
          ["Cold Email", ruleUpdatedAt.toISOString()],
        ]),
      }),
    }).execute({
      ruleName: "Cold Email",
      updates: { runOnThreads: true },
    });

    expect(mockSetRuleRunOnThreads).toHaveBeenCalledWith({
      ruleId: "rule-cold",
      emailAccountId: "email-account-id",
      runOnThreads: true,
    });
    expect(result).toMatchObject({
      success: true,
      originalRunOnThreads: false,
      updatedRunOnThreads: true,
    });
  });
});

describe("deleteRuleTool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSetRuleEnabled.mockResolvedValue({ id: "rule-id", enabled: false });
    mockPrisma.rule.findUnique.mockResolvedValue({
      id: "rule-id",
      name: "Team Mail",
      enabled: true,
      systemType: null,
      updatedAt: new Date("2026-04-27T00:00:00.000Z"),
      emailAccount: { rulesRevision: 3 },
    });
  });

  it("returns a pending confirmation for deleting a custom rule", async () => {
    const result = await deleteRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["Team Mail", "2026-04-27T00:00:00.000Z"],
        ]),
      }),
    }).execute({
      ruleName: "Team Mail",
    });

    expect(result).toEqual({
      success: true,
      actionType: "delete_rule",
      requiresConfirmation: true,
      confirmationState: "pending",
      ruleId: "rule-id",
      ruleName: "Team Mail",
      wasEnabled: true,
    });
    expect(mockSetRuleEnabled).not.toHaveBeenCalled();
  });

  it("blocks deleting default rules", async () => {
    mockPrisma.rule.findUnique.mockResolvedValue({
      id: "rule-id",
      name: "To Reply",
      enabled: true,
      systemType: SystemType.TO_REPLY,
      updatedAt: new Date("2026-04-27T00:00:00.000Z"),
      emailAccount: { rulesRevision: 3 },
    });

    const result = await deleteRuleTool({
      email: "user@example.com",
      emailAccountId: "email-account-id",
      logger,
      getRuleReadState: () => ({
        readAt: Date.now(),
        rulesRevision: 3,
        ruleUpdatedAtByName: new Map([
          ["To Reply", "2026-04-27T00:00:00.000Z"],
        ]),
      }),
    }).execute({
      ruleName: "To Reply",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Default rules cannot be deleted");
    expect(mockSetRuleEnabled).not.toHaveBeenCalled();
  });
});

function mockAssistantRuleSnapshot(
  rules: Array<{
    name: string;
    instructions: string | null;
    from: string | null;
    subject?: string | null;
    conditionalOperator?: "AND" | "OR" | null;
  }>,
) {
  mockPrisma.emailAccount.findUnique.mockResolvedValue({
    about: null,
    rulesRevision: 4,
    rules: rules.map((rule) => ({
      name: rule.name,
      instructions: rule.instructions,
      updatedAt: new Date("2026-04-27T00:01:00.000Z"),
      from: rule.from,
      to: null,
      subject: rule.subject ?? null,
      conditionalOperator: rule.conditionalOperator ?? null,
      enabled: true,
      runOnThreads: true,
      actions: [],
    })),
    messagingChannels: [],
  });
}

function vendorBillingRuleWithActions() {
  return {
    id: "rule-id",
    name: "Vendor Billing",
    enabled: true,
    updatedAt: new Date("2026-04-27T00:00:00.000Z"),
    emailAccount: { rulesRevision: 3 },
    instructions: "Billing notices.",
    from: "billing@vendor.example",
    to: null,
    subject: "invoice",
    conditionalOperator: "AND",
    actions: [
      {
        type: ActionType.LABEL,
        content: null,
        label: "Vendor Billing",
        to: null,
        cc: null,
        bcc: null,
        subject: null,
        url: null,
        folderName: null,
        delayInMinutes: null,
      },
      {
        type: ActionType.ARCHIVE,
        content: null,
        label: null,
        to: null,
        cc: null,
        bcc: null,
        subject: null,
        url: null,
        folderName: null,
        delayInMinutes: null,
      },
    ],
  };
}

function vendorBillingActionsInput() {
  return [
    {
      type: ActionType.LABEL,
      fields: { label: "Vendor Billing" },
      delayInMinutes: null,
    },
    {
      type: ActionType.ARCHIVE,
      fields: {},
      delayInMinutes: null,
    },
  ];
}
