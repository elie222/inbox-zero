"use server";

import { actionClient } from "@/utils/actions/safe-action";
import { summarizeThreadBody } from "@/utils/actions/thread-summary.validation";
import { createEmailProvider } from "@/utils/email/provider";
import { getThreadSummary } from "@/utils/thread-summary/get-thread-summary";

export const summarizeThreadAction = actionClient
  .metadata({ name: "summarizeThread" })
  .inputSchema(summarizeThreadBody)
  .action(
    async ({
      ctx: { emailAccountId, provider, logger },
      parsedInput: { threadId, lastMessageId },
    }) => {
      const emailProvider = await createEmailProvider({
        emailAccountId,
        provider,
        logger,
      });
      return getThreadSummary({
        emailAccountId,
        emailProvider,
        threadId,
        knownLastMessageId: lastMessageId,
        automatic: true,
      });
    },
  );
