import {
  MAX_MESSAGE_PREDICATE_IDS,
  type ConversationQuery,
  type MailPredicate,
} from "@inboxzero/mail-core/queries";
import { isOutlookInboxSection } from "@/utils/outlook/inbox-sections";
import { olderThanCutoff } from "@/utils/split-inbox/split-query";
import { parseBooleanSearchValue } from "@/utils/tokenize-search-query";
import type { ThreadsQuery } from "@/utils/threads/validation";

export function threadsQueryToConversationQuery(input: {
  accountIds: string[];
  query: ThreadsQuery;
  pageSize?: number;
  after?: string | null;
}): ConversationQuery {
  return {
    accountIds: input.accountIds,
    predicate: threadsQueryToPredicate(input.query),
    order: "newest_first",
    pageSize: input.pageSize ?? 50,
    after: input.after ?? null,
  };
}

/**
 * Leaves out drafts that a pending send stands in for, so a conversation counts
 * as a draft only through drafts that are still shown.
 */
export function withoutHiddenDrafts(
  predicate: MailPredicate,
  hiddenDraftMessageIds: string[],
): MailPredicate {
  if (!hiddenDraftMessageIds.length) return predicate;
  return {
    kind: "all",
    predicates: [
      predicate,
      {
        kind: "not",
        predicate: {
          kind: "message",
          ids: hiddenDraftMessageIds.slice(-MAX_MESSAGE_PREDICATE_IDS),
        },
      },
    ],
  };
}

/**
 * The No Reply filter: conversations whose newest message is the account's own.
 * Where the reply tracker is on, only those it still marks as awaiting an
 * answer, which leaves out sends that expect none ("Thanks!"). The local check
 * stays in both cases, so a reply drops the conversation as soon as it syncs,
 * before the tracker catches up.
 */
export function noReplyFilterClauses(
  awaiting?: { trackingEnabled: boolean; messageIds: string[] } | null,
): MailPredicate[] {
  const clauses: MailPredicate[] = [{ kind: "awaiting_reply" }];
  if (awaiting?.trackingEnabled) {
    clauses.push({
      kind: "not",
      predicate: {
        kind: "no_matching_message",
        predicate: {
          kind: "message",
          ids: awaiting.messageIds.slice(0, MAX_MESSAGE_PREDICATE_IDS),
        },
      },
    });
  }
  return clauses;
}

/**
 * Adds clauses to a view's predicate, keeping one flat `all` so the local
 * store can still start from the view's role or label index.
 */
export function withPredicateClauses(
  predicate: MailPredicate,
  clauses: MailPredicate[],
): MailPredicate {
  if (!clauses.length) return predicate;
  return {
    kind: "all",
    predicates: [
      ...(predicate.kind === "all" ? predicate.predicates : [predicate]),
      ...clauses,
    ],
  };
}

/** Gmail leaves Trash and Spam out of a label's view and its count. */
export function userLabelViewPredicate(labelId: string): MailPredicate {
  return {
    kind: "all",
    predicates: [
      { kind: "membership", membership: "label", id: labelId },
      { kind: "mailbox", mailbox: "all" },
    ],
  };
}

export function threadsQueryToPredicate(
  query: ThreadsQuery,
  now: Date = new Date(),
): MailPredicate {
  const clauses: MailPredicate[] = [];
  if (query.q) {
    clauses.push(...textQueryPredicates(query.q));
  }
  if (query.type === "unread") {
    clauses.push({ kind: "role", role: "inbox" });
    clauses.push({ kind: "read", value: false });
  } else if (
    query.type === "inbox" ||
    query.type === "sent" ||
    query.type === "draft" ||
    query.type === "trash" ||
    query.type === "spam"
  ) {
    clauses.push({
      kind: "mailbox",
      mailbox: query.type === "draft" ? "drafts" : query.type,
    });
  } else if (query.type === "archive") {
    clauses.push({ kind: "mailbox", mailbox: "archive" });
  } else if (query.type === "starred") {
    clauses.push({ kind: "mailbox", mailbox: "starred" });
  } else if (query.type === "snoozed") {
    clauses.push({ kind: "mailbox", mailbox: "snoozed" });
  } else if (query.type === "all") {
    clauses.push({ kind: "mailbox", mailbox: "all" });
  } else if (query.type?.startsWith("CATEGORY_")) {
    // Like a label, Gmail leaves Trash and Spam out of a category's view.
    clauses.push(gmailTokenToPredicate(query.type), {
      kind: "mailbox",
      mailbox: "all",
    });
  } else if (
    !query.q &&
    !query.labelId &&
    !query.folderId &&
    !query.labelIds?.length
  ) {
    clauses.push({ kind: "role", role: "inbox" });
  }
  if (query.inboxSection) {
    clauses.push({ kind: "inbox_section", section: query.inboxSection });
  }
  if (query.isUnread) clauses.push({ kind: "read", value: false });
  if (query.fromEmail) {
    clauses.push({
      kind: "address",
      field: "from",
      value: query.fromEmail,
      match: "address",
    });
  }
  if (query.toEmail) clauses.push(recipientPredicate(query.toEmail));
  if (query.ccEmail) clauses.push(ccPredicate(query.ccEmail));
  if (query.subject) clauses.push(subjectPredicate(query.subject));
  if (query.labelId) {
    const label = gmailTokenToPredicate(query.labelId);
    if (label.kind === "membership" && label.membership === "label") {
      // Flattened so the label membership stays a top-level clause, which is
      // what lets the local store start from the label's membership index.
      const view = userLabelViewPredicate(query.labelId);
      clauses.push(...(view.kind === "all" ? view.predicates : [view]));
    } else {
      clauses.push(label);
    }
  }
  for (const labelId of query.labelIds ?? []) {
    clauses.push(gmailTokenToPredicate(labelId));
  }
  if (query.anyLabelIds?.length) {
    clauses.push({
      kind: "any",
      predicates: query.anyLabelIds.map(gmailTokenToPredicate),
    });
  }
  if (query.folderId) {
    clauses.push({
      kind: "membership",
      membership: "folder",
      id: query.folderId,
    });
  }
  if (query.after || query.before) {
    clauses.push({
      kind: "received",
      afterMs: query.after ? query.after.getTime() : null,
      beforeMs: query.before ? query.before.getTime() : null,
    });
  }
  if (query.anyOf?.length) {
    clauses.push({
      kind: "any",
      predicates: query.anyOf.map(leafToPredicate),
    });
  }
  if (query.excludeSplits?.length) {
    clauses.push({
      kind: "no_matching_message",
      predicate: {
        kind: "all",
        predicates: [
          { kind: "role", role: "inbox" },
          {
            kind: "any",
            predicates: query.excludeSplits.map((split) => ({
              kind: split.matchAll ? "all" : "any",
              predicates: split.filters.map((filter) =>
                splitFilterToPredicate(filter, now),
              ),
            })),
          },
        ],
      },
    });
  }
  if (clauses.length === 0) return { kind: "role", role: "inbox" };
  if (clauses.length === 1) return clauses[0];
  return { kind: "all", predicates: clauses };
}

function leafToPredicate(leaf: {
  labelId?: string | null;
  fromEmail?: string | null;
  toEmail?: string | null;
  ccEmail?: string | null;
  subject?: string | null;
  isUnread?: true | null;
  inboxSection?: "focused" | "other" | null;
}): MailPredicate {
  if (leaf.inboxSection) {
    return { kind: "inbox_section", section: leaf.inboxSection };
  }
  if (leaf.labelId) return gmailTokenToPredicate(leaf.labelId);
  if (leaf.fromEmail) {
    return {
      kind: "address",
      field: "from",
      value: leaf.fromEmail,
      match: "address",
    };
  }
  if (leaf.toEmail) return recipientPredicate(leaf.toEmail);
  if (leaf.ccEmail) return ccPredicate(leaf.ccEmail);
  if (leaf.subject) return subjectPredicate(leaf.subject);
  return { kind: "read", value: false };
}

function ccPredicate(value: string): MailPredicate {
  return { kind: "address", field: "cc", value, match: "address" };
}

function subjectPredicate(value: string): MailPredicate {
  return { kind: "text", field: "subject", value, match: "phrase" };
}

function recipientPredicate(value: string): MailPredicate {
  return {
    kind: "any",
    predicates: (["to", "cc"] as const).map((field) => ({
      kind: "address",
      field,
      value,
      match: "address",
    })),
  };
}

function textQueryPredicates(query: string): MailPredicate[] {
  const clauses: MailPredicate[] = [];
  let remaining = query.trim();
  remaining = takePrefixedValues(remaining, "subject:", (value) => {
    clauses.push({
      kind: "text",
      field: "subject",
      value,
      match: "phrase",
    });
    return true;
  });
  for (const field of ["from", "to"] as const) {
    remaining = takePrefixedValues(remaining, `${field}:`, (value) => {
      clauses.push({ kind: "address", field, value, match: "address" });
      return true;
    });
  }
  let hasAttachment: boolean | undefined;
  remaining = takeToken(remaining, "has:attachment", () => {
    hasAttachment = true;
  });
  // The Outlook search form emits hasattachments:true where the Gmail form
  // emits has:attachment. See outlook-search-query.ts and mail-search-query.ts.
  remaining = takePrefixedValue(remaining, "hasattachments:", (value) => {
    const parsed = parseBooleanSearchValue(value);
    if (parsed === undefined) return false;
    hasAttachment = parsed;
    return true;
  });
  if (hasAttachment !== undefined) {
    clauses.push({ kind: "has_attachment", value: hasAttachment });
  }
  remaining = stripGroupingParens(remaining);
  if (remaining) {
    clauses.push({
      kind: "text",
      field: "any",
      value: remaining,
      match: "term",
    });
  }
  return clauses;
}

// Consumes every occurrence, so `to:ada@x to:grace@x` yields two address
// predicates instead of leaving the second operator behind as literal search
// text that matches nothing.
function takePrefixedValues(
  input: string,
  prefix: string,
  onValue: (value: string) => boolean,
) {
  let remaining = input;
  while (true) {
    const next = takePrefixedValue(remaining, prefix, onValue);
    if (next === remaining) return remaining;
    remaining = next;
  }
}

function takePrefixedValue(
  input: string,
  prefix: string,
  // Returning false declines the token, leaving it in the remaining text so a
  // value we cannot interpret still reaches the free-text clause.
  onValue: (value: string) => boolean,
) {
  const at = findStandaloneToken(input, prefix);
  if (at === -1) return input;
  const valueStart = at + prefix.length;
  if (input[valueStart] === '"') {
    const closing = input.indexOf('"', valueStart + 1);
    if (closing === -1) return input;
    const value = input.slice(valueStart + 1, closing);
    if (!value) return input;
    if (!onValue(value)) return input;
    return `${input.slice(0, at)} ${input.slice(closing + 1)}`;
  }
  const valueEnd = findValueEnd(input, valueStart);
  const value = input.slice(valueStart, valueEnd);
  if (!value) return input;
  if (!onValue(value)) return input;
  return `${input.slice(0, at)} ${input.slice(valueEnd)}`;
}

function takeToken(input: string, token: string, onMatch: () => void) {
  const at = findStandaloneToken(input, token);
  if (at === -1) return input;
  onMatch();
  return `${input.slice(0, at)} ${input.slice(at + token.length)}`;
}

function findStandaloneToken(input: string, token: string) {
  const haystack = input.toLowerCase();
  const needle = token.toLowerCase();
  let start = 0;
  while (start <= haystack.length - needle.length) {
    const at = haystack.indexOf(needle, start);
    if (at === -1) return -1;
    const before = at === 0 ? " " : input[at - 1];
    const standalone = before === " " || before === "(";
    if (standalone && !isInsideQuotes(input, at)) return at;
    start = at + 1;
  }
  return -1;
}

// An operator inside a quoted phrase belongs to the phrase, not to the query.
function isInsideQuotes(input: string, at: number) {
  let quotes = 0;
  for (let index = 0; index < at; index++) {
    if (input[index] === '"') quotes += 1;
  }
  return quotes % 2 === 1;
}

// A closing paren ends a value so grouped queries like (hasattachments:true)
// still reach their operator.
function findValueEnd(input: string, from: number) {
  const match = input.slice(from).match(/[\s)]/);
  return match?.index === undefined ? input.length : from + match.index;
}

// The local index has no boolean grouping, so parens left behind by the
// operators above would otherwise be matched as literal search terms. A quoted
// phrase keeps its parens and spacing: there they are search text, and the
// clause is also handed to the provider search, where quoting is meaningful.
function stripGroupingParens(input: string) {
  let output = "";
  let quoted = false;
  for (const char of input) {
    if (char === '"') {
      quoted = !quoted;
      output += char;
      continue;
    }
    if (quoted) {
      output += char;
      continue;
    }
    if (char === "(" || char === ")" || /\s/.test(char)) {
      if (!output.endsWith(" ")) output += " ";
      continue;
    }
    output += char;
  }
  return output.trim();
}

function splitFilterToPredicate(
  filter: { kind: string; value?: string | null },
  now: Date,
): MailPredicate {
  if (filter.kind === "UNREAD") return { kind: "read", value: false };
  if (filter.kind === "OLDER_THAN" && filter.value) {
    const before = olderThanCutoff(filter.value, now);
    if (before)
      return { kind: "received", afterMs: null, beforeMs: before.getTime() };
  }
  if (filter.kind === "STARRED") return { kind: "starred", value: true };
  if (filter.kind === "FROM" && filter.value) {
    return {
      kind: "address",
      field: "from",
      value: filter.value,
      match: "address",
    };
  }
  if (filter.kind === "TO" && filter.value) {
    return recipientPredicate(filter.value);
  }
  if (filter.kind === "CC" && filter.value) return ccPredicate(filter.value);
  if (filter.kind === "SUBJECT" && filter.value)
    return subjectPredicate(filter.value);
  if (
    filter.kind === "CATEGORY" &&
    filter.value &&
    isOutlookInboxSection(filter.value)
  ) {
    return { kind: "inbox_section", section: filter.value };
  }
  return gmailTokenToPredicate(filter.value || "INBOX");
}

function gmailTokenToPredicate(id: string): MailPredicate {
  if (id === "INBOX") return { kind: "role", role: "inbox" };
  if (id === "SENT") return { kind: "role", role: "sent" };
  if (id === "DRAFT") return { kind: "role", role: "draft" };
  if (id === "TRASH") return { kind: "role", role: "trash" };
  if (id === "SPAM") return { kind: "role", role: "spam" };
  if (id === "UNREAD") return { kind: "read", value: false };
  if (id === "STARRED") return { kind: "starred", value: true };
  if (id.startsWith("CATEGORY_")) {
    return { kind: "membership", membership: "category", id };
  }
  return { kind: "membership", membership: "label", id };
}
