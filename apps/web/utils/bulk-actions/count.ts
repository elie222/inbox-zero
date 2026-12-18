import type { EmailProvider } from "@/utils/email/types";
import type { InboxMessageRefsQuery } from "@/utils/bulk-actions/message-refs";

const COUNT_BUDGET_MS = 20_000;

export type OlderThanCount = {
  /** Inbox conversations whose newest inbox mail is older than the cut-off. */
  count: number;
  /** False when the time budget ran out first: `count` is then a minimum. */
  complete: boolean;
};

/**
 * Counts what Get Me To Zero would clear, from message ids alone: the
 * conversations with inbox mail before the cut-off, less those with inbox
 * mail since (they stay), and less starred ones unless they are included.
 */
export async function countInboxOlderThan({
  emailProvider,
  cutoff,
  includeStarred,
  budgetMs = COUNT_BUDGET_MS,
  now = Date.now,
}: {
  emailProvider: EmailProvider;
  cutoff: Date;
  includeStarred: boolean;
  budgetMs?: number;
  now?: () => number;
}): Promise<OlderThanCount> {
  const deadline = now() + budgetMs;
  const keep = new Set<string>();

  const newer = await collectThreadIds(
    emailProvider,
    { after: cutoff },
    deadline,
    now,
  );
  for (const id of newer.threadIds) keep.add(id);
  if (!includeStarred) {
    const starred = await collectThreadIds(
      emailProvider,
      // Starred anywhere, as the mail list counts a conversation starred.
      { starred: true, anyFolder: true },
      deadline,
      now,
    );
    for (const id of starred.threadIds) keep.add(id);
    // Without the whole keep list the count could include kept mail.
    if (!starred.complete) return { count: 0, complete: false };
  }
  if (!newer.complete) return { count: 0, complete: false };

  const older = await collectThreadIds(
    emailProvider,
    { before: cutoff },
    deadline,
    now,
  );
  let count = 0;
  for (const id of older.threadIds) if (!keep.has(id)) count++;
  return { count, complete: older.complete };
}

async function collectThreadIds(
  emailProvider: EmailProvider,
  query: InboxMessageRefsQuery,
  deadline: number,
  now: () => number,
) {
  const threadIds = new Set<string>();
  let pageToken: string | undefined;
  do {
    if (now() >= deadline) return { threadIds, complete: false };
    const page = await emailProvider.listInboxMessageRefs({
      ...query,
      pageToken,
    });
    for (const message of page.messages) threadIds.add(message.threadId);
    pageToken = page.nextPageToken;
  } while (pageToken);
  return { threadIds, complete: true };
}
