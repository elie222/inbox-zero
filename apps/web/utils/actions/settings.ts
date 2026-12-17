"use server";

import { generateText } from "ai";
import { actionClient } from "@/utils/actions/safe-action";
import {
  saveAiSettingsBody,
  saveDecisionModelSettingsBody,
  saveSensitiveDataPolicyBody,
  saveEmailUpdateSettingsBody,
  saveDigestScheduleBody,
  updateDigestItemsBody,
  toggleDigestBody,
} from "@/utils/actions/settings.validation";
import { DEFAULT_PROVIDER, Provider } from "@/utils/llms/config";
import prisma from "@/utils/prisma";
import { actionClientUser } from "@/utils/actions/safe-action";
import { clearSpecificErrorMessages, ErrorType } from "@/utils/error-messages";
import {
  getAIApiCallError,
  isIncorrectAPIKeyError,
  isInvalidAIModelError,
  SafeError,
} from "@/utils/error";
import type { Logger } from "@/utils/logger";
import { getModel } from "@/utils/llms/model";
import { env } from "@/env";
import { isSensitiveDataPolicyLocked } from "@/utils/dlp/policy.server";
import {
  saveDigestSchedule,
  toggleDigest,
  updateDigestItems,
} from "@/utils/digest/settings";

export const updateEmailSettingsAction = actionClient
  .metadata({ name: "updateEmailSettings" })
  .inputSchema(saveEmailUpdateSettingsBody)
  .action(
    async ({
      ctx: { emailAccountId },
      parsedInput: { statsEmailFrequency, summaryEmailFrequency },
    }) => {
      await prisma.emailAccount.update({
        where: { id: emailAccountId },
        data: {
          statsEmailFrequency,
          summaryEmailFrequency,
        },
      });
    },
  );

export const updateAiSettingsAction = actionClientUser
  .metadata({ name: "updateAiSettings" })
  .inputSchema(saveAiSettingsBody)
  .action(
    async ({
      ctx: { userId, logger },
      parsedInput: { aiProvider, aiModel, aiApiKey },
    }) => {
      if (env.NEXT_PUBLIC_AI_MODEL_SETTINGS_DISABLED) {
        throw new SafeError("AI model settings are managed by the deployment.");
      }

      if (aiProvider === Provider.AZURE && !env.AZURE_RESOURCE_NAME) {
        throw new Error(
          "Azure provider requires AZURE_RESOURCE_NAME to be configured on the server",
        );
      }

      const providedAiApiKey = aiApiKey?.trim() || null;

      let nextAiApiKey: string | null = providedAiApiKey;

      if (!nextAiApiKey && aiProvider !== DEFAULT_PROVIDER) {
        const existingUser = await prisma.user.findUnique({
          where: { id: userId },
          select: { aiProvider: true, aiApiKey: true },
        });

        if (!existingUser) throw new SafeError("User not found");

        nextAiApiKey =
          existingUser.aiProvider === aiProvider ? existingUser.aiApiKey : null;

        if (!nextAiApiKey) {
          throw new SafeError("You must provide an API key for this provider");
        }
      }

      if (aiProvider !== DEFAULT_PROVIDER && nextAiApiKey) {
        await assertAiModelAvailable({
          aiProvider,
          aiModel,
          aiApiKey: nextAiApiKey,
          logger,
        });
      }

      const result = await prisma.user.updateMany({
        where: { id: userId },
        data:
          aiProvider === DEFAULT_PROVIDER
            ? { aiProvider: null, aiModel: null, aiApiKey: null }
            : { aiProvider, aiModel, aiApiKey: nextAiApiKey },
      });

      if (result.count === 0) {
        throw new SafeError("User not found");
      }

      // Clear AI-related error messages when user updates their settings
      // This allows them to be notified again if the new settings are also invalid
      await clearSpecificErrorMessages({
        userId,
        errorTypes: [
          ErrorType.INCORRECT_API_KEY,
          ErrorType.INVALID_AI_MODEL,
          ErrorType.API_KEY_DEACTIVATED,
          ErrorType.AI_QUOTA_ERROR,
          ErrorType.INSUFFICIENT_CREDITS,
          // Legacy keys for old stored errors
          ErrorType.INCORRECT_OPENAI_API_KEY,
          ErrorType.OPENAI_API_KEY_DEACTIVATED,
          ErrorType.ANTHROPIC_INSUFFICIENT_BALANCE,
        ],
        logger,
      });
    },
  );

export const updateDecisionModelSettingsAction = actionClientUser
  .metadata({ name: "updateDecisionModelSettings" })
  .inputSchema(saveDecisionModelSettingsBody)
  .action(
    async ({ ctx: { userId }, parsedInput: { decisionModelEnabled } }) => {
      if (env.NEXT_PUBLIC_AI_MODEL_SETTINGS_DISABLED) {
        throw new SafeError("AI model settings are managed by the deployment.");
      }

      await prisma.user.update({
        where: { id: userId },
        data: { decisionModelEnabled },
      });
    },
  );

export const updateSensitiveDataPolicyAction = actionClient
  .metadata({ name: "updateSensitiveDataPolicy" })
  .inputSchema(saveSensitiveDataPolicyBody)
  .action(
    async ({
      ctx: { emailAccountId },
      parsedInput: { sensitiveDataPolicy },
    }) => {
      if (isSensitiveDataPolicyLocked()) {
        throw new SafeError(
          "Sensitive data protection is managed by the deployment.",
        );
      }

      await prisma.emailAccount.update({
        where: { id: emailAccountId },
        data: { sensitiveDataPolicy },
      });
    },
  );

export const updateDigestScheduleAction = actionClient
  .metadata({ name: "updateDigestSchedule" })
  .inputSchema(saveDigestScheduleBody)
  .action(({ ctx: { emailAccountId, userId }, parsedInput }) =>
    saveDigestSchedule({ emailAccountId, userId, input: parsedInput }),
  );

export const updateDigestItemsAction = actionClient
  .metadata({ name: "updateDigestItems" })
  .inputSchema(updateDigestItemsBody)
  .action(
    async ({
      ctx: { emailAccountId, userId, logger },
      parsedInput: { ruleDigestPreferences },
    }) => {
      const result = await updateDigestItems({
        emailAccountId,
        userId,
        logger,
        ruleDigestPreferences,
      });
      // The page shows one message, so a rule that could not be changed
      // fails the save as it did before outcomes were reported per rule.
      if (result.rules.some(({ outcome }) => outcome === "failed"))
        throw new SafeError(
          "Some rules could not be updated. Reload the page and try again.",
        );
      return result;
    },
  );

export const toggleDigestAction = actionClient
  .metadata({ name: "toggleDigest" })
  .inputSchema(toggleDigestBody)
  .action(
    ({
      ctx: { emailAccountId, userId },
      parsedInput: { enabled, timeOfDay },
    }) => toggleDigest({ emailAccountId, userId, enabled, timeOfDay }),
  );

// A typo in a custom model name otherwise only shows up later, as failed or
// empty AI runs. Only definite model or key errors block the save; anything
// else (rate limits, outages) is not the user's settings.
async function assertAiModelAvailable({
  aiProvider,
  aiModel,
  aiApiKey,
  logger,
}: {
  aiProvider: string;
  aiModel: string;
  aiApiKey: string;
  logger: Logger;
}) {
  const { model, modelName, providerOptions } = getModel(
    { aiProvider, aiModel: aiModel || null, aiApiKey },
    "default",
  );

  try {
    await generateText({
      model,
      providerOptions,
      prompt: "Reply with OK.",
      maxOutputTokens: 16,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    const apiError = getAIApiCallError(error);

    if (apiError && isIncorrectAPIKeyError(apiError)) {
      throw new SafeError(
        "The provider rejected this API key. Check the key and try again.",
      );
    }

    if (
      apiError &&
      (apiError.statusCode === 404 || isInvalidAIModelError(apiError))
    ) {
      throw new SafeError(
        `The provider doesn't recognize the model "${modelName}". Check the model name and try again.`,
      );
    }

    logger.warn("Could not verify AI model settings", {
      error,
      provider: aiProvider,
      modelName,
    });
  }
}
