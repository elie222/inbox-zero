import type { MessageMetadata } from "./messages";
import type { MailPredicate } from "./queries";

export type EffectiveMessage = MessageMetadata & {
  accountId: string;
  messageId: string;
  conversationId: string;
  pendingOperationIds: string[];
  bodyText?: string | null;
  snoozedUntilMs?: number | null;
};

export function messageMatchesPredicate(
  message: EffectiveMessage,
  predicate: MailPredicate,
  conversation?: EffectiveMessage[],
): boolean {
  switch (predicate.kind) {
    case "all":
      return predicate.predicates.every((child) =>
        messageMatchesPredicate(message, child, conversation),
      );
    case "any":
      return predicate.predicates.some((child) =>
        messageMatchesPredicate(message, child, conversation),
      );
    case "not":
      return !messageMatchesPredicate(
        message,
        predicate.predicate,
        conversation,
      );
    case "no_matching_message":
      return !(conversation ?? [message]).some((candidate) =>
        messageMatchesPredicate(candidate, predicate.predicate, conversation),
      );
    case "role":
      return message.roles.includes(predicate.role);
    case "mailbox":
      return messageMatchesMailbox(message, predicate.mailbox);
    case "read":
      return message.read === predicate.value;
    case "starred":
      return message.starred === predicate.value;
    case "inbox_section":
      return message.inboxSection === predicate.section;
    case "membership":
      if (predicate.accountId && message.accountId !== predicate.accountId) {
        return false;
      }
      if (predicate.membership === "folder") {
        return message.folderId === predicate.id;
      }
      if (predicate.membership === "label") {
        return message.labelIds.includes(predicate.id);
      }
      return message.categoryIds.includes(predicate.id);
    case "address":
      return addressMatches(
        message,
        predicate.field,
        predicate.value,
        predicate.match,
      );
    case "received":
      if (
        predicate.afterMs !== null &&
        message.receivedAtMs < predicate.afterMs
      ) {
        return false;
      }
      if (
        predicate.beforeMs !== null &&
        message.receivedAtMs >= predicate.beforeMs
      ) {
        return false;
      }
      return true;
    case "has_attachment":
      return message.hasAttachments === predicate.value;
    case "awaiting_reply":
      return conversationAwaitsReply(conversation ?? [message]);
    case "message":
      return predicate.ids.includes(message.messageId);
    case "text":
      return textMatches(
        message,
        predicate.field,
        predicate.value,
        predicate.match,
      );
    default: {
      const exhaustive: never = predicate;
      return exhaustive;
    }
  }
}

export function conversationMatchesPredicate(
  messages: EffectiveMessage[],
  predicate: MailPredicate,
): boolean {
  if (predicate.kind === "mailbox") {
    return conversationMatchesMailbox(messages, predicate.mailbox);
  }
  return messages.some((message) =>
    messageMatchesPredicate(message, predicate, messages),
  );
}

export function conversationIsUnread(
  messages: EffectiveMessage[],
  predicate: MailPredicate,
): boolean {
  return messages.some(
    (message) =>
      messageMatchesPredicate(message, predicate, messages) &&
      message.read === false,
  );
}

/**
 * True when the newest message that counts, leaving out drafts and anything in
 * Trash or Spam, was sent by the account. Ties go to the higher message id,
 * the same order the local store uses.
 */
export function conversationAwaitsReply(messages: EffectiveMessage[]): boolean {
  let latest: EffectiveMessage | undefined;
  for (const message of messages) {
    if (
      message.roles.includes("draft") ||
      message.roles.includes("trash") ||
      message.roles.includes("spam")
    )
      continue;
    if (
      !latest ||
      message.receivedAtMs > latest.receivedAtMs ||
      (message.receivedAtMs === latest.receivedAtMs &&
        message.messageId > latest.messageId)
    )
      latest = message;
  }
  return Boolean(latest?.roles.includes("sent"));
}

export function extractTextPredicates(
  predicate: MailPredicate,
): Array<Extract<MailPredicate, { kind: "text" }>> {
  if (predicate.kind === "text") return [predicate];
  if (predicate.kind === "all" || predicate.kind === "any") {
    return predicate.predicates.flatMap(extractTextPredicates);
  }
  if (predicate.kind === "not" || predicate.kind === "no_matching_message") {
    return extractTextPredicates(predicate.predicate);
  }
  return [];
}

function addressMatches(
  message: EffectiveMessage,
  field: "from" | "to" | "cc",
  value: string,
  match: "address" | "domain",
): boolean {
  const candidates =
    field === "from"
      ? [message.from]
      : field === "to"
        ? message.to
        : message.cc;
  const needle = value.toLowerCase();
  return candidates.some((candidate) => {
    const email = extractEmail(candidate).toLowerCase();
    if (match === "address")
      return email === needle || candidate.toLowerCase().includes(needle);
    const domain = email.split("@")[1] ?? "";
    return domain === needle || domain.endsWith(`.${needle}`);
  });
}

function textMatches(
  message: EffectiveMessage,
  field: "any" | "subject" | "body",
  value: string,
  match: "term" | "phrase",
): boolean {
  const haystacks =
    field === "subject"
      ? [message.subject]
      : field === "body"
        ? [message.bodyText ?? message.preview]
        : [
            message.subject,
            message.preview,
            message.bodyText ?? "",
            message.from,
          ];
  const needle = value.toLowerCase();
  return haystacks.some((haystack) => {
    const text = haystack.toLowerCase();
    if (match === "phrase") return text.includes(needle);
    return needle.split(/\s+/).every((term) => text.includes(term));
  });
}

function extractEmail(value: string): string {
  const start = value.indexOf("<");
  const end = value.indexOf(">", start + 1);
  if (start >= 0 && end > start) {
    return value.slice(start + 1, end).trim();
  }
  return value.trim();
}

function messageMatchesMailbox(
  message: EffectiveMessage,
  mailbox: Extract<MailPredicate, { kind: "mailbox" }>["mailbox"],
): boolean {
  switch (mailbox) {
    case "inbox":
      return message.roles.includes("inbox");
    case "sent":
      return message.roles.includes("sent");
    case "drafts":
      return message.roles.includes("draft");
    case "trash":
      return message.roles.includes("trash");
    case "spam":
      return message.roles.includes("spam");
    case "starred":
      return message.starred;
    case "archive":
      return (
        !message.roles.includes("inbox") &&
        !message.roles.includes("trash") &&
        !message.roles.includes("spam")
      );
    case "all":
      return (
        !message.roles.includes("trash") && !message.roles.includes("spam")
      );
    case "snoozed":
      return (message.snoozedUntilMs ?? 0) > Date.now();
  }
}

function conversationMatchesMailbox(
  messages: EffectiveMessage[],
  mailbox: Extract<MailPredicate, { kind: "mailbox" }>["mailbox"],
): boolean {
  if (messages.length === 0) return false;
  if (mailbox === "archive") {
    return messages.every((message) =>
      messageMatchesMailbox(message, "archive"),
    );
  }
  if (mailbox === "all") {
    return messages.every((message) => messageMatchesMailbox(message, "all"));
  }
  if (mailbox === "snoozed") {
    return messages.some((message) =>
      messageMatchesMailbox(message, "snoozed"),
    );
  }
  return messages.some((message) => messageMatchesMailbox(message, mailbox));
}
