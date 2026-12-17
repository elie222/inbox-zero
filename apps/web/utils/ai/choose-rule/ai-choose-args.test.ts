import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  getAction,
  getEmail,
  getEmailAccount,
  getRule,
} from "@/__tests__/helpers";
import { ActionType } from "@/generated/prisma/enums";
import { createScopedLogger } from "@/utils/logger";
import { aiGenerateArgs } from "./ai-choose-args";

const { mockCreateGenerateObject, mockGenerateObject } = vi.hoisted(() => {
  const mockGenerateObject = vi.fn();
  return {
    mockGenerateObject,
    mockCreateGenerateObject: vi.fn(() => mockGenerateObject),
  };
});

vi.mock("@/utils/llms", () => ({
  createGenerateObject: mockCreateGenerateObject,
}));

vi.mock("@/utils/llms/model", () => ({
  getModel: vi.fn(() => ({
    provider: "anthropic",
    modelName: "claude-test",
    model: {},
  })),
}));

describe("aiGenerateArgs system prompt caching", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGenerateObject.mockResolvedValue({ object: {} });
  });

  it("caches a system prompt that stays identical across emails and rules", async () => {
    await generateArgs({
      subject: "Quarterly invoice",
      ruleInstructions: "Acknowledge receipts",
    });
    await generateArgs({
      subject: "Series A",
      ruleInstructions: "Reply to investment inquiries",
    });

    expect(mockCreateGenerateObject).toHaveBeenCalledWith(
      expect.objectContaining({ cacheSystemPrompt: true }),
    );

    const [first, second] = mockGenerateObject.mock.calls.map(
      ([request]) => request,
    );
    expect(second.instructions).toBe(first.instructions);
    expect(first.prompt).toContain("Quarterly invoice");
    expect(first.prompt).toContain("Acknowledge receipts");
  });
});

async function generateArgs({
  subject,
  ruleInstructions,
}: {
  subject: string;
  ruleInstructions: string;
}) {
  const action = getAction({
    type: ActionType.REPLY,
    content: "Dear {{write greeting}}",
  });

  await aiGenerateArgs({
    email: getEmail({ subject }),
    emailAccount: getEmailAccount(),
    selectedRule: getRule(ruleInstructions, [action]),
    parameters: [
      {
        actionId: action.id,
        type: action.type,
        parameters: z.object({ content: z.object({ var1: z.string() }) }),
      },
    ],
    modelType: "default",
    logger: createScopedLogger("test"),
  });
}
