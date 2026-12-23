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
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
  });

  const localThread = local.data?.thread;
  const latestId = localThread?.messages.at(-1)?.id;
  const previous = useRef({ emailAccountId, id, latestId });
  useEffect(() => {
    const before = previous.current;
    previous.current = { emailAccountId, id, latestId };
    if (
      before.emailAccountId !== emailAccountId ||
      before.id !== id ||
      !latestId ||
      before.latestId === latestId
    )
      return;
    // The initial local snapshot may arrive after the provider response.
    if (
      !before.latestId &&
      data?.thread.messages.some((message) => message.id === latestId)
    )
      return;
    if (data || error) mutate();
  }, [emailAccountId, id, latestId, data, error, mutate]);

  const useLocal = Boolean(error && latestId);
  const preview = useLocal ? local.data : data;
  const latestPreviewId = preview?.thread.messages.at(-1)?.id;
  return {
    data: preview,
    error: preview ? undefined : error,
    isLoading: !preview && isLoading,
    mutate,
    incomplete: Boolean(error && preview),
    canOpenInReader: Boolean(
      latestPreviewId &&
        latestId === latestPreviewId &&
        !local.error &&
        !local.localAvailability?.missingBodyIds.has(latestPreviewId),
    ),
  };
}
