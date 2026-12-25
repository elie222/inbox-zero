import type { LocalRevision } from "@inboxzero/mail-core/identities";
import type { MessageMetadata } from "@inboxzero/mail-core/messages";
import type {
  ConversationQuery,
  MailboxCountsQuery,
  MailboxCountsView,
  MailboxView,
  MailPredicate,
  WellKnownMailbox,
} from "@inboxzero/mail-core/queries";
import type { SqlTransaction, SqlValue } from "./driver";
import {
  compilePredicate,
  type SearchSupport,
  searchDrivenSource,
} from "./queries";
import {
  connectionStatus,
  jsonStringArray,
  readCoverage,
  readRevision,
  uniqueStrings,
  worstConnection,
} from "./store-read-utils";

export function readMailboxViewFromSql(
  tx: SqlTransaction,
  query: ConversationQuery,
  search: SearchSupport,
): Promise<{ revision: LocalRevision; view: MailboxView }> {
  return readMailboxPages(tx, query, 1, search);
}

export const MAX_MAILBOX_WINDOW_PAGES = 40;

export function readMailboxWindowFromSql(
  tx: SqlTransaction,
  query: ConversationQuery,
  pageCount: number,
  search: SearchSupport,
): Promise<{ revision: LocalRevision; view: MailboxView }> {
  const pages = Math.min(
    MAX_MAILBOX_WINDOW_PAGES,
    Math.max(1, Math.trunc(pageCount)),
  );
  return readMailboxPages(tx, query, pages, search);
}

// Reads a window of pages with one ordered query and one count, rather than
// re-running the filter and counts for every page.
async function readMailboxPages(
  tx: SqlTransaction,
  query: ConversationQuery,
  pages: number,
  search: SearchSupport,
): Promise<{ revision: LocalRevision; view: MailboxView }> {
  const nowMs = Date.now();
  const revision = await readRevision(tx);
  const { conversations, nextPage } = await readConversationPages(
    tx,
    query,
    pages,
    search,
    nowMs,
  );
  const { matching, unread } = await readCounts(
    tx,
    { ...query, search, nowMs },
    conversationIndexFor(query.predicate),
  );
  const coverage = await readCoverage(tx, query.accountIds);
  const complete = coverage.every((item) => item.metadata === "complete");
  const accountConnections = await tx.query(
    `SELECT connection FROM accounts WHERE account_id IN (${query.accountIds.map(() => "?").join(",")})`,
    query.accountIds,
  );
  return {
    revision,
    view: {
      conversations,
      counts: {
        matchingConversations: matching,
        unreadConversations: unread,
        extent: complete ? "complete_scope" : "local_coverage",
      },
      nextPage,
      coverage,
      connection: worstConnection(
        accountConnections.map((row) => connectionStatus(row.connection)),
      ),
    },
  };
}

export async function readMailboxCountsFromSql(
  tx: SqlTransaction,
  query: MailboxCountsQuery,
  search: SearchSupport,
): Promise<{ revision: LocalRevision; view: MailboxCountsView }> {
  const nowMs = Date.now();
  const revision = await readRevision(tx);
  const counts: MailboxCountsView["counts"] = [];
  for (const target of query.targets) {
    const { matching, unread } = await readCounts(
      tx,
      {
        accountIds: query.accountIds,
        predicate: target.predicate,
        search,
        nowMs,
      },
      conversationIndexFor(target.predicate),
    );
    counts.push({
      id: target.id,
      matchingConversations: matching,
      unreadConversations: unread,
    });
  }
  return { revision, view: { counts } };
}

async function readConversationPages(
  tx: SqlTransaction,
  query: ConversationQuery,
  pages: number,
  search: SearchSupport,
  nowMs: number,
) {
  const window = { ...query, pageSize: query.pageSize * pages };
  const index = conversationIndexFor(query.predicate);
  const rows = index
    ? await readIndexedRows(tx, window, index)
    : await readFilteredRows(tx, { ...window, search, nowMs });
  const listed = rows.slice(0, window.pageSize);
  const conversations = [];
  for (let start = 0; start < listed.length; start += query.pageSize) {
    conversations.push(
      ...(await readConversationSummaries(
        tx,
        listed.slice(start, start + query.pageSize),
      )),
    );
  }
  const last = listed.at(-1);
  return {
    conversations,
    nextPage:
      rows.length > window.pageSize && last
        ? `${last.latest}\t${last.account_id}\t${last.conversation_id}`
        : null,
  };
}

type CountScope = {
  accountIds: string[];
  predicate: MailPredicate;
  search: SearchSupport;
  nowMs: number;
};

type Counts = { matching: number; unread: number };

function readCounts(
  tx: SqlTransaction,
  scope: CountScope,
  index: ConversationIndex | null,
): Promise<Counts> {
  return index
    ? readIndexedCounts(tx, scope, index)
    : readFilteredCounts(tx, scope);
}

function filteredScope(scope: CountScope) {
  const mailbox =
    scope.predicate.kind === "mailbox" ? scope.predicate.mailbox : null;
  const searched = searchDrivenSource(scope.predicate, scope.search);
  const scoped = searched
    ? null
    : (roleDrivenSource(scope.predicate, scope.accountIds) ??
      membershipDrivenSource(scope.predicate, scope.accountIds));
  const source = searched ?? scoped;
  const compiled =
    mailbox === "archive" || mailbox === "all" || mailbox === "snoozed"
      ? { sql: "1=1", bindings: [] as SqlValue[] }
      : compilePredicate(searched?.rest ?? scope.predicate, scope.search);
  // The role or membership index already limits the accounts. Repeating the
  // filter on messages leads SQLite to look each conversation up by account
  // alone, rescanning the account once per conversation.
  const accounts = scoped
    ? null
    : {
        sql: `e.account_id IN (${scope.accountIds.map(() => "?").join(",")}) AND `,
        bindings: scope.accountIds,
      };
  const having = mailboxConversationHaving(mailbox, scope.nowMs);
  return {
    mailbox,
    from: source?.from ?? "effective_messages e",
    where: `${accounts?.sql ?? ""}${compiled.sql}`,
    having,
    // In clause order: source, WHERE, HAVING.
    bindings: [
      ...(source?.bindings ?? []),
      ...(accounts?.bindings ?? []),
      ...compiled.bindings,
      ...having.bindings,
    ],
  };
}

async function readFilteredRows(
  tx: SqlTransaction,
  query: ConversationQuery & CountScope,
) {
  const { mailbox, from, where, having, bindings } = filteredScope(query);
  const snoozed = mailbox === "snoozed";
  const cursor = query.after ? parseMailboxCursor(query.after) : null;
  const cursorSql = cursor
    ? `WHERE latest < ?
       OR (latest = ? AND account_id > ?)
       OR (latest = ? AND account_id = ? AND conversation_id > ?)`
    : "";
  return tx.query(
    `WITH grouped AS (
       SELECT e.account_id, e.conversation_id, MAX(e.received_at_ms) AS latest,
              MAX(CASE WHEN e.read = 0${snoozed ? " AND IFNULL(e.snoozed_until_ms, 0) > ?" : ""} THEN 1 ELSE 0 END) AS unread,
              MAX(e.starred) AS starred
       FROM ${from}
       WHERE ${where}
       GROUP BY e.account_id, e.conversation_id
       ${having.sql ? `HAVING ${having.sql}` : ""}
     )
     SELECT * FROM grouped
     ${cursorSql}
     ORDER BY latest DESC, account_id ASC, conversation_id ASC
     LIMIT ?`,
    [
      ...(snoozed ? [query.nowMs] : []),
      ...bindings,
      ...(cursor
        ? [
            cursor.latest,
            cursor.latest,
            cursor.accountId,
            cursor.latest,
            cursor.accountId,
            cursor.conversationId,
          ]
        : []),
      query.pageSize + 1,
    ],
  );
}

async function readFilteredCounts(
  tx: SqlTransaction,
  scope: CountScope,
): Promise<Counts> {
  const { mailbox, from, where, having, bindings } = filteredScope(scope);
  // A snoozed conversation counts as unread only through an unread message
  // that is itself snoozed.
  const snoozed = mailbox === "snoozed";
  const [row] = await tx.query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(unread), 0) AS u FROM (
       SELECT MAX(CASE WHEN e.read = 0${snoozed ? " AND IFNULL(e.snoozed_until_ms, 0) > ?" : ""} THEN 1 ELSE 0 END) AS unread
       FROM ${from}
       WHERE ${where}
       GROUP BY e.account_id, e.conversation_id
       ${having.sql ? `HAVING ${having.sql}` : ""}
     )`,
    [...(snoozed ? [scope.nowMs] : []), ...bindings],
  );
  return { matching: Number(row?.n ?? 0), unread: Number(row?.u ?? 0) };
}

function mailboxConversationHaving(
  mailbox: WellKnownMailbox | null,
  nowMs: number,
): {
  sql: string;
  bindings: SqlValue[];
} {
  if (mailbox === "archive") {
    return {
      sql: "MAX(e.in_inbox) = 0 AND MAX(e.in_trash) = 0 AND MAX(e.in_spam) = 0",
      bindings: [],
    };
  }
  if (mailbox === "all") {
    return {
      sql: "MAX(e.in_trash) = 0 AND MAX(e.in_spam) = 0",
      bindings: [],
    };
  }
  if (mailbox === "snoozed") {
    return {
      sql: "MAX(IFNULL(e.snoozed_until_ms, 0)) > ?",
      bindings: [nowMs],
    };
  }
  return { sql: "", bindings: [] };
}

type ConversationIndex = {
  source: string;
  sourceBindings: SqlValue[];
};

// Single-role and single-membership views read trigger-maintained indexes
// instead of scanning every message.
function conversationIndexFor(
  predicate: ConversationQuery["predicate"],
): ConversationIndex | null {
  if (predicate.kind === "role") return roleIndex(predicate.role);
  if (predicate.kind === "mailbox" && predicate.mailbox === "inbox") {
    return roleIndex("inbox");
  }
  const view = membershipView(predicate);
  if (!view) return null;
  const { membership, filters } = view;
  const account = membership.accountId ? " AND account_id = ?" : "";
  return {
    source: `(SELECT account_id, conversation_id, MAX(received_at_ms) AS latest_at_ms,
                     MAX(1 - read) AS unread, MAX(starred) AS starred
              FROM effective_message_memberships
              WHERE kind = ? AND membership_id = ?${account}${filters.map((filter) => ` AND ${filter.sql}`).join("")}
              GROUP BY account_id, conversation_id)`,
    sourceBindings: [
      membership.membership,
      membership.id,
      ...(membership.accountId ? [membership.accountId] : []),
      ...filters.flatMap((filter) => filter.bindings),
    ],
  };
}

// A label, category, or folder, alone or ANDed with conditions its index rows
// carry: leaving out Trash and Spam (a Gmail label's view), read state, and
// starring. Like the message filter, each condition applies to each message,
// so a conversation's latest time, unread, and starred come from its matching
// messages only.
function membershipView(predicate: MailPredicate) {
  const clauses = andClauses(predicate);
  const memberships = clauses.filter((clause) => clause.kind === "membership");
  const membership = memberships[0];
  if (memberships.length !== 1 || membership?.kind !== "membership") {
    return null;
  }
  const filters: Array<{ sql: string; bindings: SqlValue[] }> = [];
  for (const clause of clauses) {
    if (clause.kind === "membership") continue;
    if (clause.kind === "mailbox" && clause.mailbox === "all") {
      filters.push({ sql: "in_trash_or_spam = 0", bindings: [] });
    } else if (clause.kind === "mailbox" && clause.mailbox === "starred") {
      filters.push({ sql: "starred = 1", bindings: [] });
    } else if (clause.kind === "read" || clause.kind === "starred") {
      filters.push({
        sql: `${clause.kind} = ?`,
        bindings: [clause.value ? 1 : 0],
      });
    } else {
      return null;
    }
  }
  return { membership, filters };
}

// The web nests a label's view inside the other conditions, as in
// unread AND (label AND not Trash or Spam).
function andClauses(predicate: MailPredicate): MailPredicate[] {
  return predicate.kind === "all"
    ? predicate.predicates.flatMap(andClauses)
    : [predicate];
}

// A filter within one role, such as a split's "inbox and this label", would
// otherwise scan every message: a 0/1 role column gives the planner no hint
// that the role holds a small slice of the mailbox. Starting from the role's
// conversation index reads only that role's conversations, and the whole
// predicate still filters each message. Like the role's own list, this leaves
// out an archived message that still carries the inbox role.
function roleDrivenSource(
  predicate: MailPredicate,
  accountIds: string[],
): { from: string; bindings: SqlValue[] } | null {
  if (predicate.kind !== "all") return null;
  const role = predicate.predicates.map(clauseRole).find((value) => value);
  if (!role) return null;
  // Pin `effective_conversation` so SQLite looks up each scoped conversation's
  // messages directly instead of switching to the primary key and probing every
  // FTS match per conversation when the WHERE clause includes a text predicate.
  return {
    from: `(SELECT account_id, conversation_id FROM effective_role_conversations
            WHERE account_id IN (${accountIds.map(() => "?").join(",")}) AND role = ?) scoped
          CROSS JOIN effective_messages e INDEXED BY effective_conversation
            ON e.account_id = scoped.account_id AND e.conversation_id = scoped.conversation_id`,
    bindings: [...accountIds, role],
  };
}

// Same idea for a filter within one label or folder, such as a label's unread
// mail: start from the messages carrying it. Only those can match, since the
// membership must hold for every matching message.
function membershipDrivenSource(
  predicate: MailPredicate,
  accountIds: string[],
): { from: string; bindings: SqlValue[] } | null {
  if (predicate.kind !== "all") return null;
  const membership = predicate.predicates.find(
    (clause) => clause.kind === "membership",
  );
  if (membership?.kind !== "membership") return null;
  const account = membership.accountId ? " AND account_id = ?" : "";
  return {
    from: `(SELECT account_id, message_id FROM effective_message_memberships
            WHERE account_id IN (${accountIds.map(() => "?").join(",")})
              AND kind = ? AND membership_id = ?${account}) scoped
          CROSS JOIN effective_messages e
            ON e.account_id = scoped.account_id AND e.message_id = scoped.message_id`,
    bindings: [
      ...accountIds,
      membership.membership,
      membership.id,
      ...(membership.accountId ? [membership.accountId] : []),
    ],
  };
}

function clauseRole(clause: MailPredicate): Role | null {
  if (clause.kind === "role") return clause.role;
  if (clause.kind === "mailbox") return MAILBOX_ROLES[clause.mailbox] ?? null;
  return null;
}

const MAILBOX_ROLES: Partial<Record<WellKnownMailbox, Role>> = {
  inbox: "inbox",
  sent: "sent",
  drafts: "draft",
  trash: "trash",
  spam: "spam",
};

type Role = MessageMetadata["roles"][number];

function roleIndex(role: Role): ConversationIndex {
  return {
    source:
      "(SELECT account_id, conversation_id, latest_at_ms, unread, starred FROM effective_role_conversations WHERE role = ?)",
    sourceBindings: [role],
  };
}

async function readIndexedRows(
  tx: SqlTransaction,
  query: ConversationQuery,
  index: ConversationIndex,
) {
  const { where, whereBindings } = indexedScope(query, index);
  const cursor = query.after ? parseMailboxCursor(query.after) : null;
  const cursorSql = cursor
    ? `AND (
         c.latest_at_ms < ?
         OR (c.latest_at_ms = ? AND c.account_id > ?)
         OR (c.latest_at_ms = ? AND c.account_id = ? AND c.conversation_id > ?)
       )`
    : "";
  return tx.query(
    `SELECT c.account_id, c.conversation_id, c.latest_at_ms AS latest, c.unread, c.starred
     FROM ${index.source} c
     WHERE ${where}
       ${cursorSql}
     ORDER BY c.latest_at_ms DESC, c.account_id ASC, c.conversation_id ASC
     LIMIT ?`,
    [
      ...whereBindings,
      ...(cursor
        ? [
            cursor.latest,
            cursor.latest,
            cursor.accountId,
            cursor.latest,
            cursor.accountId,
            cursor.conversationId,
          ]
        : []),
      query.pageSize + 1,
    ],
  );
}

async function readIndexedCounts(
  tx: SqlTransaction,
  scope: CountScope,
  index: ConversationIndex,
): Promise<Counts> {
  const { where, whereBindings } = indexedScope(scope, index);
  const [row] = await tx.query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(c.unread = 1), 0) AS u
     FROM ${index.source} c WHERE ${where}`,
    whereBindings,
  );
  return { matching: Number(row?.n ?? 0), unread: Number(row?.u ?? 0) };
}

function indexedScope(
  scope: { accountIds: string[] },
  index: ConversationIndex,
) {
  const accountPlaceholders = scope.accountIds.map(() => "?").join(",");
  return {
    where: `c.account_id IN (${accountPlaceholders})`,
    whereBindings: [...index.sourceBindings, ...scope.accountIds],
  };
}

function parseMailboxCursor(value: string) {
  const [latest, accountId, conversationId] = value.split("\t");
  const latestMs = Number(latest);
  if (!Number.isFinite(latestMs) || !accountId || !conversationId) {
    return null;
  }
  return { latest: latestMs, accountId, conversationId };
}

async function readConversationSummaries(
  tx: SqlTransaction,
  page: Array<Record<string, SqlValue>>,
) {
  if (page.length === 0) return [];
  const members = await tx.query(
    `SELECT account_id, conversation_id, message_id, subject, preview, from_address, to_json,
            received_at_ms, unread, starred, has_attachments, label_ids_json, roles_json,
            pending_operation_ids_json
     FROM (
       SELECT e.account_id, e.conversation_id, e.message_id, e.subject, e.preview, e.from_address,
              e.to_json, e.received_at_ms, e.read AS unread, e.starred, e.has_attachments,
              e.label_ids_json, e.roles_json, e.pending_operation_ids_json
       FROM effective_messages e
       WHERE ${page
         .map(() => "(e.account_id = ? AND e.conversation_id = ?)")
         .join(" OR ")}
     )`,
    page.flatMap((row) => [row.account_id, row.conversation_id]),
  );
  const grouped = new Map<string, typeof members>();
  for (const member of members) {
    const key = `${member.account_id}\0${member.conversation_id}`;
    const list = grouped.get(key) ?? [];
    list.push(member);
    grouped.set(key, list);
  }
  return page.map((row) => {
    const key = `${row.account_id}\0${row.conversation_id}`;
    const conversationMembers = [...(grouped.get(key) ?? [])].sort(
      (left, right) => {
        const byTime =
          Number(left.received_at_ms) - Number(right.received_at_ms);
        if (byTime !== 0) return byTime;
        return String(left.message_id).localeCompare(String(right.message_id));
      },
    );
    const message = conversationMembers.at(-1);
    if (!message)
      throw new Error("Conversation query has no effective message");
    // Titled by its first message, as Gmail and Outlook do, so a "Re:" reply
    // does not rename it. A draft must not either, even after it moves to trash.
    const subjectMessage =
      conversationMembers.find((member) => {
        const roles = jsonStringArray(member.roles_json);
        return !roles.includes("draft") && !roles.includes("trash");
      }) ?? message;
    const messageParticipants = conversationMembers.map((member) => ({
      from: String(member.from_address),
      to: jsonStringArray(member.to_json).join(", "),
      isDraft: jsonStringArray(member.roles_json).includes("draft"),
    }));
    return {
      key: {
        accountId: String(row.account_id),
        conversationId: String(row.conversation_id),
      },
      subject: String(subjectMessage.subject),
      preview: String(message.preview),
      previewMessage: {
        subject: String(message.subject),
        labelIds: jsonStringArray(message.label_ids_json),
        isDraft: jsonStringArray(message.roles_json).includes("draft"),
      },
      from: String(message.from_address),
      to: messageParticipants.at(-1)?.to ?? "",
      senders: messageParticipants.map(({ from }) => from).filter(Boolean),
      messageParticipants,
      latestMessageAtMs: Number(row.latest),
      unread: Number(row.unread) === 1,
      starred: Number(row.starred) === 1,
      hasAttachments: conversationMembers.some(
        (member) => Number(member.has_attachments) === 1,
      ),
      labelIds: uniqueStrings(
        conversationMembers.flatMap((member) =>
          jsonStringArray(member.label_ids_json),
        ),
      ),
      roles: uniqueStrings(
        conversationMembers.flatMap((member) =>
          jsonStringArray(member.roles_json),
        ),
      ) as MessageMetadata["roles"],
      pendingOperationIds: jsonStringArray(message.pending_operation_ids_json),
    };
  });
}
