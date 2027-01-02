import {
  APICallError,
  type ModelMessage,
  type Tool,
  type ToolSet,
  ToolLoopAgent,
  type JSONValue,
  generateObject,
  generateText,
  RetryError,
  streamText,
  smoothStream,
  isStepCount,
  type StreamTextOnEndCallback,
  type GenerateTextOnStepEndCallback,
  type PrepareStepFunction,
  type StopCondition,
  NoObjectGeneratedError,
  TypeValidationError,
  type Experimental_Steering,
} from "ai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { captureAiGeneration } from "@posthog/ai";
import { jsonrepair } from "jsonrepair";
import { saveAiUsage } from "@/utils/usage";
import type { EmailAccountWithAI, UserAIFields } from "@/utils/llms/types";
import {
  addUserErrorMessageWithNotification,
  ErrorType,
  type PersistedErrorType,
} from "@/utils/error-messages";
import {
  attachLlmRepairMetadata,
  captureException,
  getAIApiCallError,
  isAnthropicInsufficientBalanceError,
  isContentFilterRefusal,
  isIncorrectAPIKeyError,
  isGeminiSpendingCapError,
  isInsufficientCreditsError,
  isInvalidAIModelError,
  type LlmRepairMetadata,
  isAPIKeyDeactivatedError,
  isAiQuotaExceededError,
  markAsHandledUserKeyError,
  SafeError,
} from "@/utils/error";
import { hash } from "@/utils/hash";
import {
  getConfiguredRolePrimaryModel,
  getModel,
  type ModelType,
  type ResolvedModel,
  type SelectModel,
} from "@/utils/llms/model";
import { getModelForUseCase, type LlmUseCase } from "@/utils/llms/use-cases";
import {
  buildCachedSystemMessages,
  getSystemCacheProviderOptions,
} from "@/utils/llms/caching";
import {
  assertTrialAiUsageAllowed,
  shouldForceNanoModel,
} from "@/utils/llms/model-usage-guard";
import { Provider } from "@/utils/llms/config";
import {
  createCliLanguageModelWithTools,
  supportsCliToolBridge,
} from "@/utils/llms/cli-provider";
import {
  appendOllamaOnlySystemGuidance,
  OLLAMA_STRUCTURED_OUTPUT_GUIDANCE,
} from "@/utils/llms/ollama-guidance";
import { createScopedLogger } from "@/utils/logger";
import { getPosthogLlmClient, isPosthogLlmEvalApproved } from "@/utils/posthog";
import {
  applyPromptHardeningToMessages,
  applyPromptHardeningToSystem,
  type PromptHardening,
} from "@/utils/ai/security";
import {
  enforceSensitiveDataPolicy,
  enforceSensitiveToolOutputPolicy,
  redactSensitiveContentForLogging,
} from "@/utils/llms/sensitive-content";
import { resolveSensitiveDataPolicy } from "@/utils/dlp/policy.server";
import {
  extractLLMErrorInfo,
  isTransientNetworkError,
  withNetworkRetry,
  withLLMRetry,
} from "./retry";

const logger = createScopedLogger("llms");

const MAX_LOG_LENGTH = 200;

// CLI providers drop AI SDK tools at the LanguageModelV4 boundary. Route
// tool-bearing calls through the CLI's tool bridge so it can execute them
// locally; clear `tools` so the AI SDK does not also try to drive them. No-op
// for providers without a bridge and for tool-less calls.
async function bridgeCliToolsIfNeeded<T extends Record<string, Tool>>({
  provider,
  modelName,
  model,
  tools,
  activeTools,
}: {
  provider: string;
  modelName: string;
  model: LanguageModelV4;
  tools: T | undefined;
  activeTools?: Array<string>;
}): Promise<{
  model: LanguageModelV4;
  tools: T | undefined;
  bridged: boolean;
}> {
  if (!supportsCliToolBridge(provider)) return { model, tools, bridged: false };
  if (!tools || Object.keys(tools).length === 0) {
    return { model, tools, bridged: false };
  }

  const activeToolSet =
    activeTools === undefined ? undefined : new Set(activeTools);
  const toolsToBridge =
    activeToolSet === undefined
      ? tools
      : (Object.fromEntries(
          Object.entries(tools).filter(([name]) => activeToolSet.has(name)),
        ) as T);

  if (Object.keys(toolsToBridge).length === 0) {
    return { model, tools: undefined, bridged: true };
  }

  const bridged = await createCliLanguageModelWithTools({
    provider,
    modelName,
    tools: toolsToBridge as unknown as Record<
      string,
      {
        description?: string;
        inputSchema: unknown;
        execute?: (input: never, options?: unknown) => unknown;
      }
    >,
  });
  return { model: bridged, tools: undefined, bridged: true };
}

function prepareOptionsForToolBridge<TOptions extends { tools?: unknown }>({
  options,
  bridged,
}: {
  options: TOptions;
  bridged: { bridged: boolean };
}): TOptions {
  if (!bridged.bridged) return options;
  return { ...options, tools: undefined };
}

const NO_USER_AI_FIELDS: UserAIFields = {
  aiProvider: null,
  aiModel: null,
  aiApiKey: null,
};

type LLMProviderOptions = Record<string, Record<string, JSONValue>>;
type RepairCandidateKind = "original" | "trimmed" | "unwrapped" | "extracted";
type RepairResultKind = "object-or-array" | "string-wrapped-object-or-array";
type RepairAttemptState = {
  inputLength: number;
  inputFingerprint: string;
  startsWithQuote: boolean;
  startsWithBrace: boolean;
  startsWithBracket: boolean;
  looksCodeFenced: boolean;
  candidateKindsTried: RepairCandidateKind[];
  successfulCandidateKind?: RepairCandidateKind;
};

type LlmFallbackFailureCategory =
  | "content_filter"
  | "network"
  | "rate_limit"
  | "server_error"
  | "validation"
  | "unknown";

type LlmFallbackFailure = {
  provider: string;
  model: string;
  category: LlmFallbackFailureCategory;
};

type ProviderCostSource =
  | "openrouter_usage"
  | "openrouter_step_usage_sum"
  | "perplexity_usage";

type UsageMetadata = {
  providerReportedCost?: number;
  providerUpstreamInferenceCost?: number;
  providerCostSource?: ProviderCostSource;
  providerRequestIds?: string[];
  stepCount?: number;
  toolCallCount?: number;
};
type LlmEmailAccount = {
  sensitiveDataPolicy?: EmailAccountWithAI["sensitiveDataPolicy"];
  email: EmailAccountWithAI["email"];
  id: EmailAccountWithAI["id"];
  userId: EmailAccountWithAI["userId"];
};

export type ToolCallAgentResolvedModel = {
  modelName?: string;
  provider: string;
  providerOptions: LLMProviderOptions;
};

const commonOptions: {
  telemetry: { isEnabled: boolean };
  allowSystemInMessages: true;
  headers?: Record<string, string>;
  providerOptions?: LLMProviderOptions;
} = {
  telemetry: { isEnabled: true },
  // Chat, cache breakpoints, and prompt hardening still put system
  // instructions in the messages array. AI SDK 7 rejects that unless opted in.
  allowSystemInMessages: true,
};

type ModelRouteSelection =
  | { modelType?: ModelType; useCase?: never }
  | { modelType?: never; useCase: LlmUseCase };

type BaseStreamOptions = ModelRouteSelection & {
  userAi: UserAIFields;
  messages: ModelMessage[];
  promptHardening: PromptHardening;
  maxSteps?: number;
  userId?: string;
  emailAccountId: string;
  userEmail: string;
  usageLabel: string;
  providerOptions?: LLMProviderOptions;
  sensitiveDataPolicy?: string | null;
};

type ChatCompletionStreamOptions = BaseStreamOptions & {
  tools?: Record<string, Tool>;
  onEnd?: StreamTextOnEndCallback<Record<string, Tool>>;
  onStepEnd?: GenerateTextOnStepEndCallback<Record<string, Tool>>;
};

type ToolCallAgentStreamOptions = BaseStreamOptions & {
  tools?: Record<string, Tool>;
  activeTools?: Array<string>;
  prepareStep?: PrepareStepFunction<Record<string, Tool>>;
  stopWhen?: StopCondition<Record<string, Tool>>;
  onEnd?: StreamTextOnEndCallback<Record<string, Tool>>;
  onStepEnd?: GenerateTextOnStepEndCallback<Record<string, Tool>>;
  onModelResolved?: (resolvedModel: ToolCallAgentResolvedModel) => void;
  // Called once per model attempt; steering objects are single-use.
  createSteering?: () => Experimental_Steering;
  temperature?: number;
  abortSignal?: AbortSignal;
};

export function createGenerateText({
  emailAccount,
  label,
  modelOptions,
  promptHardening,
  redactLogs = false,
  onModelUsed,
}: {
  emailAccount: LlmEmailAccount;
  label: string;
  modelOptions: ReturnType<typeof getModel>;
  promptHardening: PromptHardening;
  redactLogs?: boolean;
  onModelUsed?: (candidate: {
    provider: string;
    modelName: string;
  }) => void | Promise<void>;
}): typeof generateText {
  return async (...args) => {
    const [options, ...restArgs] = args;
    const { modelOptions: effectiveModelOptions, modelCandidates } =
      await resolveModelCandidates({
        modelOptions,
        userEmail: emailAccount.email,
        userId: emailAccount.userId,
        emailAccountId: emailAccount.id,
        label,
      });

    // Retrying or falling back re-runs the whole generation from step 1, so
    // once a tool has executed, replaying it could duplicate side effects.
    let toolExecuted = false;

    const generate = async (candidate: ResolvedModel) => {
      const systemText = applyPromptHardeningToSystem({
        instructions:
          typeof options.instructions === "string"
            ? options.instructions
            : undefined,
        promptHardening,
      });
      const protectedOptions = enforceSensitiveDataPolicy({
        options: { ...options, instructions: systemText },
        policy: emailAccount.sensitiveDataPolicy,
        logger,
        label,
        userId: emailAccount.userId,
        emailAccountId: emailAccount.id,
      });
      const protectedTools = trackToolExecution(
        wrapToolsWithSensitiveDataPolicy({
          tools: protectedOptions.tools,
          policy: emailAccount.sensitiveDataPolicy,
          label,
          userId: emailAccount.userId,
          emailAccountId: emailAccount.id,
        }),
        () => {
          toolExecuted = true;
        },
      );

      if (!redactLogs)
        logger.trace("Generating text", {
          label,
          promptHardening,
          instructions: redactSensitiveContentForLogging(
            typeof protectedOptions.instructions === "string"
              ? protectedOptions.instructions
              : undefined,
          )?.slice(0, MAX_LOG_LENGTH),
          prompt: redactSensitiveContentForLogging(
            typeof protectedOptions.prompt === "string"
              ? protectedOptions.prompt
              : undefined,
          )?.slice(0, MAX_LOG_LENGTH),
        });

      const providerOptions = buildProviderOptions({
        provider: candidate.provider,
        modelProviderOptions: candidate.providerOptions as
          | LLMProviderOptions
          | undefined,
        requestProviderOptions: options.providerOptions as
          | LLMProviderOptions
          | undefined,
        userId: emailAccount.userId,
        label,
        emailAccountId: emailAccount.id,
      });

      const bridged = await bridgeCliToolsIfNeeded({
        provider: candidate.provider,
        modelName: candidate.modelName,
        model: candidate.model,
        tools: protectedTools,
      });
      const protectedRequestOptions = prepareOptionsForToolBridge({
        options: protectedOptions,
        bridged,
      });

      const result = await generateText(
        {
          ...protectedRequestOptions,
          ...(bridged.tools ? { tools: bridged.tools } : {}),
          // Provider-executed tools have no local execute to track, so a
          // finished step with one also marks the run as replay-unsafe.
          // `invalid` only means the call could not be matched/parsed
          // locally; a provider-executed call may already have run on the
          // provider, so it must block replay regardless. Invalid local
          // calls never executed and do not set this flag.
          onStepEnd: async (step) => {
            if (step.toolCalls?.some((toolCall) => toolCall.providerExecuted))
              toolExecuted = true;
            await options.onStepEnd?.(step);
          },
          ...commonOptions,
          telemetry: buildLlmTelemetry({
            userEmail: emailAccount.email,
            userId: emailAccount.userId,
            emailAccountId: emailAccount.id,
            label,
            provider: candidate.provider,
            modelName: candidate.modelName,
          }),
          providerOptions,
          model: bridged.model,
          // withLLMRetry owns retries; the SDK default would stack on top.
          maxRetries: 0,
        },
        ...restArgs,
      );

      if (result.usage) {
        await saveUsageWithMetadata({
          result,
          usage: result.usage,
          userId: emailAccount.userId,
          email: emailAccount.email,
          emailAccountId: emailAccount.id,
          provider: candidate.provider,
          model: candidate.modelName,
          label,
          hasUserApiKey: effectiveModelOptions.hasUserApiKey,
        });
      }

      await onModelUsed?.({
        provider: candidate.provider,
        modelName: candidate.modelName,
      });

      if (options.tools && !redactLogs) {
        const toolCallInput = result.toolCalls?.[0]?.input;
        logger.trace("Result", {
          label,
          result: toolCallInput,
        });
      }

      return result;
    };

    for (let index = 0; index < modelCandidates.length; index++) {
      const candidate = modelCandidates[index];
      const nextCandidate = modelCandidates[index + 1];

      try {
        return await withLLMRetry(
          () =>
            withNetworkRetry(() => generate(candidate), {
              label,
              redactLogs,
              canRetry: () => !toolExecuted,
            }),
          { label, canRetry: () => !toolExecuted },
        );
      } catch (error) {
        if (error instanceof SafeError) throw error;

        if (
          nextCandidate &&
          !toolExecuted &&
          shouldFallbackToNextModel(error)
        ) {
          logger.warn("LLM call failed, trying fallback model", {
            label,
            provider: candidate.provider,
            model: candidate.modelName,
            fallbackProvider: nextCandidate.provider,
            fallbackModel: nextCandidate.modelName,
            ...getLlmErrorLogFields(error, redactLogs),
          });
          continue;
        }

        await handleError(
          error,
          emailAccount.userId,
          emailAccount.email,
          emailAccount.id,
          label,
          candidate.modelName,
          effectiveModelOptions.hasUserApiKey,
          redactLogs,
        );
        throw error;
      }
    }

    throw new Error("No models available for generation");
  };
}

export function createGenerateObject({
  emailAccount,
  label,
  modelOptions,
  promptHardening,
  cacheSystemPrompt,
  onModelUsed,
}: {
  emailAccount: LlmEmailAccount;
  label: string;
  modelOptions: ReturnType<typeof getModel>;
  promptHardening: PromptHardening;
  // Only set when the system prompt is stable across requests for an account.
  cacheSystemPrompt?: boolean;
  onModelUsed?: (candidate: {
    provider: string;
    modelName: string;
  }) => void | Promise<void>;
}): typeof generateObject {
  return async (options) => {
    const { modelOptions: effectiveModelOptions, modelCandidates } =
      await resolveModelCandidates({
        modelOptions,
        userEmail: emailAccount.email,
        userId: emailAccount.userId,
        emailAccountId: emailAccount.id,
        label,
      });
    let latestRepairAttempt: RepairAttemptState | undefined;
    const fallbackFailures: LlmFallbackFailure[] = [];

    const generate = async (candidate: ResolvedModel) => {
      const systemText = applyPromptHardeningToSystem({
        instructions:
          typeof options.instructions === "string"
            ? options.instructions
            : undefined,
        promptHardening,
      });
      const protectedOptions = appendOllamaOnlySystemGuidance(
        enforceSensitiveDataPolicy({
          options: { ...options, instructions: systemText },
          policy: emailAccount.sensitiveDataPolicy,
          logger,
          label,
          userId: emailAccount.userId,
          emailAccountId: emailAccount.id,
        }),
        candidate,
        OLLAMA_STRUCTURED_OUTPUT_GUIDANCE,
      );

      logger.trace("Generating object", {
        label,
        promptHardening,
        instructions: redactSensitiveContentForLogging(
          typeof protectedOptions.instructions === "string"
            ? protectedOptions.instructions
            : undefined,
        )?.slice(0, MAX_LOG_LENGTH),
        prompt: redactSensitiveContentForLogging(
          typeof protectedOptions.prompt === "string"
            ? protectedOptions.prompt
            : undefined,
        )?.slice(0, MAX_LOG_LENGTH),
      });

      // Only warn for prompt-shaped calls. Messages-shaped callers (no
      // `prompt` string) are out of scope; scanning every message for
      // the literal "JSON" would be brittle and noisy.
      const systemIncludesJson =
        typeof protectedOptions.instructions === "string" &&
        protectedOptions.instructions.includes("JSON");
      if (
        !systemIncludesJson &&
        typeof protectedOptions.prompt === "string" &&
        !protectedOptions.prompt.includes("JSON")
      ) {
        logger.warn("Missing JSON in prompt", { label });
      }

      const providerOptions = buildProviderOptions({
        provider: candidate.provider,
        modelProviderOptions: candidate.providerOptions as
          | LLMProviderOptions
          | undefined,
        requestProviderOptions: options.providerOptions as
          | LLMProviderOptions
          | undefined,
        userId: emailAccount.userId,
        label,
        emailAccountId: emailAccount.id,
      });

      // Built after hardening and DLP so the cached bytes match what the provider sees.
      const cacheOverrides = cacheSystemPrompt
        ? buildSystemPromptCacheOverrides({
            protectedOptions,
            providerOptions,
            provider: candidate.provider,
            cacheKey: emailAccount.id,
          })
        : undefined;

      const request = {
        repairText: async ({ text }: { text: string }) => {
          logger.info("Repairing text", { label });
          const repairResult = repairObjectText(text, label);
          latestRepairAttempt = repairResult.attempt;
          return repairResult.text;
        },
        ...protectedOptions,
        ...commonOptions,
        telemetry: buildLlmTelemetry({
          userEmail: emailAccount.email,
          userId: emailAccount.userId,
          emailAccountId: emailAccount.id,
          label,
          provider: candidate.provider,
          modelName: candidate.modelName,
        }),
        providerOptions,
        model: candidate.model,
        ...(cacheOverrides ?? {}),
        // withLLMRetry owns retries; the SDK default would stack on top.
        maxRetries: 0,
      };

      const result = await generateObject(request).catch(
        async (error: unknown) => {
          if (
            NoObjectGeneratedError.isInstance(error) &&
            error.usage !== undefined
          ) {
            try {
              await saveUsageWithMetadata({
                result: error,
                usage: error.usage,
                userId: emailAccount.userId,
                email: emailAccount.email,
                emailAccountId: emailAccount.id,
                provider: candidate.provider,
                model: candidate.modelName,
                label,
                hasUserApiKey: effectiveModelOptions.hasUserApiKey,
              });
            } catch (usageError) {
              logger.error(
                "Failed to save usage for failed object generation",
                {
                  error: usageError,
                  label,
                  provider: candidate.provider,
                  model: candidate.modelName,
                },
              );
            }
          }

          throw error;
        },
      );

      if (result.usage) {
        try {
          await saveUsageWithMetadata({
            result,
            usage: result.usage,
            userId: emailAccount.userId,
            email: emailAccount.email,
            emailAccountId: emailAccount.id,
            provider: candidate.provider,
            model: candidate.modelName,
            label,
            hasUserApiKey: effectiveModelOptions.hasUserApiKey,
          });
        } catch (usageError) {
          logger.error("Failed to save usage for object generation", {
            error: usageError,
            label,
            provider: candidate.provider,
            model: candidate.modelName,
          });
        }
      }

      await onModelUsed?.({
        provider: candidate.provider,
        modelName: candidate.modelName,
      });

      logger.trace("Generated object", {
        label,
        result: result.object,
      });

      return result;
    };

    for (let index = 0; index < modelCandidates.length; index++) {
      const candidate = modelCandidates[index];
      const nextCandidate = modelCandidates[index + 1];
      latestRepairAttempt = undefined;

      try {
        const result = await withLLMRetry(
          () =>
            withNetworkRetry(() => generate(candidate), {
              label,
              shouldRetry: (error) =>
                (NoObjectGeneratedError.isInstance(error) &&
                  !isContentFilterRefusal(error)) ||
                TypeValidationError.isInstance(error),
            }),
          { label },
        );

        logger.info("LLM object generation completed", {
          label,
          candidateCount: modelCandidates.length,
          fallbackUsed: index > 0,
          fallbackDepth: index,
          selectedProvider: candidate.provider,
          selectedModel: candidate.modelName,
          attemptedModels: modelCandidates
            .slice(0, index + 1)
            .map(getResolvedModelKey),
          failedModels: fallbackFailures.map(
            ({ provider, model }) => `${provider}:${model}`,
          ),
          failureCategories: fallbackFailures.map(({ category }) => category),
        });

        return result;
      } catch (error) {
        if (error instanceof SafeError) throw error;

        attachLlmRepairMetadata(
          error,
          buildRepairMetadata({
            attempt: latestRepairAttempt,
            label,
            provider: candidate.provider,
            model: candidate.modelName,
          }),
        );

        if (nextCandidate && shouldFallbackToNextModel(error)) {
          fallbackFailures.push({
            provider: candidate.provider,
            model: candidate.modelName,
            category: getLlmFallbackFailureCategory(error),
          });
          logger.warn("LLM object generation failed, trying fallback model", {
            label,
            provider: candidate.provider,
            model: candidate.modelName,
            fallbackProvider: nextCandidate.provider,
            fallbackModel: nextCandidate.modelName,
            error,
          });
          continue;
        }

        await handleError(
          error,
          emailAccount.userId,
          emailAccount.email,
          emailAccount.id,
          label,
          candidate.modelName,
          effectiveModelOptions.hasUserApiKey,
        );
        throw error;
      }
    }

    throw new Error("No models available for generation");
  };
}

export async function chatCompletionStream(
  options: ChatCompletionStreamOptions,
) {
  const {
    messages,
    promptHardening,
    tools,
    maxSteps,
    userId,
    emailAccountId,
    userEmail,
    usageLabel: label,
    providerOptions: requestProviderOptions,
    sensitiveDataPolicy,
    onEnd,
    onStepEnd,
  } = options;
  const { modelOptions, modelCandidates } = await resolveModelCandidates({
    modelOptions: getModelOptionsForRoute(options),
    userEmail,
    userId,
    emailAccountId,
    label,
  });
  const hardenedMessages = applyPromptHardeningToMessages({
    messages,
    promptHardening,
  });
  const protectedMessages = enforceSensitiveDataPolicy({
    options: { messages: hardenedMessages },
    policy: sensitiveDataPolicy,
    logger,
    label,
    userId,
    emailAccountId,
  }).messages;

  for (let index = 0; index < modelCandidates.length; index++) {
    const candidate = modelCandidates[index];
    const nextCandidate = modelCandidates[index + 1];
    const providerOptions = buildProviderOptions({
      provider: candidate.provider,
      modelProviderOptions: candidate.providerOptions as
        | LLMProviderOptions
        | undefined,
      requestProviderOptions,
      userId,
      label,
      emailAccountId,
    });
    const protectedChatTools = wrapToolsWithSensitiveDataPolicy({
      tools,
      policy: sensitiveDataPolicy,
      label,
      userId,
      emailAccountId,
    });
    const bridgedChat = await bridgeCliToolsIfNeeded({
      provider: candidate.provider,
      modelName: candidate.modelName,
      model: candidate.model,
      tools: protectedChatTools,
    });
    try {
      return streamText({
        model: bridgedChat.model,
        messages: protectedMessages as ModelMessage[],
        tools: bridgedChat.tools,
        stopWhen: maxSteps ? isStepCount(maxSteps) : undefined,
        ...commonOptions,
        telemetry: buildLlmTelemetry({
          userEmail,
          userId,
          emailAccountId,
          label,
          provider: candidate.provider,
          modelName: candidate.modelName,
        }),
        providerOptions: providerOptions,
        experimental_transform: smoothStream({ chunking: "word" }),
        onStepEnd,
        onEnd: async (result) => {
          const usagePromise = saveUsageWithMetadata({
            result,
            usage: result.usage,
            userId,
            email: userEmail,
            emailAccountId,
            provider: candidate.provider,
            model: candidate.modelName,
            label,
            hasUserApiKey: modelOptions.hasUserApiKey,
          });

          const finishPromise = onEnd?.(result);

          try {
            await Promise.all([usagePromise, finishPromise]);
          } catch (error) {
            logger.error("Error in onEnd callback", {
              label,
              userEmail,
              error,
            });
            logger.trace("Result", { result });
            captureException(error, {
              userEmail,
              extra: { label },
            });
          }
        },
        onError: (error) => {
          logger.error("Error in chat completion stream", {
            label,
            userEmail,
            error,
          });
          captureException(error, {
            userEmail,
            extra: { label },
          });
        },
      });
    } catch (error) {
      if (nextCandidate && shouldFallbackToNextModel(error)) {
        logger.warn("Chat completion failed, trying fallback model", {
          label,
          provider: candidate.provider,
          model: candidate.modelName,
          fallbackProvider: nextCandidate.provider,
          fallbackModel: nextCandidate.modelName,
          error,
        });
        continue;
      }

      logger.error("Error in chat completion stream", {
        label,
        userEmail,
        error,
      });
      captureException(error, {
        userEmail,
        extra: { label },
      });
      throw error;
    }
  }

  throw new Error("No models available for chat completion stream");
}

export async function toolCallAgentStream(options: ToolCallAgentStreamOptions) {
  const {
    messages,
    promptHardening,
    tools,
    activeTools,
    prepareStep,
    stopWhen,
    maxSteps,
    userId,
    emailAccountId,
    userEmail,
    usageLabel: label,
    providerOptions: requestProviderOptions,
    onEnd,
    onStepEnd,
    onModelResolved,
    sensitiveDataPolicy,
    createSteering,
    temperature,
    abortSignal,
  } = options;
  const { modelOptions, modelCandidates } = await resolveModelCandidates({
    modelOptions: getModelOptionsForRoute(options),
    userEmail,
    userId,
    emailAccountId,
    label,
  });
  const hardenedMessages = applyPromptHardeningToMessages({
    messages,
    promptHardening,
  });
  const protectedMessages = enforceSensitiveDataPolicy({
    options: { messages: hardenedMessages },
    policy: sensitiveDataPolicy,
    logger,
    label,
    userId,
    emailAccountId,
  }).messages;

  for (let index = 0; index < modelCandidates.length; index++) {
    const candidate = modelCandidates[index];
    const nextCandidate = modelCandidates[index + 1];
    const providerOptions = buildProviderOptions({
      provider: candidate.provider,
      modelProviderOptions: candidate.providerOptions as
        | LLMProviderOptions
        | undefined,
      requestProviderOptions,
      userId,
      label,
      emailAccountId,
    });
    const candidateTools = wrapToolsWithSensitiveDataPolicy({
      tools: skipToolsAfterAbort(tools, abortSignal),
      policy: sensitiveDataPolicy,
      label,
      userId,
      emailAccountId,
    });
    const bridgedAgent = await bridgeCliToolsIfNeeded({
      provider: candidate.provider,
      modelName: candidate.modelName,
      model: candidate.model,
      tools: candidateTools,
      activeTools,
    });
    onModelResolved?.({
      provider: candidate.provider,
      modelName: candidate.modelName,
      providerOptions,
    });

    const agent = new ToolLoopAgent({
      model: bridgedAgent.model,
      tools: bridgedAgent.tools,
      activeTools: bridgedAgent.bridged
        ? undefined
        : (activeTools as Array<keyof typeof candidateTools> | undefined),
      prepareStep,
      stopWhen: stopWhen ?? (maxSteps ? isStepCount(maxSteps) : undefined),
      temperature,
      ...commonOptions,
      telemetry: buildLlmTelemetry({
        userEmail,
        userId,
        emailAccountId,
        label,
        provider: candidate.provider,
        modelName: candidate.modelName,
      }),
      providerOptions,
      onEnd: async (result) => {
        const usagePromise = saveUsageWithMetadata({
          result,
          usage: result.usage,
          userId,
          email: userEmail,
          emailAccountId,
          provider: candidate.provider,
          model: candidate.modelName,
          label,
          hasUserApiKey: modelOptions.hasUserApiKey,
        });

        const finishPromise = onEnd?.(
          result as Parameters<
            NonNullable<StreamTextOnEndCallback<Record<string, Tool>>>
          >[0],
        );

        try {
          await Promise.all([usagePromise, finishPromise]);
        } catch (error) {
          logger.error("Error in onEnd callback", {
            label,
            userEmail,
            error,
          });
          logger.trace("Result", { result });
          captureException(error, {
            userEmail,
            extra: { label },
          });
        }
      },
    });

    try {
      return await agent.stream({
        messages: protectedMessages as ModelMessage[],
        experimental_transform: smoothStream({ chunking: "word" }),
        // Bridged CLI models run their tools themselves and ignore
        // activeTools, so a steered tool-free step can't be enforced there.
        experimental_steering: bridgedAgent.bridged
          ? undefined
          : createSteering?.(),
        onStepEnd,
        abortSignal,
      });
    } catch (error) {
      if (nextCandidate && shouldFallbackToNextModel(error)) {
        logger.warn("Tool-call stream failed, trying fallback model", {
          label,
          provider: candidate.provider,
          model: candidate.modelName,
          fallbackProvider: nextCandidate.provider,
          fallbackModel: nextCandidate.modelName,
          error,
        });
        continue;
      }

      logger.error("Error in chat completion stream", {
        label,
        userEmail,
        error,
      });
      captureException(error, {
        userEmail,
        extra: { label },
      });
      throw error;
    }
  }

  throw new Error("No models available for tool-call stream");
}

function getModelOptionsForRoute({
  userAi,
  modelType,
  useCase,
}: {
  userAi: UserAIFields;
} & ModelRouteSelection): SelectModel {
  if (modelType && useCase) {
    throw new Error("Provide either useCase or modelType, not both");
  }

  return useCase
    ? getModelForUseCase(userAi, useCase)
    : getModel(userAi, modelType);
}

function trackToolExecution<TTools extends ToolSet | undefined>(
  tools: TTools,
  onExecute: () => void,
): TTools {
  if (!tools) return tools;

  const trackedTools: ToolSet = { ...tools };

  for (const [toolName, toolDefinition] of Object.entries(trackedTools)) {
    const execute = toolDefinition.execute;
    if (!execute) continue;

    trackedTools[toolName] = {
      ...toolDefinition,
      execute(
        input: Parameters<NonNullable<typeof execute>>[0],
        options: Parameters<NonNullable<typeof execute>>[1],
      ) {
        // Mark before running: a tool that throws may still have acted.
        onExecute();
        return execute.call(toolDefinition, input, options);
      },
    } as ToolSet[string];
  }

  return trackedTools as TTools;
}

// An abort ends the stream but still runs tool calls the model had already
// emitted, so check before each call to keep a stopped run from acting.
function skipToolsAfterAbort<TTools extends ToolSet | undefined>(
  tools: TTools,
  abortSignal: AbortSignal | undefined,
): TTools {
  if (!tools || !abortSignal) return tools;

  const guardedTools: ToolSet = { ...tools };

  for (const [toolName, toolDefinition] of Object.entries(guardedTools)) {
    const execute = toolDefinition.execute;
    if (!execute) continue;

    guardedTools[toolName] = {
      ...toolDefinition,
      execute(
        input: Parameters<NonNullable<typeof execute>>[0],
        options: Parameters<NonNullable<typeof execute>>[1],
      ) {
        abortSignal.throwIfAborted();
        return execute.call(toolDefinition, input, options);
      },
    } as ToolSet[string];
  }

  return guardedTools as TTools;
}

function wrapToolsWithSensitiveDataPolicy<TTools extends ToolSet | undefined>({
  tools,
  policy,
  label,
  userId,
  emailAccountId,
}: {
  tools: TTools;
  policy?: string | null;
  label: string;
  userId?: string;
  emailAccountId: string;
}): TTools {
  if (!tools || resolveSensitiveDataPolicy(policy) === "ALLOW") return tools;

  const protectedTools: ToolSet = { ...tools };

  for (const [toolName, toolDefinition] of Object.entries(protectedTools)) {
    const execute = toolDefinition.execute;
    if (!execute) continue;

    protectedTools[toolName] = {
      ...toolDefinition,
      execute(
        input: Parameters<NonNullable<typeof execute>>[0],
        options: Parameters<NonNullable<typeof execute>>[1],
      ) {
        const output = execute.call(toolDefinition, input, options);

        if (isAsyncIterable(output)) {
          return enforceSensitiveToolOutputStream({
            output,
            policy,
            label,
            toolName,
            userId,
            emailAccountId,
          });
        }

        return Promise.resolve(output).then((resolvedOutput) =>
          enforceSensitiveToolOutputPolicy({
            output: resolvedOutput,
            policy,
            logger,
            label: `${label}:${toolName}`,
            userId,
            emailAccountId,
          }),
        );
      },
    } as ToolSet[string];
  }

  return protectedTools as TTools;
}

async function* enforceSensitiveToolOutputStream({
  output,
  policy,
  label,
  toolName,
  userId,
  emailAccountId,
}: {
  output: AsyncIterable<unknown>;
  policy?: string | null;
  label: string;
  toolName: string;
  userId?: string;
  emailAccountId: string;
}) {
  for await (const item of output) {
    yield enforceSensitiveToolOutputPolicy({
      output: item,
      policy,
      logger,
      label: `${label}:${toolName}`,
      userId,
      emailAccountId,
    });
  }
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" && value !== null && Symbol.asyncIterator in value
  );
}

async function handleError(
  error: unknown,
  userId: string,
  userEmail: string,
  emailAccountId: string,
  label: string,
  modelName: string,
  hasUserApiKey: boolean,
  redactLogs = false,
) {
  const apiError = hasUserApiKey ? getAIApiCallError(error) : null;
  // Only the user's own key or model can be misconfigured in a way they fix.
  // On our key the same failures are operator problems, so they stay errors
  // and reach Sentry.
  const isUserModelUnavailable =
    !!apiError &&
    // Model calls only 404 when the model (or the endpoint serving it) is
    // gone, e.g. retired OpenRouter and Gemini models.
    (apiError.statusCode === 404 || isInvalidAIModelError(apiError));
  const isUserOutOfCredits =
    !!apiError &&
    (isInsufficientCreditsError(apiError) ||
      isGeminiSpendingCapError(apiError) ||
      isAnthropicInsufficientBalanceError(apiError));
  const isUserAiConfigError =
    !!apiError &&
    (isIncorrectAPIKeyError(apiError) ||
      isAPIKeyDeactivatedError(apiError) ||
      isUserModelUnavailable ||
      isUserOutOfCredits);

  const logContext = {
    ...getLlmErrorLogFields(error, redactLogs),
    userId,
    userEmail,
    emailAccountId,
    label,
    modelName,
  };
  if (isUserAiConfigError) {
    logger.warn("Error in LLM call", logContext);
  } else {
    logger.error("Error in LLM call", logContext);
  }

  const notifyUser = async (
    errorType: PersistedErrorType,
    errorMessage: string,
  ) => {
    markAsHandledUserKeyError(error);
    await addUserErrorMessageWithNotification({
      userId,
      userEmail,
      emailAccountId,
      errorType,
      errorMessage,
      logger,
    });
  };

  if (apiError && isIncorrectAPIKeyError(apiError)) {
    return await notifyUser(
      ErrorType.INCORRECT_API_KEY,
      "Your AI API key is invalid. Please update it in your settings.",
    );
  }

  if (isUserModelUnavailable) {
    await notifyUser(
      ErrorType.INVALID_AI_MODEL,
      "The AI model you specified does not exist or is unavailable. Please check your settings.",
    );
    const safeError = new SafeError(
      "The AI model you specified does not exist or is unavailable. Please update your AI settings.",
    );
    markAsHandledUserKeyError(safeError);
    throw safeError;
  }

  if (apiError && isAPIKeyDeactivatedError(apiError)) {
    return await notifyUser(
      ErrorType.API_KEY_DEACTIVATED,
      "Your AI API key has been deactivated. Please update it in your settings.",
    );
  }

  // Exhausted balances can arrive as retryable 429s, which apiError unwraps.
  if (isUserOutOfCredits) {
    return await notifyUser(
      ErrorType.INSUFFICIENT_CREDITS,
      "Your AI provider account has insufficient credits. Please add credits or update your API key in settings.",
    );
  }

  // With SDK retries disabled these arrive as raw provider errors rather
  // than RetryError wrappers, so classify them directly as well.
  const errorInfo = extractLLMErrorInfo(error);
  const rawApiError = getAIApiCallError(error);
  // A Gemini spending cap on our key is an operator problem, not the
  // user's quota, even though it also arrives as a 429.
  const isSpendingCap = !!rawApiError && isGeminiSpendingCapError(rawApiError);
  if (
    (RetryError.isInstance(error) && isAiQuotaExceededError(error)) ||
    ((errorInfo.isRateLimit || errorInfo.isInsufficientCredits) &&
      !isSpendingCap)
  ) {
    return await addUserErrorMessageWithNotification({
      userId,
      userEmail,
      emailAccountId,
      errorType: ErrorType.AI_QUOTA_ERROR,
      errorMessage:
        "Your AI provider has rejected requests due to rate limits or quota. Please check your provider account if this persists.",
      logger,
    });
  }
}

async function getCostControlledModelOptions({
  modelOptions,
  userEmail,
  userId,
  emailAccountId,
  label,
}: {
  modelOptions: SelectModel;
  userEmail: string;
  userId?: string;
  emailAccountId?: string;
  label: string;
}): Promise<SelectModel> {
  if (label === "assistant-chat") {
    return modelOptions;
  }

  const guard = await shouldForceNanoModel({
    userEmail,
    hasUserApiKey: modelOptions.hasUserApiKey,
    label,
    userId,
    emailAccountId,
  });

  if (!guard.shouldForce) {
    return modelOptions;
  }

  try {
    const nanoModelOptions = getModel(NO_USER_AI_FIELDS, "nano");
    const configuredNanoModel = getConfiguredRolePrimaryModel("nano");
    const isResolvedConfiguredNanoModel =
      !!configuredNanoModel &&
      nanoModelOptions.provider === configuredNanoModel.provider &&
      nanoModelOptions.modelName === configuredNanoModel.modelName;

    if (!isResolvedConfiguredNanoModel) {
      logger.warn(
        "Nano usage guard triggered but nano model is not available",
        {
          label,
          userId,
          emailAccountId,
          weeklySpendUsd: guard.weeklySpendUsd,
          weeklyLimitUsd: guard.weeklyLimitUsd,
          configuredProvider: configuredNanoModel?.provider,
          configuredModel: configuredNanoModel?.modelName,
          resolvedProvider: nanoModelOptions.provider,
          resolvedModel: nanoModelOptions.modelName,
        },
      );
      return modelOptions;
    }

    if (
      nanoModelOptions.provider === modelOptions.provider &&
      nanoModelOptions.modelName === modelOptions.modelName
    ) {
      return modelOptions;
    }

    logger.info("Switching to nano model due to weekly AI spend", {
      label,
      userId,
      emailAccountId,
      weeklySpendUsd: guard.weeklySpendUsd,
      weeklyLimitUsd: guard.weeklyLimitUsd,
      previousProvider: modelOptions.provider,
      previousModel: modelOptions.modelName,
      nextProvider: nanoModelOptions.provider,
      nextModel: nanoModelOptions.modelName,
    });

    return nanoModelOptions;
  } catch (error) {
    logger.error("Failed to resolve nano model during usage guard", {
      label,
      userId,
      emailAccountId,
      error,
    });
    return modelOptions;
  }
}

async function resolveModelCandidates({
  modelOptions,
  userEmail,
  userId,
  emailAccountId,
  label,
}: {
  modelOptions: SelectModel;
  userEmail: string;
  userId?: string;
  emailAccountId?: string;
  label: string;
}): Promise<{
  modelOptions: SelectModel;
  modelCandidates: ResolvedModel[];
}> {
  await assertTrialAiUsageAllowed({
    userEmail,
    hasUserApiKey: modelOptions.hasUserApiKey,
    label,
    userId,
    emailAccountId,
  });

  const effectiveModelOptions = await getCostControlledModelOptions({
    modelOptions,
    userEmail,
    userId,
    emailAccountId,
    label,
  });

  return {
    modelOptions: effectiveModelOptions,
    modelCandidates: getModelCandidates(effectiveModelOptions),
  };
}

function getModelCandidates(modelOptions: SelectModel): ResolvedModel[] {
  const primaryModel: ResolvedModel = {
    provider: modelOptions.provider,
    modelName: modelOptions.modelName,
    model: modelOptions.model,
    providerOptions: modelOptions.providerOptions,
  };

  return [primaryModel, ...modelOptions.fallbackModels];
}

function getResolvedModelKey({ provider, modelName }: ResolvedModel): string {
  return `${provider}:${modelName}`;
}

function getLlmErrorLogFields(error: unknown, redactLogs: boolean) {
  if (!redactLogs) return { error };

  const category = getLlmFallbackFailureCategory(error);
  return {
    error: "[redacted]",
    category:
      category === "unknown" && getAIApiCallError(error)
        ? "api_error"
        : category,
  };
}

function getLlmFallbackFailureCategory(
  error: unknown,
): LlmFallbackFailureCategory {
  if (isContentFilterRefusal(error)) return "content_filter";
  if (isStructuredOutputValidationError(error)) return "validation";

  const errorInfo = extractLLMErrorInfo(error);
  if (
    errorInfo.isRateLimit ||
    errorInfo.isInsufficientCredits ||
    (RetryError.isInstance(error) && isAiQuotaExceededError(error))
  ) {
    return "rate_limit";
  }
  if (isTransientNetworkError(error)) return "network";
  if (errorInfo.retryable) return "server_error";

  return "unknown";
}

function isStructuredOutputValidationError(error: unknown): boolean {
  const unwrappedError = (error as { error?: unknown })?.error ?? error;
  return (
    TypeValidationError.isInstance(unwrappedError) ||
    (NoObjectGeneratedError.isInstance(unwrappedError) &&
      TypeValidationError.isInstance(unwrappedError.cause))
  );
}

function shouldFallbackToNextModel(error: unknown): boolean {
  const unwrappedError = (error as { error?: unknown })?.error ?? error;

  if (RetryError.isInstance(error) && isAiQuotaExceededError(error)) {
    return true;
  }

  if (isContentFilterRefusal(error)) return true;

  if (isStructuredOutputValidationError(error)) return true;

  if (
    APICallError.isInstance(unwrappedError) &&
    isInvalidAIModelError(unwrappedError)
  ) {
    return true;
  }

  const llmErrorInfo = extractLLMErrorInfo(error);
  // Exhausted credits should not retry the same model, but another
  // provider's model may still have balance.
  if (llmErrorInfo.retryable || llmErrorInfo.isInsufficientCredits) {
    return true;
  }

  return isTransientNetworkError(error);
}

function buildSystemPromptCacheOverrides({
  protectedOptions,
  providerOptions,
  provider,
  cacheKey,
}: {
  protectedOptions: { instructions?: unknown; prompt?: unknown };
  providerOptions: LLMProviderOptions;
  provider: string;
  cacheKey: string;
}):
  | {
      messages: ModelMessage[];
      instructions: undefined;
      prompt: undefined;
      providerOptions: LLMProviderOptions;
    }
  | undefined {
  if (
    typeof protectedOptions.instructions !== "string" ||
    typeof protectedOptions.prompt !== "string"
  ) {
    return;
  }

  return {
    messages: buildCachedSystemMessages({
      system: protectedOptions.instructions,
      prompt: protectedOptions.prompt,
      provider,
    }),
    instructions: undefined,
    prompt: undefined,
    providerOptions: mergeProviderOptions(
      providerOptions,
      getSystemCacheProviderOptions(provider, { cacheKey }),
    ),
  };
}

function mergeProviderOptions(
  ...providerOptionsList: (LLMProviderOptions | undefined)[]
) {
  const merged: LLMProviderOptions = {};

  for (const options of providerOptionsList) {
    if (!options) continue;

    for (const [providerKey, value] of Object.entries(options)) {
      merged[providerKey] = {
        ...(merged[providerKey] || {}),
        ...value,
      };
    }
  }

  return merged;
}

function buildProviderOptions({
  provider,
  modelProviderOptions,
  requestProviderOptions,
  userId,
  label,
  emailAccountId,
}: {
  provider: string;
  modelProviderOptions?: LLMProviderOptions;
  requestProviderOptions?: LLMProviderOptions;
  userId?: string;
  label?: string;
  emailAccountId?: string;
}) {
  const mergedProviderOptions = mergeProviderOptions(
    commonOptions.providerOptions,
    modelProviderOptions,
    requestProviderOptions,
  );

  const withMetadata = withOpenRouterMetadata({
    provider,
    providerOptions: mergedProviderOptions,
    userId,
    label,
    emailAccountId,
  });

  return withMetadata;
}

function withOpenRouterMetadata({
  provider,
  providerOptions,
  userId,
  label,
  emailAccountId,
}: {
  provider: string;
  providerOptions: LLMProviderOptions;
  userId?: string;
  label?: string;
  emailAccountId?: string;
}) {
  if (provider !== Provider.OPENROUTER) return providerOptions;

  const openRouterOptions = providerOptions.openrouter || {};
  const nextOpenRouterOptions: Record<string, JSONValue> = {
    ...openRouterOptions,
  };

  let changed = false;

  if (
    userId &&
    !(typeof openRouterOptions.user === "string" && openRouterOptions.user)
  ) {
    nextOpenRouterOptions.user = userId;
    changed = true;
  }

  const openRouterTrace = isJsonObject(openRouterOptions.trace)
    ? openRouterOptions.trace
    : undefined;

  const nextTrace: Record<string, JSONValue> = {
    ...(openRouterTrace || {}),
  };
  let traceChanged = false;

  if (label && typeof nextTrace.trace_name !== "string") {
    nextTrace.trace_name = label;
    traceChanged = true;
  }

  if (label && typeof nextTrace.generation_name !== "string") {
    nextTrace.generation_name = label;
    traceChanged = true;
  }

  if (emailAccountId && typeof nextTrace.email_account_id !== "string") {
    nextTrace.email_account_id = emailAccountId;
    traceChanged = true;
  }

  if (traceChanged) {
    nextOpenRouterOptions.trace = nextTrace;
    changed = true;
  }

  if (!changed) return providerOptions;

  return {
    ...providerOptions,
    openrouter: nextOpenRouterOptions,
  };
}

function repairObjectText(text: string, label: string) {
  const attempt = createRepairAttemptState(text);
  let lastError: unknown;

  for (const candidate of getRepairCandidates(text)) {
    attempt.candidateKindsTried.push(candidate.kind);

    try {
      const repaired = jsonrepair(candidate.text);
      const normalized = normalizeRepairedObjectText(repaired);

      if (normalized) {
        attempt.successfulCandidateKind = candidate.kind;
        return { text: normalized.text, attempt };
      }
    } catch (error) {
      lastError = error;
    }
  }

  logger.warn("Failed to repair invalid JSON response", {
    label,
    length: text.length,
    startsWithQuote: /^[\s]*['"`]/.test(text),
    startsWithBrace: /^[\s]*\{/.test(text),
    startsWithBracket: /^[\s]*\[/.test(text),
    error: lastError,
  });

  return { text, attempt };
}

function getRepairCandidates(text: string) {
  const trimmed = text.trim();
  const unwrapped = unwrapQuotedJson(trimmed);
  const extracted = extractBalancedJsonRegions(trimmed);

  return dedupeRepairCandidates([
    { kind: "unwrapped", text: unwrapped },
    ...extracted.map((region) => ({
      kind: "extracted" as const,
      text: region,
    })),
    { kind: "trimmed", text: trimmed },
    { kind: "original", text },
  ]);
}

function extractBalancedJsonRegions(text: string): string[] {
  const regions: string[] = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (ch === "{" || ch === "[") {
      const region = walkBalancedJsonFrom(text, i);
      if (region) {
        regions.push(region);
        i += region.length;
        continue;
      }
    }
    i++;
  }

  return regions.sort((a, b) => {
    if (a.length !== b.length) return b.length - a.length;
    if (a[0] === b[0]) return 0;
    return a[0] === "{" ? -1 : 1;
  });
}

function walkBalancedJsonFrom(
  text: string,
  openIdx: number,
): string | undefined {
  const openChar = text[openIdx];
  const closeChar = openChar === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let stringChar: string | undefined;
  let escaped = false;

  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (inString) {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === stringChar) {
        inString = false;
        stringChar = undefined;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      inString = true;
      stringChar = ch;
      continue;
    }

    if (ch === "{" || ch === "[") {
      depth++;
    } else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) {
        if (ch !== closeChar) return;
        return text.slice(openIdx, i + 1);
      }
    }
  }
}

function unwrapQuotedJson(text: string) {
  if (text.length < 2) return;

  const wrapChar = text[0];
  const supportedWrapChars = new Set(["'", '"', "`"]);

  if (!supportedWrapChars.has(wrapChar) || text.at(-1) !== wrapChar) return;

  const inner = text.slice(1, -1).trim();

  if (!inner.startsWith("{") && !inner.startsWith("[")) return;

  return inner;
}

function normalizeRepairedObjectText(
  text: string,
): { text: string; kind: RepairResultKind } | undefined {
  const trimmed = text.trim();

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return { text: trimmed, kind: "object-or-array" };
  }

  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed !== "string") return;

    const inner = parsed.trim();
    if (inner.startsWith("{") || inner.startsWith("[")) {
      return { text: inner, kind: "string-wrapped-object-or-array" };
    }
  } catch {
    return;
  }
}

function createRepairAttemptState(text: string): RepairAttemptState {
  return {
    inputLength: text.length,
    inputFingerprint: hash(text) || "",
    startsWithQuote: /^[\s]*['"`]/.test(text),
    startsWithBrace: /^[\s]*\{/.test(text),
    startsWithBracket: /^[\s]*\[/.test(text),
    looksCodeFenced: /^[\s]*```/.test(text),
    candidateKindsTried: [],
  };
}

function buildRepairMetadata({
  attempt,
  label,
  provider,
  model,
}: {
  attempt: RepairAttemptState | undefined;
  label: string;
  provider: string;
  model: string;
}): LlmRepairMetadata | undefined {
  if (!attempt) return;

  return {
    attempted: true,
    successful: Boolean(attempt.successfulCandidateKind),
    label,
    provider,
    model,
    ...attempt,
  };
}

function dedupeRepairCandidates(
  candidates: Array<{ kind: RepairCandidateKind; text: string | undefined }>,
): Array<{ kind: RepairCandidateKind; text: string }> {
  const seen = new Set<string>();

  return candidates.flatMap((candidate) => {
    if (!candidate.text || seen.has(candidate.text)) return [];

    seen.add(candidate.text);
    return [{ kind: candidate.kind, text: candidate.text }];
  });
}

function getUsageMetadata(result: unknown): UsageMetadata {
  const stepCount = getStepCount(result);
  const toolCallCount = getToolCallCount(result);
  const perplexity = getObjectProperty(
    getObjectProperty(result, "providerMetadata"),
    "perplexity",
  );
  const perplexityCost = getFiniteNumber(getProperty(perplexity, "cost"));
  const providerCost =
    perplexityCost !== undefined
      ? {
          providerReportedCost: perplexityCost,
          providerCostSource: "perplexity_usage" as const,
          providerUpstreamInferenceCost: undefined,
        }
      : getOpenRouterProviderCost(result);

  return {
    stepCount,
    toolCallCount,
    providerRequestIds: getProviderRequestIds(result),
    providerReportedCost: providerCost.providerReportedCost,
    providerUpstreamInferenceCost: providerCost.providerUpstreamInferenceCost,
    providerCostSource: providerCost.providerCostSource,
  };
}

async function saveUsageWithMetadata({
  result,
  usage,
  userId,
  email,
  emailAccountId,
  provider,
  model,
  label,
  hasUserApiKey,
}: {
  result: unknown;
  usage: Parameters<typeof saveAiUsage>[0]["usage"];
  userId?: string;
  email: string;
  emailAccountId: string;
  provider: string;
  model: string;
  label: string;
  hasUserApiKey: boolean;
}) {
  const usageMetadata = getUsageMetadata(result);
  const perplexity = getObjectProperty(
    getObjectProperty(result, "providerMetadata"),
    "perplexity",
  );
  const resolvedModel = getProperty(perplexity, "model");

  await saveAiUsage({
    userId,
    email,
    emailAccountId,
    usage,
    provider,
    model:
      provider === "perplexity" && typeof resolvedModel === "string"
        ? resolvedModel
        : model,
    label,
    hasUserApiKey,
    providerReportedCost: usageMetadata.providerReportedCost,
    providerUpstreamInferenceCost: usageMetadata.providerUpstreamInferenceCost,
    providerCostSource: usageMetadata.providerCostSource,
    providerRequestIds: usageMetadata.providerRequestIds,
    stepCount: usageMetadata.stepCount,
    toolCallCount: usageMetadata.toolCallCount,
  });
}

function getProviderRequestIds(result: unknown): string[] | undefined {
  const requestIds = new Set<string>();

  for (const step of getObjectArrayProperty(result, "steps") ?? []) {
    addProviderRequestId(requestIds, step);
  }
  addProviderRequestId(requestIds, result);

  return requestIds.size > 0 ? [...requestIds] : undefined;
}

function addProviderRequestId(requestIds: Set<string>, result: unknown) {
  const response = getObjectProperty(result, "response");
  const id = getProperty(response, "id");

  if (typeof id === "string" && id) requestIds.add(id);
}

function getStepCount(result: unknown) {
  const steps = getObjectArrayProperty(result, "steps");
  if (!steps) return;

  return steps.length;
}

function getToolCallCount(result: unknown) {
  const steps = getObjectArrayProperty(result, "steps");
  if (!steps) {
    return getObjectArrayProperty(result, "toolCalls")?.length;
  }

  return steps.reduce((count, step) => {
    const toolCalls = getObjectArrayProperty(step, "toolCalls");
    return count + (toolCalls?.length ?? 0);
  }, 0);
}

function getOpenRouterProviderCost(result: unknown): {
  providerReportedCost?: number;
  providerUpstreamInferenceCost?: number;
  providerCostSource?: ProviderCostSource;
} {
  // The SDK's top-level providerMetadata only describes the final step, so
  // per-step usage is the source of truth for multi-step calls.
  const stepUsages = (getObjectArrayProperty(result, "steps") ?? [])
    .map(getOpenRouterUsage)
    .filter((usage) => usage !== null);

  if (stepUsages.length > 0) {
    return {
      providerReportedCost: sumDefined(stepUsages.map((usage) => usage.cost)),
      providerUpstreamInferenceCost: sumDefined(
        stepUsages.map((usage) => usage.upstreamInferenceCost),
      ),
      providerCostSource: "openrouter_step_usage_sum",
    };
  }

  const directUsage = getOpenRouterUsage(result);
  if (!directUsage) return {};

  return {
    providerReportedCost: directUsage.cost,
    providerUpstreamInferenceCost: directUsage.upstreamInferenceCost,
    providerCostSource: "openrouter_usage",
  };
}

function sumDefined(values: Array<number | undefined>) {
  const defined = values.filter((value) => value !== undefined);
  if (defined.length === 0) return;

  return defined.reduce((total, value) => total + value, 0);
}

function getOpenRouterUsage(value: unknown): {
  cost?: number;
  upstreamInferenceCost?: number;
} | null {
  const providerMetadata = getObjectProperty(value, "providerMetadata");
  const openRouterMetadata = getObjectProperty(providerMetadata, "openrouter");
  const usage = getObjectProperty(openRouterMetadata, "usage");
  const costDetails = getObjectProperty(usage, "costDetails");
  const cost = getFiniteNumber(getProperty(usage, "cost"));
  const upstreamInferenceCost = getFiniteNumber(
    getProperty(costDetails, "upstreamInferenceCost"),
  );

  if (cost === undefined && upstreamInferenceCost === undefined) return null;

  return { cost, upstreamInferenceCost };
}

function getObjectArrayProperty(value: unknown, key: string) {
  const property = getProperty(value, key);
  if (!Array.isArray(property)) return;

  return property.filter(
    (item): item is Record<string, unknown> =>
      typeof item === "object" && item !== null,
  );
}

function getObjectProperty(value: unknown, key: string) {
  const property = getProperty(value, key);
  if (
    typeof property !== "object" ||
    property === null ||
    Array.isArray(property)
  ) {
    return;
  }

  return property as Record<string, unknown>;
}

function getProperty(value: unknown, key: string) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return;
  }

  const record = value as Record<string, unknown>;
  return record[key];
}

function getFiniteNumber(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;

  if (typeof value === "string" && value) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
}

function isJsonObject(
  value: JSONValue | undefined,
): value is Record<string, JSONValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildLlmTelemetry({
  userEmail,
  userId,
  emailAccountId,
  label,
  provider,
  modelName,
}: {
  userEmail: string;
  userId?: string;
  emailAccountId?: string;
  label: string;
  provider: string;
  modelName: string;
}) {
  const posthogClient = getPosthogLlmClient();
  if (!posthogClient) return commonOptions.telemetry;

  const llmEvalsEnabled = isPosthogLlmEvalApproved(userEmail);
  let capturedInput: unknown;

  return {
    ...commonOptions.telemetry,
    functionId: label,
    recordInputs: llmEvalsEnabled,
    recordOutputs: llmEvalsEnabled,
    integrations: {
      onStart(event: unknown) {
        capturedInput = getTelemetryPrompt(event);
      },
      onEnd(event: unknown) {
        return captureAiGeneration(posthogClient, {
          distinctId: userEmail,
          provider,
          model: modelName,
          input: capturedInput ?? null,
          output: getTelemetryOutput(event),
          usage: toPosthogTokenUsage(event),
          privacyMode: !llmEvalsEnabled,
          stopReason: getTelemetryFinishReason(event),
          properties: {
            label,
            $ai_span_name: label,
            provider,
            model: modelName,
            emailAccountId,
            llmEvalsEnabled,
            ...(userId ? { userId } : {}),
          },
          onError: (error) => {
            logger.error("Failed to capture PostHog AI generation", {
              error,
              label,
            });
          },
        });
      },
    },
  };
}

function getTelemetryPrompt(event: unknown) {
  const messages = getProperty(event, "messages");
  const hasMessages = Array.isArray(messages) && messages.length > 0;
  const instructions =
    getProperty(event, "instructions") ?? getProperty(event, "system");
  const hasInstructions =
    typeof instructions === "string" && instructions.length > 0;
  const prompt = getProperty(event, "prompt");
  const hasPrompt = typeof prompt === "string" && prompt.length > 0;

  if (hasMessages && hasInstructions) {
    return { instructions, messages };
  }
  if (hasMessages) return messages;
  if (hasPrompt) return prompt;
  if (hasInstructions) return instructions;
  return null;
}

function getTelemetryOutput(event: unknown) {
  const object = getProperty(event, "object");
  if (object != null) return object;

  const text = getProperty(event, "text");
  const hasText = typeof text === "string" && text.length > 0;
  const toolCalls = getNonEmptyArrayProperty(event, "toolCalls");
  const toolResults = getNonEmptyArrayProperty(event, "toolResults");
  const content = getNonEmptyArrayProperty(event, "content");

  if (toolCalls || toolResults || content) {
    return {
      ...(hasText ? { text } : {}),
      ...(toolCalls ? { toolCalls } : {}),
      ...(toolResults ? { toolResults } : {}),
      ...(content ? { content } : {}),
    };
  }

  return hasText ? text : null;
}

function getNonEmptyArrayProperty(event: unknown, key: string) {
  const value = getProperty(event, key);
  if (!Array.isArray(value) || value.length === 0) return;
  return value;
}

function getTelemetryFinishReason(event: unknown) {
  const finishReason = getProperty(event, "finishReason");
  return typeof finishReason === "string" ? finishReason : undefined;
}

function toPosthogTokenUsage(event: unknown) {
  const usage = getObjectProperty(event, "usage");
  if (!usage) return;

  return {
    inputTokens: getFiniteNumber(getProperty(usage, "inputTokens")),
    outputTokens: getFiniteNumber(getProperty(usage, "outputTokens")),
    reasoningTokens: getFiniteNumber(
      getProperty(
        getObjectProperty(usage, "outputTokenDetails"),
        "reasoningTokens",
      ),
    ),
    cacheReadInputTokens: getFiniteNumber(
      getProperty(
        getObjectProperty(usage, "inputTokenDetails"),
        "cacheReadTokens",
      ),
    ),
  };
}
