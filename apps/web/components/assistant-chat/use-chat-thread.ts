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

  const localThread = local.data?.thread;
  const latestId = localThread?.messages.at(-1)?.id;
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

  const useLocal = Boolean(error && latestId && !hasLatest);
  const preview = useLocal ? local.data : data;
  // Local pages are oldest first. The reader can load the remaining pages.
  const readerHasPreview =
    latestId === preview?.thread.messages.at(-1)?.id ||
    (local.localAvailability?.hasMore && hasLatest);
  return {
    data: preview,
    error: preview ? undefined : error,
    isLoading: !preview && isLoading,
    mutate,
    incomplete: Boolean(error && preview),
    canOpenInReader: Boolean(
      latestId &&
        readerHasPreview &&
        !local.error &&
        !local.localAvailability?.missingBodyIds.has(latestId),
    ),
  };
}
