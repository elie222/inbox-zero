import { describe, expect, it, vi, beforeEach } from "vitest";
import type { LanguageModelUsage } from "ai";
import { OPENROUTER_MODEL_PRICING } from "@/utils/llms/pricing.generated";
import { calculateUsageCost, saveAiUsage, subscribeToAiUsage } from "./usage";
import { publishAiCall } from "@inboxzero/tinybird-ai-analytics";
import { saveUsage } from "@/utils/redis/usage";

vi.mock("@inboxzero/tinybird-ai-analytics", () => ({
  publishAiCall: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/redis/usage", () => ({
  saveUsage: vi.fn().mockResolvedValue(undefined),
}));

function languageModelUsage({
  inputTokens,
  outputTokens,
  totalTokens,
  cachedInputTokens,
  cacheWriteTokens,
  reasoningTokens,
}: {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}): LanguageModelUsage {
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    inputTokenDetails: {
      noCacheTokens: undefined,
      cacheReadTokens: cachedInputTokens,
      cacheWriteTokens,
    },
    outputTokenDetails: {
      textTokens: undefined,
      reasoningTokens,
    },
  };
}

describe("calculateUsageCost", () => {
  it.each([
    ["openai/gpt-oss-20b", 0.356_25],
    ["openai/gpt-oss-120b", 0.7125],
  ])("prices Groq %s using its provider rates", (model, expected) => {
    const usage = languageModelUsage({
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      totalTokens: 2_000_000,
      cachedInputTokens: 500_000,
    });

    expect(calculateUsageCost({ provider: "groq", model, usage })).toBeCloseTo(
      expected,
    );
  });

  it("prices decision-model calls by input tokens only", () => {
    const usage = languageModelUsage({
      inputTokens: 1_000_000_000,
      outputTokens: 5,
      totalTokens: 1_000_000_005,
    });

    expect(
      calculateUsageCost({ provider: "typesafe", model: "jev-latest", usage }),
    ).toBeCloseTo(42);
  });

  it("bills cache writes at the cache-write price", () => {
    const usage = languageModelUsage({
      inputTokens: 1_500_000,
      cachedInputTokens: 250_000,
      cacheWriteTokens: 1_000_000,
      outputTokens: 0,
      totalTokens: 1_500_000,
    });

    // 0.25M uncached at $3 + 0.25M cache reads at $0.30 + 1M writes at $3.75
    expect(
      calculateUsageCost({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        usage,
      }),
    ).toBeCloseTo(0.75 + 0.075 + 3.75);
  });

  it("applies cached input pricing when cached tokens are present", () => {
    const provider = "openrouter";
    const model = "openai/gpt-5.1";
    const pricing = OPENROUTER_MODEL_PRICING["gpt-5.1"];

    expect(pricing).toBeDefined();
    if (!pricing) throw new Error("Expected pricing for gpt-5.1");

    const usage = languageModelUsage({
      inputTokens: 1000,
      cachedInputTokens: 400,
      outputTokens: 200,
      totalTokens: 1200,
    });

    const expected =
      (usage.inputTokens! - usage.inputTokenDetails.cacheReadTokens!) *
        pricing.input +
      usage.inputTokenDetails.cacheReadTokens! * pricing.cachedInput +
      usage.outputTokens! * pricing.output;

    expect(calculateUsageCost({ provider, model, usage })).toBe(expected);
  });

  it("does not charge reasoning tokens twice when output includes them", () => {
    const provider = "openrouter";
    const model = "openai/gpt-5.1";
    const pricing = OPENROUTER_MODEL_PRICING["gpt-5.1"];

    expect(pricing).toBeDefined();
    if (!pricing) throw new Error("Expected pricing for gpt-5.1");

    const usage = languageModelUsage({
      inputTokens: 1000,
      outputTokens: 200,
      reasoningTokens: 50,
      totalTokens: 1200,
    });

    const expected =
      usage.inputTokens! * pricing.input + usage.outputTokens! * pricing.output;

    expect(calculateUsageCost({ provider, model, usage })).toBe(expected);
  });

  it("uses fallback pricing first for non-openrouter providers", () => {
    const provider = "openai";
    const model = "gpt-4o";
    const usage = languageModelUsage({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    });

    // Fallback map values in supported-model-pricing.ts for gpt-4o
    const expected =
      usage.inputTokens! * (5 / 1_000_000) +
      usage.outputTokens! * (15 / 1_000_000);

    expect(calculateUsageCost({ provider, model, usage })).toBe(expected);
  });

  it("normalizes online suffix model ids for lookup", () => {
    const provider = "openrouter";
    const model = "openai/gpt-5.1:online";
    const baseModel = "gpt-5.1";
    const pricing = OPENROUTER_MODEL_PRICING[baseModel];
    if (!pricing) throw new Error("Expected pricing for gpt-5.1");

    const usage = languageModelUsage({
      inputTokens: 500,
      cachedInputTokens: 100,
      outputTokens: 75,
      totalTokens: 575,
    });

    const expected =
      (usage.inputTokens! - usage.inputTokenDetails.cacheReadTokens!) *
        pricing.input +
      usage.inputTokenDetails.cacheReadTokens! * pricing.cachedInput +
      usage.outputTokens! * pricing.output;

    expect(calculateUsageCost({ provider, model, usage })).toBe(expected);
  });

  it("clamps cached input tokens to the valid range", () => {
    const provider = "openrouter";
    const model = "openai/gpt-5.1";
    const pricing = OPENROUTER_MODEL_PRICING["gpt-5.1"];
    if (!pricing) throw new Error("Expected pricing for gpt-5.1");

    const usage = languageModelUsage({
      inputTokens: 100,
      cachedInputTokens: 300,
      outputTokens: 20,
      totalTokens: 120,
    });

    const expected = 100 * pricing.cachedInput + 20 * pricing.output;

    expect(calculateUsageCost({ provider, model, usage })).toBe(expected);
  });

  it("uses cached token count when input tokens are missing", () => {
    const provider = "openrouter";
    const model = "openai/gpt-5.1";
    const pricing = OPENROUTER_MODEL_PRICING["gpt-5.1"];
    if (!pricing) throw new Error("Expected pricing for gpt-5.1");

    const usage = languageModelUsage({
      cachedInputTokens: 120,
      outputTokens: 30,
      totalTokens: 150,
    });

    const expected =
      usage.inputTokenDetails.cacheReadTokens! * pricing.cachedInput +
      usage.outputTokens! * pricing.output;

    expect(calculateUsageCost({ provider, model, usage })).toBe(expected);
  });

  it("returns zero when pricing is unavailable", () => {
    const usage = languageModelUsage({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    });

    expect(
      calculateUsageCost({
        provider: "openai",
        model: "model-that-does-not-exist",
        usage,
      }),
    ).toBe(0);
  });

  it.each([
    "deepseek/deepseek-v4-flash",
    "~deepseek/deepseek-v4-flash-latest",
  ])("estimates DeepSeek V4 Flash costs for %s", (model) => {
    const provider = "openrouter";
    const pricing = OPENROUTER_MODEL_PRICING[model];
    if (!pricing) throw new Error(`Expected pricing for ${model}`);

    const usage = languageModelUsage({
      inputTokens: 1000,
      cachedInputTokens: 250,
      outputTokens: 500,
      totalTokens: 1500,
    });

    const expected =
      750 * pricing.input + 250 * pricing.cachedInput + 500 * pricing.output;

    expect(calculateUsageCost({ provider, model, usage })).toBe(expected);
  });

  it("estimates current platform model costs", () => {
    const usage = languageModelUsage({
      inputTokens: 1000,
      cachedInputTokens: 250,
      outputTokens: 500,
      totalTokens: 1500,
    });

    expect(
      calculateUsageCost({
        provider: "azure-foundry",
        model: "DeepSeek-V4-Pro",
        usage,
      }),
    ).toBeCloseTo(
      750 * (1.925 / 1_000_000) +
        250 * (0.165 / 1_000_000) +
        500 * (3.828 / 1_000_000),
    );

    expect(
      calculateUsageCost({
        provider: "azure-foundry",
        model: "DeepSeek-V4-Flash",
        usage,
      }),
    ).toBeCloseTo(
      750 * (0.19 / 1_000_000) +
        250 * (0.028 / 1_000_000) +
        500 * (0.51 / 1_000_000),
    );

    expect(
      calculateUsageCost({
        provider: "openrouter",
        model: "openai/gpt-5.4",
        usage,
      }),
    ).toBeCloseTo(
      750 * (2.5 / 1_000_000) +
        250 * (0.25 / 1_000_000) +
        500 * (15 / 1_000_000),
    );

    expect(
      calculateUsageCost({
        provider: "perplexity",
        model: "sonar-pro",
        usage,
      }),
    ).toBeCloseTo(1000 * (3 / 1_000_000) + 500 * (15 / 1_000_000));
  });

  it.each([
    ["openrouter", "anthropic/claude-haiku-5.5", 0.1, 0.5],
    ["anthropic", "claude-haiku-5-5", 0.1, 0.5],
    ["openrouter", "anthropic/claude-sonnet-5.5", 2, 10],
    ["anthropic", "claude-sonnet-5-5", 2, 10],
    ["openrouter", "anthropic/claude-sonnet-5.6", 2, 10],
    ["anthropic", "claude-sonnet-5-6", 2, 10],
    ["anthropic", "claude-opus-5-6", 4, 20],
    ["anthropic", "claude-fable-5-2", 8, 40],
    ["anthropic", "claude-fable-5-1", 10, 50],
    ["anthropic", "claude-fable-5", 10, 50],
  ])("estimates %s %s costs", (provider, model, inputPerM, outputPerM) => {
    const usage = languageModelUsage({
      inputTokens: 1000,
      outputTokens: 500,
      totalTokens: 1500,
    });

    expect(calculateUsageCost({ provider, model, usage })).toBeCloseTo(
      (1000 * inputPerM + 500 * outputPerM) / 1_000_000,
      12,
    );
  });

  it.each([
    ["claude-sonnet-5-6", 0.1, 2.5],
    ["claude-opus-5-6", 0.2, 5],
    ["claude-fable-5-2", 0.2, 10],
    ["claude-fable-5-1", 0.25, 12.5],
    ["claude-fable-5", 1, 12.5],
  ])("prices %s cache reads and writes", (model, readPerM, writePerM) => {
    const usage = languageModelUsage({
      inputTokens: 1_000_000,
      cachedInputTokens: 600_000,
      cacheWriteTokens: 400_000,
      outputTokens: 0,
      totalTokens: 1_000_000,
    });

    expect(
      calculateUsageCost({ provider: "anthropic", model, usage }),
    ).toBeCloseTo(0.6 * readPerM + 0.4 * writePerM, 12);
  });

  it.each([
    ["global.anthropic.claude-sonnet-5-6", 1, 0.1],
    ["anthropic.claude-sonnet-5-5", 1.1, 0.1],
    ["us.anthropic.claude-sonnet-5-6", 1.1, 0.1],
    ["in.anthropic.claude-sonnet-5-6", 1.1, 0.1],
    ["ca.anthropic.claude-sonnet-5-5", 1.1, 0.1],
    ["eu.anthropic.claude-sonnet-5", 1.1, 0.2],
  ])("prices Bedrock %s at %sx Anthropic's rates", (model, multiplier, cachedInputPerM) => {
    const usage = languageModelUsage({
      inputTokens: 1_000_000,
      cachedInputTokens: 600_000,
      cacheWriteTokens: 200_000,
      outputTokens: 1_000_000,
      totalTokens: 2_000_000,
    });

    expect(
      calculateUsageCost({ provider: "bedrock", model, usage }),
    ).toBeCloseTo(
      multiplier * (0.2 * 2 + 0.6 * cachedInputPerM + 0.2 * 2.5 + 10),
      12,
    );
  });

  it.each([
    ["global.anthropic.claude-sonnet-4-6", 1],
    ["us.anthropic.claude-sonnet-4-6", 1.1],
    ["us.anthropic.claude-sonnet-4-20250514-v1:0", 1],
  ])("prices Bedrock %s at %sx Anthropic's Sonnet 4 rates", (model, multiplier) => {
    const usage = languageModelUsage({
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      totalTokens: 2_000_000,
    });

    expect(
      calculateUsageCost({ provider: "bedrock", model, usage }),
    ).toBeCloseTo(multiplier * (3 + 15), 12);
  });

  it("applies the Bedrock regional premium to Haiku 5.5 long-context rates", () => {
    const usage = languageModelUsage({
      inputTokens: 100_001,
      outputTokens: 1000,
      totalTokens: 101_001,
    });

    expect(
      calculateUsageCost({
        provider: "bedrock",
        model: "in.anthropic.claude-haiku-5-5",
        usage,
      }),
    ).toBeCloseTo((100_001 * 0.55 + 1000 * 2.75) / 1_000_000, 12);
  });

  it.each([
    [100_000, 0.1, 0.5],
    [100_001, 0.5, 2.5],
  ])("prices a %s-token Haiku 5.5 prompt at $%s input and $%s output per million", (inputTokens, inputPerM, outputPerM) => {
    const usage = languageModelUsage({
      inputTokens,
      outputTokens: 1000,
      totalTokens: inputTokens + 1000,
    });

    expect(
      calculateUsageCost({
        provider: "anthropic",
        model: "claude-haiku-5-5",
        usage,
      }),
    ).toBeCloseTo(
      (inputTokens * inputPerM + 1000 * outputPerM) / 1_000_000,
      12,
    );
  });

  it("resolves prefixed OpenRouter pricing for non-prefixed model names", () => {
    const usage = languageModelUsage({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    });

    const pricing = OPENROUTER_MODEL_PRICING["anthropic/claude-sonnet-4.5"];
    if (!pricing)
      throw new Error("Expected pricing for anthropic/claude-sonnet-4.5");

    const expected =
      usage.inputTokens! * pricing.input + usage.outputTokens! * pricing.output;

    expect(
      calculateUsageCost({
        provider: "anthropic",
        model: "claude-sonnet-4.5",
        usage,
      }),
    ).toBe(expected);
  });
});

describe("saveAiUsage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("publishes cache-write tokens from the usage details", async () => {
    await saveAiUsage({
      userId: "user-1",
      email: "user@example.com",
      emailAccountId: "email-account-1",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      usage: languageModelUsage({
        inputTokens: 1200,
        cacheWriteTokens: 1024,
        outputTokens: 150,
        totalTokens: 1350,
      }),
      label: "Choose rule",
    });

    expect(publishAiCall).toHaveBeenCalledWith(
      expect.objectContaining({ cacheWriteTokens: 1024 }),
    );
  });

  it("publishes cached and reasoning token counts to analytics", async () => {
    const usage = languageModelUsage({
      inputTokens: 700,
      cachedInputTokens: 300,
      outputTokens: 150,
      reasoningTokens: 25,
      totalTokens: 850,
    });

    await saveAiUsage({
      userId: "user-1",
      email: "user@example.com",
      emailAccountId: "email-account-1",
      provider: "openai",
      model: "openai/gpt-5.1",
      usage,
      label: "assistant-chat",
    });

    expect(publishAiCall).toHaveBeenCalledTimes(1);
    expect(publishAiCall).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        emailAccountId: "email-account-1",
        cachedInputTokens: 300,
        reasoningTokens: 25,
        estimatedCost: calculateUsageCost({
          provider: "openai",
          model: "openai/gpt-5.1",
          usage,
        }),
        isUserApiKey: 0,
      }),
    );

    expect(saveUsage).toHaveBeenCalledTimes(1);
    expect(saveUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        emailAccountId: "email-account-1",
        usage,
        cost: calculateUsageCost({
          provider: "openai",
          model: "openai/gpt-5.1",
          usage,
        }),
      }),
    );
  });

  it("sets platform cost to zero for user API key traffic", async () => {
    const usage = languageModelUsage({
      inputTokens: 1000,
      outputTokens: 400,
      totalTokens: 1400,
    });

    const estimatedCost = calculateUsageCost({
      provider: "openrouter",
      model: "openai/gpt-5.1",
      usage,
    });

    await saveAiUsage({
      userId: "user-1",
      email: "user@example.com",
      emailAccountId: "email-account-1",
      provider: "openrouter",
      model: "openai/gpt-5.1",
      usage,
      label: "assistant-chat",
      hasUserApiKey: true,
    });

    expect(publishAiCall).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        emailAccountId: "email-account-1",
        cost: 0,
        estimatedCost,
        isUserApiKey: 1,
      }),
    );

    expect(saveUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        emailAccountId: "email-account-1",
        usage,
        cost: 0,
      }),
    );
  });

  it("records Redis usage when analytics ingestion throws synchronously", async () => {
    vi.mocked(publishAiCall).mockImplementationOnce(() => {
      throw new Error("analytics unavailable");
    });

    const usage = languageModelUsage({
      inputTokens: 1000,
      outputTokens: 400,
      totalTokens: 1400,
    });

    await saveAiUsage({
      userId: "user-1",
      email: "user@example.com",
      emailAccountId: "email-account-1",
      provider: "azure-foundry",
      model: "DeepSeek-V4-Pro",
      usage,
      label: "Choose rule",
    });

    expect(saveUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        emailAccountId: "email-account-1",
        usage,
      }),
    );
  });

  it("uses provider-reported cost for platform spend", async () => {
    const usage = languageModelUsage({
      inputTokens: 1000,
      outputTokens: 400,
      reasoningTokens: 200,
      totalTokens: 1400,
    });

    const estimatedCost = calculateUsageCost({
      provider: "openrouter",
      model: "openai/gpt-5.1",
      usage,
    });

    await saveAiUsage({
      userId: "user-1",
      email: "user@example.com",
      emailAccountId: "email-account-1",
      provider: "openrouter",
      model: "openai/gpt-5.1",
      usage,
      label: "assistant-chat",
      providerReportedCost: 1.2345,
      providerUpstreamInferenceCost: 0.3456,
      providerCostSource: "openrouter_usage",
      stepCount: 4,
      toolCallCount: 3,
    });

    expect(publishAiCall).toHaveBeenCalledWith(
      expect.objectContaining({
        cost: 1.2345,
        estimatedCost,
        providerReportedCost: 1.2345,
        providerUpstreamInferenceCost: 0.3456,
        providerCostSource: "openrouter_usage",
        stepCount: 4,
        toolCallCount: 3,
      }),
    );

    expect(saveUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        emailAccountId: "email-account-1",
        usage,
        cost: 1.2345,
      }),
    );
  });

  it("logs completed AI calls with usage and provider request metadata", async () => {
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const usage = languageModelUsage({
      inputTokens: 1000,
      cachedInputTokens: 200,
      outputTokens: 400,
      reasoningTokens: 100,
      totalTokens: 1500,
    });

    await saveAiUsage({
      userId: "user-1",
      email: "user@example.com",
      emailAccountId: "email-account-1",
      provider: "openrouter",
      model: "openai/gpt-5.6-luna",
      usage,
      label: "Reply context collector",
      providerReportedCost: 0.42,
      providerRequestIds: ["gen-step-1", "gen-step-2"],
      stepCount: 2,
      toolCallCount: 4,
    });

    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining("[usage]: AI call completed"),
    );
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('"inputTokens": 1000'),
    );
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('"providerRequestIds"'),
    );
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('"gen-step-2"'),
    );
    consoleLogSpy.mockRestore();
  });

  it("uses estimated cost when provider-reported cost is zero", async () => {
    const usage = languageModelUsage({
      inputTokens: 1000,
      outputTokens: 400,
      totalTokens: 1400,
    });
    const estimatedCost = calculateUsageCost({
      provider: "openrouter",
      model: "openai/gpt-5.1",
      usage,
    });

    expect(estimatedCost).toBeGreaterThan(0);

    await saveAiUsage({
      userId: "user-1",
      email: "user@example.com",
      emailAccountId: "email-account-1",
      provider: "openrouter",
      model: "openai/gpt-5.1",
      usage,
      label: "assistant-chat",
      providerReportedCost: 0,
      providerCostSource: "openrouter_usage",
    });

    expect(publishAiCall).toHaveBeenCalledWith(
      expect.objectContaining({
        cost: estimatedCost,
        estimatedCost,
        providerReportedCost: 0,
      }),
    );

    expect(saveUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        emailAccountId: "email-account-1",
        usage,
        cost: estimatedCost,
      }),
    );
  });

  it("preserves a reported zero Perplexity cost despite positive token pricing", async () => {
    const usage = languageModelUsage({
      inputTokens: 1000,
      outputTokens: 400,
      totalTokens: 1400,
    });
    const estimatedCost = calculateUsageCost({
      provider: "perplexity",
      model: "sonar-pro",
      usage,
    });

    expect(estimatedCost).toBeGreaterThan(0);

    await saveAiUsage({
      userId: "user-1",
      email: "user@example.com",
      emailAccountId: "email-account-1",
      provider: "perplexity",
      model: "sonar-pro",
      usage,
      label: "assistant-chat",
      providerReportedCost: 0,
      providerCostSource: "perplexity_usage",
    });

    expect(publishAiCall).toHaveBeenCalledWith(
      expect.objectContaining({
        cost: 0,
        estimatedCost,
        providerReportedCost: 0,
      }),
    );

    expect(saveUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        emailAccountId: "email-account-1",
        usage,
        cost: 0,
      }),
    );
  });

  it("keeps zero provider-reported cost when pricing is unavailable", async () => {
    const usage = languageModelUsage({
      inputTokens: 1000,
      outputTokens: 400,
      totalTokens: 1400,
    });

    await saveAiUsage({
      userId: "user-1",
      email: "user@example.com",
      emailAccountId: "email-account-1",
      provider: "openrouter",
      model: "model-without-local-pricing",
      usage,
      label: "assistant-chat",
      providerReportedCost: 0,
      providerCostSource: "openrouter_usage",
    });

    expect(publishAiCall).toHaveBeenCalledWith(
      expect.objectContaining({
        cost: 0,
        estimatedCost: 0,
        providerReportedCost: 0,
      }),
    );

    expect(saveUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        emailAccountId: "email-account-1",
        usage,
        cost: 0,
      }),
    );
  });

  it("uses upstream inference cost when provider cost is unavailable", async () => {
    const usage = languageModelUsage({
      inputTokens: 1000,
      outputTokens: 400,
      totalTokens: 1400,
    });

    await saveAiUsage({
      userId: "user-1",
      email: "user@example.com",
      emailAccountId: "email-account-1",
      provider: "openrouter",
      model: "model-without-local-pricing",
      usage,
      label: "assistant-chat",
      providerUpstreamInferenceCost: 0.3456,
      providerCostSource: "openrouter_usage",
    });

    expect(publishAiCall).toHaveBeenCalledWith(
      expect.objectContaining({
        cost: 0.3456,
        estimatedCost: 0,
        providerUpstreamInferenceCost: 0.3456,
      }),
    );

    expect(saveUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        emailAccountId: "email-account-1",
        usage,
        cost: 0.3456,
      }),
    );
  });

  it("uses upstream inference cost when a BYOK call reports zero OpenRouter cost", async () => {
    const usage = languageModelUsage({
      inputTokens: 1000,
      outputTokens: 400,
      totalTokens: 1400,
    });

    await saveAiUsage({
      userId: "user-1",
      email: "user@example.com",
      emailAccountId: "email-account-1",
      provider: "openrouter",
      model: "model-without-local-pricing",
      usage,
      label: "assistant-chat",
      providerReportedCost: 0,
      providerUpstreamInferenceCost: 0.3456,
      providerCostSource: "openrouter_usage",
    });

    expect(publishAiCall).toHaveBeenCalledWith(
      expect.objectContaining({ cost: 0.3456, providerReportedCost: 0 }),
    );
    expect(saveUsage).toHaveBeenCalledWith(
      expect.objectContaining({ cost: 0.3456 }),
    );
  });

  it("notifies usage listeners with estimated and provider-reported costs", async () => {
    const usage = languageModelUsage({
      inputTokens: 1000,
      outputTokens: 400,
      totalTokens: 1400,
    });
    const estimatedCost = calculateUsageCost({
      provider: "openrouter",
      model: "~deepseek/deepseek-v4-flash-latest",
      usage,
    });
    const listener = vi.fn();
    const unsubscribe = subscribeToAiUsage(listener);

    try {
      await saveAiUsage({
        userId: "user-1",
        email: "user@example.com",
        emailAccountId: "email-account-1",
        provider: "openrouter",
        model: "~deepseek/deepseek-v4-flash-latest",
        usage,
        label: "eval-test",
        providerReportedCost: 0.000_18,
      });
    } finally {
      unsubscribe();
    }

    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openrouter",
        model: "~deepseek/deepseek-v4-flash-latest",
        label: "eval-test",
        estimatedCost,
        platformCost: 0.000_18,
        providerReportedCost: 0.000_18,
        inputTokens: 1000,
        outputTokens: 400,
        totalTokens: 1400,
      }),
    );
  });
});
