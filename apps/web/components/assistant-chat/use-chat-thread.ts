import throttle from "lodash/throttle";
import { useEffect, useMemo, useRef } from "react";
import useSWR from "swr";
import type { ThreadResponse } from "@/app/api/threads/[id]/route";
import { useThread } from "@/hooks/useThread";
import { useAccount } from "@/providers/EmailAccountProvider";

// Search can return conversations outside the locally synced mailbox.
export function useChatThread({ id }: { id: string }) {
  const { emailAccountId } = useAccount();
  const local = useThread({ id });
  const { data, error, isLoading, mutate } = useSWR<
    ThreadResponse,
    Error & { info?: { error?: string }; status?: number }
  >([`/api/threads/${encodeURIComponent(id)}?complete=true`, emailAccountId], {
    keepPreviousData: false,
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
  });

  const pageEndId = local.data?.thread.messages.at(-1)?.id;
  const latestId =
    local.localAvailability?.recentNonDraftMessageIds?.[0] ?? pageEndId;
  const hasLatest = data?.thread.messages.some(
    (message) => message.id === latestId,
  );
  const synced = useMemo(() => {
    const ids = new Set(local.localAvailability?.recentNonDraftMessageIds);
    for (const message of local.data?.thread.messages ?? [])
      ids.add(message.id);
    return ids;
  }, [local.data, local.localAvailability?.recentNonDraftMessageIds]);
  // A complete read can fetch up to 1,000 messages. Coalesce bursts of replies.
  const refresh = useMemo(() => throttle(() => mutate(), 30_000), [mutate]);
  useEffect(() => () => refresh.cancel(), [refresh]);

  const previous = useRef({ emailAccountId, id, latestId });
  useEffect(() => {
    const before = previous.current;
    if (before.emailAccountId !== emailAccountId || before.id !== id) {
      refresh.cancel();
      previous.current = { emailAccountId, id, latestId };
      return;
    }
    // Keep a change pending until we can compare it with the first response.
    if (!data && !error) return;
    previous.current = { emailAccountId, id, latestId };
    if (before.latestId === latestId || !local.data) return;
    const removed = before.latestId && !synced.has(before.latestId);
    if (removed || (latestId && !hasLatest && (data || before.latestId)))
      refresh();
  }, [
    emailAccountId,
    id,
    latestId,
    data,
    error,
    hasLatest,
    refresh,
    local.data,
    synced,
  ]);

  const preview = useMemo(() => {
    if (!error || !pageEndId || !local.data) return data;
    if (!data?.thread.messages.length) return local.data;
    return hasLatest ? data : appendLocalReplies(data, local.data);
  }, [data, error, local.data, pageEndId, hasLatest]);

  const readerHasPreview = useMemo(() => {
    if (!local.data) return false;
    // A drafts-only first page can hide synced replies that the reader can page to.
    if (!preview) return synced.size > 0;
    if (!preview.thread.messages.length) return false;
    // The reader can paginate to newer replies, but must cover all visible history.
    return preview.thread.messages.every((message) => synced.has(message.id));
  }, [preview, local.data, synced]);
  return {
    data: preview,
    error: preview ? undefined : error,
    isLoading: !preview && isLoading,
    mutate: () => {
      if (error && local.localAvailability?.missingBodyIds.size)
        return Promise.allSettled([mutate(), local.mutate()]);
      return mutate();
    },
    incomplete: Boolean(error && preview),
    canOpenInReader: readerHasPreview && !local.error,
  };
}

// A partially synced mailbox can omit older messages even on its last page.
// Only append replies after a shared message, keeping provider bodies intact.
function appendLocalReplies(cached: ThreadResponse, local: ThreadResponse) {
  const history = cached.thread.messages;
  const messages = local.thread.messages;
  const lastCachedId = history.at(-1)?.id;
  const overlap = messages.findIndex((message) => message.id === lastCachedId);
  if (overlap === -1) return cached;

  const cachedIds = new Set(history.map((message) => message.id));
  const replies = messages
    .slice(overlap + 1)
    .filter((message) => !cachedIds.has(message.id));
  return {
    ...cached,
    thread: { ...cached.thread, messages: [...history, ...replies] },
  };
}
