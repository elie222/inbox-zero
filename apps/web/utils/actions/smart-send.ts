"use server";

import { actionClient } from "@/utils/actions/safe-action";
import { smartSendBody } from "@/utils/actions/smart-send.validation";
import { getSmartSendSuggestion } from "@/utils/smart-send/suggest";

export const getSmartSendTimeAction = actionClient
  .metadata({ name: "getSmartSendTime" })
  .inputSchema(smartSendBody)
  .action(async ({ ctx: { emailAccountId, logger }, parsedInput }) => {
    const suggestion = await getSmartSendSuggestion({
      emailAccountId,
      recipients: parsedInput.recipients,
      timeZone: parsedInput.timeZone,
      logger,
    });
    return { ...suggestion, sendAt: suggestion.sendAt.toISOString() };
  });
