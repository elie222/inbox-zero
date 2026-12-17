import { z } from "zod";
import {
  accountIdSchema,
  conversationKeySchema,
  localRevisionSchema,
} from "./identities";
import { inboxSectionSchema, mailboxRoleSchema } from "./messages";

export const MAX_MESSAGE_PREDICATE_IDS = 10_000;

export const wellKnownMailboxSchema = z.enum([
  "inbox",
  "sent",
  "drafts",
  "archive",
  "all",
  "starred",
  "trash",
  "spam",
  "snoozed",
]);
export type WellKnownMailbox = z.infer<typeof wellKnownMailboxSchema>;

export const mailPredicateSchema: z.ZodType<MailPredicate> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("all"),
      predicates: z.array(mailPredicateSchema).max(32),
    }),
    z.object({
      kind: z.literal("any"),
      predicates: z.array(mailPredicateSchema).max(32),
    }),
    z.object({ kind: z.literal("not"), predicate: mailPredicateSchema }),
    z.object({
      kind: z.literal("no_matching_message"),
      predicate: mailPredicateSchema,
    }),
    z.object({
      kind: z.literal("role"),
      role: z.enum(["inbox", "sent", "draft", "trash", "spam"]),
    }),
    z.object({
      kind: z.literal("mailbox"),
      mailbox: wellKnownMailboxSchema,
    }),
    z.object({ kind: z.literal("read"), value: z.boolean() }),
    z.object({ kind: z.literal("starred"), value: z.boolean() }),
    z.object({
      kind: z.literal("inbox_section"),
      section: inboxSectionSchema,
    }),
    z.object({
      kind: z.literal("membership"),
      membership: z.enum(["folder", "label", "category"]),
      id: z.string().min(1).max(256),
      accountId: accountIdSchema.optional(),
    }),
    z.object({
      kind: z.literal("address"),
      field: z.enum(["from", "to", "cc"]),
      value: z.string().min(1).max(4096),
      match: z.enum(["address", "domain"]),
    }),
    z.object({
      kind: z.literal("received"),
      afterMs: z.number().int().nullable(),
      beforeMs: z.number().int().nullable(),
    }),
    z.object({ kind: z.literal("has_attachment"), value: z.boolean() }),
    z.object({ kind: z.literal("awaiting_reply") }),
    z.object({
      kind: z.literal("message"),
      ids: z.array(z.string().min(1).max(512)).max(MAX_MESSAGE_PREDICATE_IDS),
    }),
    z.object({
      kind: z.literal("text"),
      field: z.enum(["any", "subject", "body"]),
      value: z.string().min(1).max(4096),
      match: z.enum(["term", "phrase"]),
    }),
  ]),
);

export type MailPredicate =
  | { kind: "all"; predicates: MailPredicate[] }
  | { kind: "any"; predicates: MailPredicate[] }
  | { kind: "not"; predicate: MailPredicate }
  | { kind: "no_matching_message"; predicate: MailPredicate }
  | { kind: "role"; role: "inbox" | "sent" | "draft" | "trash" | "spam" }
  | { kind: "mailbox"; mailbox: WellKnownMailbox }
  | { kind: "read"; value: boolean }
  | { kind: "starred"; value: boolean }
  | { kind: "inbox_section"; section: "focused" | "other" }
  | {
      kind: "membership";
      membership: "folder" | "label" | "category";
      id: string;
      accountId?: string;
    }
  | {
      kind: "address";
      field: "from" | "to" | "cc";
      value: string;
      match: "address" | "domain";
    }
  | { kind: "received"; afterMs: number | null; beforeMs: number | null }
  | { kind: "has_attachment"; value: boolean }
  /**
   * The conversation's newest message, leaving out drafts, Trash and Spam, is
   * one the account sent: nobody has answered it yet. Holds for every message
   * of such a conversation, so it can be combined with per-message clauses.
   */
  | { kind: "awaiting_reply" }
  | { kind: "message"; ids: string[] }
  | {
      kind: "text";
      field: "any" | "subject" | "body";
      value: string;
      match: "term" | "phrase";
    };

export const conversationQuerySchema = z.object({
  accountIds: z.array(accountIdSchema).min(1).max(50),
  predicate: mailPredicateSchema,
  order: z.literal("newest_first"),
  pageSize: z.number().int().min(1).max(100),
  after: z.string().max(512).nullable(),
});
export type ConversationQuery = z.infer<typeof conversationQuerySchema>;

export const coverageSchema = z.object({
  accountId: accountIdSchema,
  scopeId: z.string().min(1).max(256),
  metadata: z.enum(["partial", "complete"]),
  content: z.enum(["partial", "complete", "not_requested"]),
  indexedContent: z.enum(["partial", "complete", "not_requested"]),
  lastCompletedSyncAtMs: z.number().int().nullable(),
});
export type Coverage = z.infer<typeof coverageSchema>;

export const conversationSummarySchema = z.object({
  key: conversationKeySchema,
  subject: z.string(),
  preview: z.string(),
  from: z.string(),
  to: z.string(),
  senders: z.array(z.string()),
  // Desktop and other tabs can serve snapshots from a different engine version.
  previewMessage: z
    .object({
      subject: z.string(),
      labelIds: z.array(z.string().max(256)).max(500),
      isDraft: z.boolean(),
    })
    .optional(),
  messageParticipants: z
    .array(
      z.object({
        from: z.string(),
        to: z.string(),
        isDraft: z.boolean(),
      }),
    )
    .min(1)
    .optional(),
  latestMessageAtMs: z.number().int(),
  unread: z.boolean(),
  starred: z.boolean(),
  hasAttachments: z.boolean(),
  labelIds: z.array(z.string().max(256)).max(500),
  roles: z.array(mailboxRoleSchema).max(8),
  pendingOperationIds: z.array(z.string()),
});
export type ConversationSummary = z.infer<typeof conversationSummarySchema>;

export const mailboxViewSchema = z.object({
  searchStatus: z.enum(["loading", "ready", "error"]).optional(),
  conversations: z.array(conversationSummarySchema),
  counts: z.object({
    matchingConversations: z.number().int().nonnegative(),
    unreadConversations: z.number().int().nonnegative(),
    extent: z.enum(["local_coverage", "complete_scope"]),
  }),
  nextPage: z.string().nullable(),
  coverage: z.array(coverageSchema),
  connection: z.enum(["ready", "offline", "blocked_auth"]).optional(),
});
export type MailboxView = z.infer<typeof mailboxViewSchema>;

export const MAX_MAILBOX_COUNT_TARGETS = 500;

export const mailboxCountsQuerySchema = z.object({
  accountIds: z.array(accountIdSchema).min(1).max(50),
  targets: z
    .array(
      z.object({
        id: z.string().min(1).max(256),
        predicate: mailPredicateSchema,
      }),
    )
    .max(MAX_MAILBOX_COUNT_TARGETS),
});
export type MailboxCountsQuery = z.infer<typeof mailboxCountsQuerySchema>;

export const mailboxCountsViewSchema = z.object({
  counts: z.array(
    z.object({
      id: z.string(),
      matchingConversations: z.number().int().nonnegative(),
      unreadConversations: z.number().int().nonnegative(),
    }),
  ),
});
export type MailboxCountsView = z.infer<typeof mailboxCountsViewSchema>;

export const querySnapshotSchema = z.object({
  status: z.enum(["loading", "ready", "unavailable", "error"]),
  revision: localRevisionSchema.nullable(),
  data: z.unknown().nullable(),
  refreshing: z.boolean(),
  error: z
    .object({
      code: z.string(),
      retryable: z.boolean(),
    })
    .nullable(),
});
export type QuerySnapshot<T> = {
  status: "loading" | "ready" | "unavailable" | "error";
  revision: z.infer<typeof localRevisionSchema> | null;
  data: T | null;
  refreshing: boolean;
  error: { code: string; retryable: boolean } | null;
};

export type QueryHandle<T> = {
  getSnapshot(): QuerySnapshot<T>;
  subscribe(listener: () => void): () => void;
  close(): void;
};

export function canonicalizeQuery(query: ConversationQuery): string {
  return JSON.stringify({
    accountIds: [...query.accountIds].sort(),
    predicate: query.predicate,
    order: query.order,
    pageSize: query.pageSize,
    after: query.after,
  });
}

export function canonicalizeCountsQuery(query: MailboxCountsQuery): string {
  return JSON.stringify({
    accountIds: [...query.accountIds].sort(),
    targets: query.targets,
  });
}

export function mailboxPredicate(mailbox: WellKnownMailbox): MailPredicate {
  return { kind: "mailbox", mailbox };
}

export type ContactSuggestion = {
  emailAddress: string;
  name?: string;
};

export type ContactSuggestionQuery = {
  accountId: string;
  query: string;
  ownAddresses: string[];
  excludeEmails: string[];
};

export function getConversationParticipants(summary: ConversationSummary) {
  if (summary.messageParticipants) return summary.messageParticipants;

  // Older engines omitted blank senders but kept the latest message's headers.
  const senders = summary.senders;
  const fromAddresses =
    summary.from && senders.length ? senders : [...senders, summary.from];
  return fromAddresses.map((from, index) => ({
    from,
    to: index === fromAddresses.length - 1 ? summary.to : "",
    isDraft: false,
  }));
}
