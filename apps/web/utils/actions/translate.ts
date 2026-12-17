"use server";

import { actionClient } from "@/utils/actions/safe-action";
import { translateThreadBody } from "@/utils/actions/translate.validation";
import { translateThreadMessages } from "@/utils/ai/translate-thread";
import { createEmailProvider } from "@/utils/email/provider";

export const translateThreadAction = actionClient
  .metadata({ name: "translateThread" })
  .inputSchema(translateThreadBody)
  .action(
    async ({
      ctx: { emailAccountId, provider, logger },
      parsedInput: { messageIds, targetLanguage },
    }) => {
      const emailProvider = await createEmailProvider({
        emailAccountId,
        provider,
        logger,
      });
      return translateThreadMessages({
        emailAccountId,
        emailProvider,
        messageIds,
        targetLanguage,
      });
    },
  );
