"use server";

import {
  blockSenderBody,
  unblockSenderBody,
} from "@/utils/actions/block.validation";
import { actionClient } from "@/utils/actions/safe-action";
import { createEmailProvider } from "@/utils/email/provider";
import { blockSender, unblockSender } from "@/utils/senders/block";

export const blockSenderAction = actionClient
  .metadata({ name: "blockSender" })
  .inputSchema(blockSenderBody)
  .action(
    async ({
      parsedInput: { value, kind },
      ctx: { emailAccountId, emailAccount, provider, logger },
    }) => {
      const emailProvider = await createEmailProvider({
        emailAccountId,
        provider,
        logger,
      });
      return blockSender({
        emailAccountId,
        ownEmail: emailAccount.email,
        emailProvider,
        value,
        kind,
        logger,
      });
    },
  );

export const unblockSenderAction = actionClient
  .metadata({ name: "unblockSender" })
  .inputSchema(unblockSenderBody)
  .action(
    async ({
      parsedInput: { id },
      ctx: { emailAccountId, provider, logger },
    }) => {
      const emailProvider = await createEmailProvider({
        emailAccountId,
        provider,
        logger,
      });
      return unblockSender({ emailAccountId, emailProvider, id, logger });
    },
  );
