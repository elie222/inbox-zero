import { useEffect, useRef } from "react";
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
    local.localAvailability?.latestNonDraftMessageId ?? pageEndId;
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

  // A reply on a later page triggers a refresh, but the oldest local page
  // cannot supply that reply or replace the history already in the cache.
  const useLocal = Boolean(
    error &&
      pageEndId &&
      !hasLatest &&
      (!data?.thread.messages.length || pageEndId === latestId),
  );
  const preview = useLocal ? local.data : data;
  const readerHasPreview =
    useLocal || latestId === preview?.thread.messages.at(-1)?.id;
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
