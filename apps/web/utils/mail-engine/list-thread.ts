import {
  getConversationParticipants,
  type ConversationSummary,
} from "@inboxzero/mail-core/queries";
import type {
  MailboxRole,
  MessageMetadata,
} from "@inboxzero/mail-core/messages";
import type { ParticipantMessage } from "@/app/(app)/[emailAccountId]/mail/thread-participants";
import type { ListThread } from "@/app/(app)/[emailAccountId]/mail/types";
import { isIgnoredSender } from "@/utils/filter-ignored-senders";
import type { CombinedListThread } from "@/utils/threads/load-combined";

const ROLE_LABEL: Record<MailboxRole, string> = {
  inbox: "INBOX",
  sent: "SENT",
  draft: "DRAFT",
  trash: "TRASH",
  spam: "SPAM",
};

export function conversationSummaryToListThread(
  conversation: ConversationSummary,
  account?: CombinedListThread["account"],
): ListThread {
  const date = new Date(conversation.latestMessageAtMs).toISOString();
  const labelIds = conversationLabelIds(conversation);
  const nonDraftLabels = labelIds.filter((label) => label !== ROLE_LABEL.draft);
  const participants = getConversationParticipants(conversation);
  const messages = participants.map(({ from, to, isDraft }, index) => ({
    id: `${conversation.key.conversationId}:p:${index}`,
    threadId: conversation.key.conversationId,
    snippet: conversation.preview,
    subject: conversation.subject,
    date,
    internalDate: String(conversation.latestMessageAtMs),
    labelIds: isDraft ? labelIds : nonDraftLabels,
    parentFolderId: undefined,
    hasAttachment: conversation.hasAttachments,
    headers: {
      from,
      to,
      date,
      subject: conversation.subject,
    },
  }));
  const hasDraft = labelIds.includes(ROLE_LABEL.draft);
  const thread = {
    hasDraft,
    // The preview comes from the last message. Older snapshots only identify drafts at thread level.
    previewMayBeDraft:
      conversation.messageParticipants?.at(-1)?.isDraft ?? hasDraft,
    id: conversation.key.conversationId,
    messageIds: messages.map((message) => message.id),
    snippet: conversation.preview,
    plan: undefined,
    plans: [],
    participantMessages: undefined,
    messages,
  };
  return account ? { ...thread, account } : thread;
}

// Sender headers can influence display names, never message counts or actions.
export function getListParticipantMessages(
  thread: Pick<ListThread, "messages" | "participantMessages" | "hasDraft">,
) {
  const messages: ParticipantMessage[] = [
    ...(thread.participantMessages ?? []),
    ...thread.messages,
  ];
  const hasUnidentifiedDraft =
    thread.hasDraft &&
    !messages.some((message) => message.labelIds?.includes(ROLE_LABEL.draft));
  const participants = messages.filter(({ headers, labelIds }) => {
    if (labelIds?.includes(ROLE_LABEL.draft)) return true;
    // A blank sender can carry the only known recipient in an older snapshot.
    if (!headers.from.trim())
      return Boolean(hasUnidentifiedDraft && headers.to.trim());
    return !isIgnoredSender(headers.from);
  });
  return participants.length ? participants : messages;
}

export function conversationLabelIds(conversation: ConversationSummary) {
  return messageLabelIds({
    labelIds: conversation.labelIds,
    read: !conversation.unread,
    roles: conversation.roles,
    starred: conversation.starred,
  });
}

export function messageLabelIds(
  metadata: Pick<MessageMetadata, "labelIds" | "read" | "roles" | "starred">,
) {
  return [
    ...metadata.roles.map((role) => ROLE_LABEL[role]),
    ...(!metadata.read ? ["UNREAD"] : []),
    ...(metadata.starred ? ["STARRED"] : []),
    ...metadata.labelIds,
  ];
}
