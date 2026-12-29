import { randomUUID } from "node:crypto";
import { asSchema } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { ActionType } from "@/generated/prisma/enums";
import {
  buildRuleReadState,
  loadAssistantRuleSnapshot,
} from "@/utils/ai/assistant/chat-rule-state";
import { updateRuleTool } from "@/utils/ai/assistant/tools/rules/update-rule-tool";
import type { RuleAction } from "@/utils/ai/rule/create-rule-schema";
import prisma from "@/utils/prisma";

const afterTasks = vi.hoisted(() => [] as (() => Promise<unknown>)[]);
vi.mock("@/utils/posthog", () => ({ posthogCaptureEvent: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => Promise<unknown>) => {
    afterTasks.push(task);
  },
}));

const email = `assistant-rule-${randomUUID()}@example.com`;
const ruleName = "Invoices";
const changes = {
  name: "Receipts",
  condition: { static: { subject: "receipt" } },
  enabled: false,
};

describe.skipIf(!process.env.RUN_DB_TESTS)("assistant rule updates", () => {
  let emailAccountId: string;
  let ruleId: string;

  beforeEach(async () => {
    afterTasks.length = 0;
    const user = await prisma.user.create({ data: { email } });
    const account = await prisma.account.create({
      data: { userId: user.id, provider: "google", providerAccountId: email },
    });
    const emailAccount = await prisma.emailAccount.create({
      data: { email, userId: user.id, accountId: account.id },
    });
    emailAccountId = emailAccount.id;
    const rule = await prisma.rule.create({
      data: {
        name: ruleName,
        emailAccountId,
        enabled: true,
        from: "billing@vendor.example",
        subject: "invoice",
        actions: { create: { type: ActionType.ARCHIVE } },
      },
    });
    ruleId = rule.id;
  });

  afterEach(async () => {
    await prisma.user.deleteMany({ where: { email } });
  });

  it("keeps the original rule and actions when webhook validation fails", async () => {
    const before = await readRule();
    const result = await update({
      type: ActionType.CALL_WEBHOOK,
      fields: { webhookUrl: "hooks.example.com/payments" },
    });

    expect(result).toMatchObject({
      success: false,
      error: "Failed to update rule",
    });
    expect(await readRule()).toEqual(before);
    expect(await prisma.ruleHistory.count({ where: { ruleId } })).toBe(0);
  });

  it("applies the replacement actions and supplied fields together", async () => {
    const result = await update({ type: ActionType.MARK_READ });

    expect(result).toMatchObject({ success: true });
    expect(await readRule()).toMatchObject({
      name: "Receipts",
      from: "billing@vendor.example",
      subject: "receipt",
      enabled: false,
      actions: [{ type: ActionType.MARK_READ }],
    });
    const history = await prisma.ruleHistory.findMany({ where: { ruleId } });
    expect(history).toMatchObject([
      {
        name: "Receipts",
        subject: "receipt",
        enabled: false,
        actions: [{ type: ActionType.MARK_READ }],
      },
    ]);
  });

  async function update(action: RuleAction) {
    const state = buildRuleReadState(
      await loadAssistantRuleSnapshot({ emailAccountId }),
    );
    const tool = updateRuleTool({
      email,
      emailAccountId,
      provider: "google",
      logger: createTestLogger(),
      getRuleReadState: () => state,
    });
    const input = await asSchema(tool.inputSchema).validate!({
      ruleName,
      updates: { ...changes, actions: [action] },
    });
    if (!input.success) throw input.error;
    const result = await tool.execute(input.value, {
      toolCallId: "edit",
      messages: [],
      context: {},
    });
    for (const task of afterTasks) await task();
    return result;
  }

  function readRule() {
    return prisma.rule.findUniqueOrThrow({
      where: { id: ruleId },
      include: { actions: true },
    });
  }
});
