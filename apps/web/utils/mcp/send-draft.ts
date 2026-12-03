import { z } from "zod";
import { createEmailProvider } from "@/utils/email/provider";
import { executeDurableEmailSend } from "@/utils/email/durable-email-send";
import { extractEmailAddress, splitRecipientList } from "@/utils/email";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import { ensureEmailSendingEnabled } from "@/utils/mail";
import type { Logger } from "@/utils/logger";

export const sendDraftInputShape = {
  ...mcpAccountSelectorShape,
  draftId: z
    .string()
    .trim()
    .min(1)
    .describe("Draft ID returned by create_draft."),
  confirmTo: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Primary recipient email address of the draft. Must match the draft's To field, as a guard against sending the wrong draft.",
    ),
};

function addresses(value: string | undefined) {
  return splitRecipientList(value ?? "")
    .map((r) => extractEmailAddress(r).toLowerCase())
    .filter(Boolean);
}

export async function sendDraftForMcp({
  userId,
  draftId,
  confirmTo,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  draftId: string;
  confirmTo: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  ensureEmailSendingEnabled();
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const provider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });
  const draft = await provider.getDraft(draftId);
  if (!draft) throw new Error("Draft not found in the selected mailbox.");

  const to = addresses(draft.headers.to);
  if (!to.length) throw new Error("Draft has no recipient.");
  const expected = addresses(confirmTo);
  if (
    expected.length !== to.length ||
    !expected.every((address) => to.includes(address))
  )
    throw new Error("confirmTo does not match the draft's To field.");

  const outcome = await executeDurableEmailSend({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
    getEmailProvider: async () => provider,
    input: {
      mutationId: crypto.randomUUID(),
      queuedAt: Date.now(),
      threadId: draft.threadId ?? null,
      messageIds: [],
      email: {
        to: draft.headers.to ?? "",
        cc: draft.headers.cc || undefined,
        subject: draft.subject,
        messageHtml: draft.textHtml ?? draft.textPlain ?? "",
        providerDraftId: draftId,
      },
    },
  });

  return { emailAccount, draftId, sent: true, ...outcome };
}
