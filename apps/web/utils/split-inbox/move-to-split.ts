import { senderDomain } from "@/utils/bulk-actions/message-refs";
import { extractEmailAddress, isSameEmailAddress } from "@/utils/email";
import type { EmailProvider } from "@/utils/email/types";
import { SafeError } from "@/utils/error";
import { isMicrosoftProvider } from "@/utils/email/provider-types";
import { parseBlockTarget } from "@/utils/senders/block-target";
import { setThreadSplitOverrides } from "@/utils/split-inbox/thread-overrides";

// Superhuman's "Move to Important" and "Move to Other", for a conversation,
// its sender or the sender's domain. The move is written to the mailbox
// itself (Gmail's importance marker, Outlook's Focused and Other), which both
// the server's split queries and the local mail engine read. A moved
// conversation is also recorded, so mail that arrives in it later is sorted
// the same way (see thread-overrides.ts) and the provider's classifier can't
// take it back. Senders and domains get a rule for their future mail.

export const SPLIT_TARGETS = ["important", "other"] as const;
export type SplitTarget = (typeof SPLIT_TARGETS)[number];

export const MOVE_SCOPES = ["thread", "sender", "domain"] as const;
export type MoveScope = (typeof MOVE_SCOPES)[number];

/** Existing inbox mail a sender or domain move re-sorts in one call. */
export const MAX_EXISTING_MESSAGES = 2000;
const REFS_PAGE_SIZE = 500;

export type MoveToSplitResult = {
  target: SplitTarget;
  scope: MoveScope;
  /** The address or `@domain` a sender or domain move applies to. */
  from?: string;
  /** Messages re-sorted now. */
  movedMessages: number;
  /** A sender or domain had more inbox mail than one call re-sorts. */
  more: boolean;
};

export async function moveToSplit({
  emailAccountId,
  emailProvider,
  ownerEmail,
  target,
  scope,
  threadId,
  sender,
}: {
  emailAccountId: string;
  emailProvider: EmailProvider;
  ownerEmail: string;
  target: SplitTarget;
  scope: MoveScope;
  /** The conversation, and where a sender or domain is read from. */
  threadId?: string;
  /** An address or domain, instead of reading it from the conversation. */
  sender?: string;
}): Promise<MoveToSplitResult> {
  const important = target === "important";

  if (scope === "thread") {
    if (!threadId) throw new SafeError("Choose a conversation to move.");
    const messages = await emailProvider.getThreadMessages(threadId);
    const ids = messages.map((message) => message.id).filter(Boolean);
    if (!ids.length) throw new SafeError("Conversation not found.");
    await emailProvider.setMessagesImportance(ids, important);
    await setThreadSplitOverrides({
      emailAccountId,
      overrides: [{ threadId, important }],
    });
    return { target, scope, movedMessages: ids.length, more: false };
  }

  const address =
    sender?.trim() ||
    (threadId
      ? await getConversationSender(emailProvider, threadId, ownerEmail)
      : null);
  if (!address) throw new SafeError("Couldn't tell who sent this.");
  const from = resolveSenderRule(address, scope);
  if (!from) throw new SafeError("That isn't an email address or domain.");
  if (scope === "domain") assertMovableDomain(from, ownerEmail, emailProvider);

  await emailProvider.setSenderImportance({ from, important });

  const ids: string[] = [];
  let pageToken: string | undefined;
  let more = false;
  do {
    const page = await emailProvider.listInboxMessageRefs({
      from,
      pageToken,
      maxResults: REFS_PAGE_SIZE,
    });
    ids.push(...page.messages.map((message) => message.id));
    pageToken = page.nextPageToken;
    if (ids.length >= MAX_EXISTING_MESSAGES) {
      more = Boolean(pageToken) || ids.length > MAX_EXISTING_MESSAGES;
      break;
    }
  } while (pageToken);

  const moved = ids.slice(0, MAX_EXISTING_MESSAGES);
  if (moved.length) await emailProvider.setMessagesImportance(moved, important);
  return { target, scope, from, movedMessages: moved.length, more };
}

/**
 * A domain rule applies to every sender there, so, as with Block domain, a
 * shared mail domain (gmail.com) and the account's own domain are refused:
 * moving one would re-sort mail from everyone with an address there. On
 * Outlook, where a domain matches "@domain" as text, so is any domain that
 * starts one of those.
 */
function assertMovableDomain(
  from: string,
  ownerEmail: string,
  emailProvider: EmailProvider,
) {
  const parsed = parseBlockTarget(from, {
    kind: "domain",
    ownEmail: ownerEmail,
    matchesLongerDomains: isMicrosoftProvider(emailProvider.name),
  });
  if (parsed.ok) return;
  if (parsed.reason === "shared_domain")
    throw new SafeError(
      `${from.slice(1)} is a shared mail domain. Move the sender instead.`,
    );
  if (parsed.reason === "own")
    throw new SafeError(
      "Your own domain can't be moved as a whole. Move the sender instead.",
    );
}

/**
 * What a sender or domain rule matches: the address itself, or `@domain`.
 * Returns null for input that is neither.
 */
export function resolveSenderRule(
  value: string,
  scope: Exclude<MoveScope, "thread">,
): string | null {
  const trimmed = value.trim().toLowerCase();
  const domainOnly = senderDomain(trimmed);
  if (domainOnly) {
    if (scope === "sender") return null;
    return isDomain(domainOnly) ? `@${domainOnly}` : null;
  }
  const address = extractEmailAddress(trimmed)?.toLowerCase();
  if (!address?.includes("@")) return null;
  if (scope === "sender") return address;
  const domain = address.split("@").at(-1) ?? "";
  return isDomain(domain) ? `@${domain}` : null;
}

/** The latest sender in the conversation who isn't the mailbox owner. */
export async function getConversationSender(
  emailProvider: EmailProvider,
  threadId: string,
  ownerEmail: string,
): Promise<string | null> {
  const messages = await emailProvider.getThreadMessages(threadId);
  for (const message of [...messages].reverse()) {
    const address = extractEmailAddress(message.headers.from ?? "");
    if (address && !isSameEmailAddress(address, ownerEmail))
      return address.toLowerCase();
  }
  return null;
}

function isDomain(value: string) {
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(value);
}
