import type { DraftContent } from "@inboxzero/mail-core/drafts";
import { splitRecipientList } from "@/utils/email";
import type { SendEmailBody } from "@/utils/types/mail";
import type { ComposeAttachmentReference } from "@/utils/mail-engine/reply-drafts";

export function sendEmailToDraftContent(
  email: SendEmailBody,
  conversationId?: string,
  providerDraftMessageIds: string[] = [],
  attachments: ComposeAttachmentReference[] = [],
): DraftContent {
  return {
    ...(email.from ? { from: email.from } : {}),
    to: splitRecipientList(email.to).slice(0, 100),
    cc: splitRecipientList(email.cc ?? "").slice(0, 100),
    bcc: splitRecipientList(email.bcc ?? "").slice(0, 100),
    subject: email.subject,
    editableHtml: email.messageHtml,
    quotedHtml: "",
    ...(conversationId ? { conversationId } : {}),
    ...(email.providerDraftId
      ? { providerDraftId: email.providerDraftId }
      : {}),
    ...(email.replacesDraftOfSession
      ? { replacesDraftOfSession: email.replacesDraftOfSession }
      : {}),
    ...(providerDraftMessageIds.length
      ? {
          providerDraftMessageIds: draftMessageIdsForDelivery(
            providerDraftMessageIds,
          ),
        }
      : {}),
    // Restoring the send for editing lists these without asking the mailbox.
    ...(attachments.length
      ? { clientState: JSON.stringify({ attachments }) }
      : {}),
  };
}

// The server keeps at most 50 IDs. The opened message can still be visible
// after reload even when Gmail has rotated it through many autosaves.
export function draftMessageIdsForDelivery(ids: string[], openedId?: string) {
  const recent = ids.slice(-50);
  if (!openedId || recent.includes(openedId)) return recent;
  return [openedId, ...recent.slice(-49)];
}
