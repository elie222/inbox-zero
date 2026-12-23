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
  const previous = useRef({ emailAccountId, id, latestId });
  useEffect(() => {
    const before = previous.current;
    if (before.emailAccountId !== emailAccountId || before.id !== id) {
      previous.current = { emailAccountId, id, latestId };
      return;
    }
    // Keep a change pending until we can compare it with the first response.
    if (!data && !error) return;
    previous.current = { emailAccountId, id, latestId };
    if (!latestId || before.latestId === latestId || hasLatest) return;
    if (data || before.latestId) mutate();
  }, [emailAccountId, id, latestId, data, error, hasLatest, mutate]);

  const preview = useMemo(() => {
    if (!error || !pageEndId || !local.data) return data;
    if (!data?.thread.messages.length) return local.data;
    if (!hasLatest && pageEndId === latestId)
      return appendLocalReplies(data, local.data);
    return data;
  }, [data, error, local.data, pageEndId, latestId, hasLatest]);

  const readerHasPreview = useMemo(() => {
    if (!preview || !local.data) return false;
    if (preview === local.data) return true;
    if (latestId !== preview.thread.messages.at(-1)?.id) return false;
    // A folder-scoped sync can have the newest reply but lack earlier mail.
    const synced = new Set(local.localAvailability?.recentNonDraftMessageIds);
    for (const message of local.data.thread.messages) synced.add(message.id);
    return preview.thread.messages.every((message) => synced.has(message.id));
  }, [preview, local.data, local.localAvailability, latestId]);
  return {
    data: preview,
    error: preview ? undefined : error,
    isLoading: !preview && isLoading,
    mutate,
    incomplete: Boolean(error && preview),
    canOpenInReader: Boolean(
      pageEndId &&
        readerHasPreview &&
        !local.error &&
        !local.localAvailability?.missingBodyIds.has(pageEndId),
    ),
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
