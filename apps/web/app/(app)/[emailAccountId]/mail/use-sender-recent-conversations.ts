"use client";

import { useMemo } from "react";
import useSWR from "swr";
import { useOptionalMailClient } from "@inboxzero/mail-react/MailEngineProvider";
import { useEngineMailThreads } from "@/app/(app)/[emailAccountId]/mail/use-engine-mail-threads";
import type { ListThread } from "@/app/(app)/[emailAccountId]/mail/types";
import { useAccount } from "@/providers/EmailAccountProvider";
import { internalDateToDate } from "@/utils/date";
import { getConversationSubject } from "@/utils/email/subject";
import { senderFilterSchema } from "@/utils/split-inbox/sender-filter";
import type { ThreadListItem } from "@/utils/threads/load";
import {
  type ThreadsQuery,
  threadsQueryToSearchParams,
} from "@/utils/threads/validation";

export const SENDER_RECENT_CONVERSATIONS_LIMIT = 5;

export type SenderRecentConversation = {
  threadId: string;
  subject: string | undefined;
  snippet: string;
  /** The newest message's date, or null when it has none. */
  date: Date | null;
  messageCount: number;
};

/**
 * The latest conversations with the sender in both directions (mail from
 * them, and mail the user sent to them), for the contact pane: read from the
 * local mail store when the app has one, otherwise from a provider search for
 * the shown account. The conversation being read is left out.
 */
export function useSenderRecentConversations({
  senderEmail,
  excludeThreadId,
}: {
  senderEmail: string;
  excludeThreadId?: string;
}) {
  const fromQuery = useMemo<ThreadsQuery>(
    () => ({ type: "all", fromEmail: senderEmail, limit: QUERY_LIMIT }),
    [senderEmail],
  );
  const toQuery = useMemo<ThreadsQuery>(
    () => ({ type: "all", toEmail: senderEmail, limit: QUERY_LIMIT }),
    [senderEmail],
  );
  const from = useThreadsFor(fromQuery, Boolean(senderEmail));
  // The recipient filter takes only a full address.
  const to = useThreadsFor(
    toQuery,
    senderFilterSchema.safeParse(senderEmail).success &&
      !senderEmail.startsWith("@"),
  );

  const conversations = useMemo(
    () =>
      pickRecentConversations(
        mergeThreads(from.threads, to.threads),
        excludeThreadId,
      ),
    [from.threads, to.threads, excludeThreadId],
  );

  return {
    conversations,
    isLoading: from.isLoading || to.isLoading,
    // One direction failing still shows what the other found.
    error: from.error && (!to.enabled || to.error) ? from.error : undefined,
  };
}

// One extra, in case the open conversation is among them.
const QUERY_LIMIT = SENDER_RECENT_CONVERSATIONS_LIMIT + 1;

function useThreadsFor(query: ThreadsQuery, enabled: boolean) {
  const { emailAccountId } = useAccount();
  const client = useOptionalMailClient();
  const local = useEngineMailThreads({
    emailAccountId,
    query,
    enabled: Boolean(client && enabled),
  });
  // Keyed by account so the request carries the shown account's header (the
  // reader's account in All Accounts) and each account has its own cache.
  const remote = useSWR<{ threads: ThreadListItem[] }>(
    !client && enabled && emailAccountId
      ? [
          `/api/threads?${threadsQueryToSearchParams(query)}&view=list`,
          emailAccountId,
        ]
      : null,
    { revalidateOnFocus: false },
  );
  if (!enabled)
    return { enabled, threads: NO_THREADS, isLoading: false, error: undefined };
  return client
    ? { enabled, ...local }
    : {
        enabled,
        threads: remote.data?.threads ?? NO_THREADS,
        isLoading: remote.isLoading,
        error: remote.error,
      };
}

const NO_THREADS: ListThread[] = [];

/** Both directions' threads, each once; the copy with more messages wins. */
export function mergeThreads(
  ...lists: (readonly ListThread[] | undefined)[]
): ListThread[] {
  const byId = new Map<string, ListThread>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const thread of list) {
      const known = byId.get(thread.id);
      if (!known || thread.messages.length > known.messages.length)
        byId.set(thread.id, thread);
    }
  }
  return [...byId.values()];
}

export function pickRecentConversations(
  threads: readonly ListThread[] | undefined,
  excludeThreadId?: string,
  limit = SENDER_RECENT_CONVERSATIONS_LIMIT,
): SenderRecentConversation[] {
  if (!Array.isArray(threads)) return [];
  return threads
    .filter((thread) => thread.id !== excludeThreadId)
    .map((thread) => {
      const latest = thread.messages.at(-1);
      const date = latest
        ? internalDateToDate(latest.internalDate, { fallbackToNow: false })
        : null;
      return {
        threadId: thread.id,
        subject: getConversationSubject(thread.messages),
        snippet: latest?.snippet || thread.snippet || "",
        date: date && !Number.isNaN(date.getTime()) ? date : null,
        messageCount: thread.messages.length,
      };
    })
    .sort((a, b) => (b.date?.getTime() ?? 0) - (a.date?.getTime() ?? 0))
    .slice(0, limit);
}
