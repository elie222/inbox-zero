import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { GmailLabel } from "@/utils/gmail/label";
import type { ThreadsQuery } from "@/utils/threads/validation";

// Superhuman's list filters: Shift+U, Shift+S, Shift+I and Shift+R narrow the
// view being shown, kept in the address as `?filter=`.
export const LIST_FILTERS = [
  "unread",
  "starred",
  "important",
  "noReply",
] as const;
export type ListFilter = (typeof LIST_FILTERS)[number];

export const LIST_FILTER_LABELS: Record<ListFilter, MessageDescriptor> = {
  unread: msg`Unread`,
  starred: msg`Starred`,
  important: msg`Important`,
  noReply: msg`No Reply`,
};

export function parseListFilter(value: string | null): ListFilter | null {
  return LIST_FILTERS.find((filter) => filter === value) ?? null;
}

export function withListFilter(
  query: ThreadsQuery,
  filter: ListFilter | null,
): ThreadsQuery {
  if (!filter) return query;
  // A query with no mailbox of its own means the inbox; adding a label to it
  // would otherwise widen it to the whole mailbox.
  const scoped: ThreadsQuery =
    query.type || query.labelId || query.folderId || query.labelIds?.length
      ? query
      : { ...query, type: "inbox" };
  if (filter === "unread") return { ...scoped, isUnread: true };
  // Only the local store knows who wrote last, so No Reply is added as
  // filter clauses (noReplyFilterClauses) rather than to the query.
  if (filter === "noReply") return scoped;
  const labelId =
    filter === "starred" ? GmailLabel.STARRED : GmailLabel.IMPORTANT;
  return { ...scoped, labelIds: [...(scoped.labelIds ?? []), labelId] };
}
