"use server";

import { actionClient } from "@/utils/actions/safe-action";
import { setThreadsMutedBody } from "@/utils/actions/mute.validation";
import { createEmailProvider } from "@/utils/email/provider";
import {
  clearMutedThreads,
  getOrCreateMutedLabel,
  recordMutedThreads,
} from "@/utils/mute/mute";

// The mail screen changes the mailbox through the local mail engine, so
// Shift+M stays optimistic and Z undoes it. These actions add what the engine
// cannot: the Muted label's id, created the first time, and the record that
// incoming-mail processing looks up.

export const getMutedLabelAction = actionClient
  .metadata({ name: "getMutedLabel" })
  .action(async ({ ctx: { emailAccountId, provider, logger } }) => {
    const emailProvider = await createEmailProvider({
      emailAccountId,
      provider,
      logger,
    });
    const label = await getOrCreateMutedLabel(emailProvider);
    return { id: label.id, name: label.name };
  });

export const setThreadsMutedAction = actionClient
  .metadata({ name: "setThreadsMuted" })
  .inputSchema(setThreadsMutedBody)
  .action(
    async ({
      ctx: { emailAccountId, logger },
      parsedInput: { threadIds, muted },
    }) => {
      if (muted) await recordMutedThreads({ emailAccountId, threadIds });
      else await clearMutedThreads({ emailAccountId, threadIds });
      logger.info(muted ? "Muted conversations" : "Unmuted conversations", {
        count: threadIds.length,
      });
    },
  );
