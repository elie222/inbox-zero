"use server";

import { actionClient } from "@/utils/actions/safe-action";
import {
  getReplySuggestionsBody,
  writeWithAiBody,
} from "@/utils/actions/ai-compose.validation";
import { writeWithAi } from "@/utils/ai/compose/write-with-ai";
import { getReplySuggestions } from "@/utils/ai/reply/instant-replies";
import { createEmailProvider } from "@/utils/email/provider";

export const writeWithAiAction = actionClient
  .metadata({ name: "writeWithAi" })
  .inputSchema(writeWithAiBody)
  .action(
    async ({
      ctx: { emailAccountId, provider, logger },
      parsedInput: { instruction, draftText, selectedText, threadId },
    }) => {
      const emailProvider = threadId
        ? await createEmailProvider({ emailAccountId, provider, logger })
        : null;
      return writeWithAi({
        emailAccountId,
        emailProvider,
        instruction,
        draftText,
        selectedText,
        threadId,
        logger,
      });
    },
  );

// Called by the open conversation when it is shown, never from a webhook, so
// only conversations the user actually reads cost a model call.
export const getReplySuggestionsAction = actionClient
  .metadata({ name: "getReplySuggestions" })
  .inputSchema(getReplySuggestionsBody)
  .action(
    async ({
      ctx: { emailAccountId, provider, logger },
      parsedInput: { threadId },
    }) => {
      const emailProvider = await createEmailProvider({
        emailAccountId,
        provider,
        logger,
      });
      return getReplySuggestions({
        emailAccountId,
        emailProvider,
        threadId,
        logger,
      });
    },
  );
