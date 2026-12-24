import {
  canonicalizeEmailAddress,
  extractNameFromEmail,
  splitRecipientList,
} from "@/utils/email";
import { GmailLabel } from "@/utils/gmail/label";
import type { ParsedMessageHeaders } from "@/utils/types";

export type ParticipantMessage = {
  headers: Pick<ParsedMessageHeaders, "from" | "to">;
  labelIds?: string[] | null;
};

export function getThreadParticipantNames(
  messages: ParticipantMessage[],
  userEmail: string,
  /** Shown in place of the account owner's own name. */
  meLabel: string,
) {
  const normalizedUserEmail = canonicalizeEmailAddress(userEmail);
  const senders = new Map<string, string>();
  const nonDraftMessages = messages.filter(
    (message) => !message.labelIds?.includes(GmailLabel.DRAFT),
  );

  for (const message of nonDraftMessages) {
    addParticipant(
      senders,
      message.headers?.from,
      normalizedUserEmail,
      meLabel,
    );
  }

  const hasOnlyAccountOwnerAsSender =
    senders.size === 1 && senders.has(normalizedUserEmail);
  if (senders.size > 0 && !hasOnlyAccountOwnerAsSender) {
    return [...senders.values()];
  }

  const recipients = new Map<string, string>();
  const recipientMessages = senders.size > 0 ? nonDraftMessages : messages;
  for (const message of recipientMessages) {
    for (const recipient of splitRecipientList(message.headers?.to ?? "")) {
      addParticipant(recipients, recipient, normalizedUserEmail, meLabel);
    }
  }
  // An outgoing-only thread should name the other side, not "me".
  recipients.delete(normalizedUserEmail);

  return recipients.size ? [...recipients.values()] : [...senders.values()];
}

function addParticipant(
  participants: Map<string, string>,
  header: string | undefined,
  normalizedUserEmail: string,
  meLabel: string,
) {
  if (!header) return;
  const email = canonicalizeEmailAddress(header);
  const key = email || header.trim().toLowerCase();
  if (!key || participants.has(key)) return;

  const name =
    email && email === normalizedUserEmail
      ? meLabel
      : extractNameFromEmail(header) || email;
  if (name) participants.set(key, name);
}
