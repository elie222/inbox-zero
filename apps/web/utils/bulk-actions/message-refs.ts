import { escapeODataString } from "@/utils/outlook/odata-escape";

/** A message and the conversation it belongs to, without its content. */
export type MessageRef = { id: string; threadId: string };

/**
 * Inbox messages for bulk work, listed as ids only so a large inbox costs a
 * few cheap list calls rather than one read per message.
 */
export type InboxMessageRefsQuery = {
  /** Received before this time. */
  before?: Date;
  /** Received at or after this time. */
  after?: Date;
  /** Only starred (Gmail) or flagged (Outlook) messages. */
  starred?: boolean;
  /** A sender address, or `@domain` for everyone at that domain. */
  from?: string;
  /**
   * Every folder rather than only the inbox (Gmail leaves out Spam and Trash
   * as its search does), e.g. for starred mail outside the inbox.
   */
  anyFolder?: boolean;
};

export type InboxMessageRefsPage = {
  messages: MessageRef[];
  nextPageToken?: string;
};

export const MAX_MESSAGE_REFS_PAGE_SIZE = 500;

/** The Graph collection the query lists. */
export function outlookRefsPath(query: InboxMessageRefsQuery): string {
  return query.anyFolder ? "/me/messages" : "/me/mailFolders/inbox/messages";
}

/** Gmail search for the query. Times are whole seconds, as Gmail reads them. */
export function gmailInboxRefsQuery(query: InboxMessageRefsQuery): string {
  const parts = query.anyFolder ? [] : ["in:inbox"];
  if (query.before)
    parts.push(`before:${Math.floor(query.before.getTime() / 1000)}`);
  if (query.after)
    parts.push(`after:${Math.floor(query.after.getTime() / 1000)}`);
  if (query.starred) parts.push("is:starred");
  if (query.from) parts.push(`from:(${gmailSender(query.from)})`);
  return parts.join(" ");
}

/**
 * Graph filter for the inbox folder (or every folder with `anyFolder`). A
 * domain has no exact `$filter` on the sender, so it is searched instead,
 * which Graph cannot combine with a filter.
 */
export function outlookInboxRefsRequest(query: InboxMessageRefsQuery): {
  filter?: string;
  search?: string;
} {
  const domain = query.from ? senderDomain(query.from) : null;
  if (domain) {
    if (query.before || query.after || query.starred)
      throw new Error(
        "Outlook can't combine a sender domain with other conditions.",
      );
    return { search: `"from:${domain.replaceAll('"', "")}"` };
  }

  const clauses: string[] = [];
  if (query.before)
    clauses.push(`receivedDateTime lt ${query.before.toISOString()}`);
  if (query.after)
    clauses.push(`receivedDateTime ge ${query.after.toISOString()}`);
  if (query.starred) clauses.push("flag/flagStatus eq 'flagged'");
  if (query.from)
    clauses.push(
      `from/emailAddress/address eq '${escapeODataString(query.from.trim().toLowerCase())}'`,
    );
  return clauses.length ? { filter: clauses.join(" and ") } : {};
}

/** `@example.com` or `example.com` as a bare domain, or null for an address. */
export function senderDomain(from: string): string | null {
  const value = from.trim().toLowerCase();
  if (value.startsWith("@")) return value.slice(1) || null;
  return value.includes("@") ? null : value || null;
}

function gmailSender(from: string) {
  const domain = senderDomain(from);
  // Gmail treats a bare domain in from: as "anyone at that domain".
  return (domain ?? from.trim()).replaceAll(/[()"]/g, "");
}
