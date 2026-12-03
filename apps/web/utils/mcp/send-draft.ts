import { z } from "zod";
import { createEmailProvider } from "@/utils/email/provider";
import { executeDurableEmailSend } from "@/utils/email/durable-email-send";
import { extractEmailAddress, splitRecipientList } from "@/utils/email";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import { ensureEmailSendingEnabled } from "@/utils/mail";
import { textToHtmlParagraphs } from "@/utils/string";
import type { Logger } from "@/utils/logger";

export const sendDraftInputShape = {
  ...mcpAccountSelectorShape,
  draftId: z
    .string()
    .trim()
    .min(1)
    .describe("Draft ID returned by create_draft."),
  confirmRecipients: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Every recipient of the draft (To, Cc and Bcc), comma-separated. Must match the draft exactly, as a guard against sending the wrong draft.",
    ),
  mutationId: z
    .string()
    .uuid()
    .optional()
    .describe("Reuse the same value (with queuedAt) when retrying a send."),
  queuedAt: z.number().int().nonnegative().optional(),
};

function addressSet(...values: Array<string | undefined>) {
  const set = new Set<string>();
  for (const value of values) {
    for (const part of splitRecipientList(value ?? "")) {
      const address = extractEmailAddress(part).trim().toLowerCase();
      if (!z.email().safeParse(address).success)
        throw new Error("Enter valid recipient email addresses.");
      set.add(address);
    }
  }
  return set;
}

export async function sendDraftForMcp({
  userId,
  draftId,
  confirmRecipients,
  mutationId,
  queuedAt,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  draftId: string;
  confirmRecipients: string;
  mutationId?: string;
  queuedAt?: number;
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

  const actual = addressSet(
    draft.headers.to,
    draft.headers.cc,
    draft.headers.bcc,
  );
  if (!addressSet(draft.headers.to).size)
    throw new Error("Draft has no recipient.");
  const expected = addressSet(confirmRecipients);
  if (
    expected.size !== actual.size ||
    ![...expected].every((address) => actual.has(address))
  )
    throw new Error("confirmRecipients does not match the draft's recipients.");

  const messageHtml =
    draft.textHtml || textToHtmlParagraphs(draft.textPlain ?? "");

  const outcome = await executeDurableEmailSend({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
    getEmailProvider: async () => provider,
    input: {
      mutationId: mutationId ?? crypto.randomUUID(),
      queuedAt: queuedAt ?? Date.now(),
      threadId: draft.threadId ?? null,
      messageIds: [],
      email: {
        to: draft.headers.to ?? "",
        cc: draft.headers.cc || undefined,
        bcc: draft.headers.bcc || undefined,
        subject: draft.subject,
        messageHtml,
        providerDraftId: draftId,
      },
    },
  });

  const sent =
    outcome.status === "applied" || outcome.status === "already_applied";
  return { emailAccount, draftId, sent, ...outcome };
}
