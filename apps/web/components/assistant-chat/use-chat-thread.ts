import throttle from "lodash/throttle";
import { useEffect, useMemo, useRef } from "react";
import useSWR from "swr";
import type { ThreadResponse } from "@/app/api/threads/[id]/route";
import { useThread } from "@/hooks/useThread";
import { useAccount } from "@/providers/EmailAccountProvider";
import { needsEmailConsent, swrFetcher } from "@/providers/swr-fetcher";
import { prefixPath } from "@/utils/path";
import { getMessageTimestamp } from "@/utils/email/message-timestamp";

// Search can return conversations outside the locally synced mailbox.
export function useChatThread({ id }: { id: string }) {
  const { emailAccountId } = useAccount();
  const local = useThread({ id });
  const url = `/api/threads/${encodeURIComponent(id)}?complete=true`;
  const { data, error, isLoading, mutate } = useSWR<
    ThreadResponse,
    Error & { info?: { error?: string; errorCode?: string }; status?: number }
  >([url, emailAccountId], {
    fetcher: () =>
      swrFetcher(url, undefined, emailAccountId, {
        redirectOnAuthError: false,
      }),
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
    if (!pageEndId || !local.data) return data;
    if (!data?.thread.messages.length) return local.data;
    return mergeLocalMessages(data, local.data, Boolean(error));
  }, [data, error, local.data, pageEndId]);

  const missingBodyIds = useMemo(() => {
    const missing = local.localAvailability?.missingBodyIds;
    if (!missing?.size || preview === data) return;
    if (preview === local.data) return missing;
    // A provider body remains usable even if the local copy is still loading.
    const ids = new Set(missing);
    for (const message of data?.thread.messages ?? []) ids.delete(message.id);
    return ids;
  }, [preview, data, local.data, local.localAvailability?.missingBodyIds]);

  const readerHasPreview = useMemo(() => {
    if (!local.data) return false;
    // A drafts-only first page can hide synced replies that the reader can page to.
    if (!preview?.thread.messages.length)
      return synced.size > 0 || Boolean(local.localAvailability?.hasMessages);
    // The reader can paginate to newer replies, but must cover all visible history.
    return preview.thread.messages.every((message) => synced.has(message.id));
  }, [preview, local.data, synced, local.localAvailability?.hasMessages]);
  return {
    data: preview,
    reconnectUrl: needsEmailConsent(error?.info?.errorCode)
      ? prefixPath(emailAccountId, "/permissions/consent")
      : undefined,
    retryBody: local.localAvailability?.retryBody,
    missingBodyIds,
    error: preview ? undefined : error,
    isLoading: !preview && isLoading,
    mutate: () => {
      if (missingBodyIds?.size)
        return Promise.allSettled([mutate(), local.mutate()]);
      return mutate();
    },
    incomplete: Boolean(preview && (error || preview !== data)),
    canOpenInReader: readerHasPreview && !local.error,
  };
}

function mergeLocalMessages(
  cached: ThreadResponse,
  local: ThreadResponse,
  offline: boolean,
) {
  if (cached.thread.id !== local.thread.id) return cached;
  const history = cached.thread.messages;
  const cachedIds = new Set(history.map((message) => message.id));
  // A successful read can lag behind sync. Avoid resurrecting older deletions.
  const last = history.at(-1);
  const cutoff = last ? getMessageTimestamp(last) : 0;
  const additions = local.thread.messages.filter(
    (message) =>
      !cachedIds.has(message.id) &&
      (offline || getMessageTimestamp(message) > cutoff),
  );
  if (!additions.length) return cached;

  // Match SQLite's received_at_ms and binary message_id ordering on ties.
  const messages = [...history, ...additions].sort((a, b) => {
    const delta = getMessageTimestamp(a) - getMessageTimestamp(b);
    if (delta || a.id === b.id) return delta;
    return a.id < b.id ? -1 : 1;
  });
  return { ...cached, thread: { ...cached.thread, messages } };
}
