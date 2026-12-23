import throttle from "lodash/throttle";
import { useEffect, useMemo, useRef } from "react";
import useSWR from "swr";
import type { ThreadResponse } from "@/app/api/threads/[id]/route";
import { useThread } from "@/hooks/useThread";
import { useAccount } from "@/providers/EmailAccountProvider";
import { needsEmailConsent, swrFetcher } from "@/providers/swr-fetcher";
import { prefixPath } from "@/utils/path";
import { getMessageTimestamp } from "@/utils/email/message-timestamp";

type ChatSnapshot = ThreadResponse & { absentIds?: string[] };

// Search can return conversations outside the locally synced mailbox.
export function useChatThread({ id }: { id: string }) {
  const { emailAccountId } = useAccount();
  const local = useThread({ id });
  const url = `/api/threads/${encodeURIComponent(id)}?complete=true`;
  const pageEndId = local.data?.thread.messages.at(-1)?.id;
  const latestId =
    local.localAvailability?.recentNonDraftMessageIds?.[0] ?? pageEndId;
  const previous = useRef({
    emailAccountId,
    id,
    latestId,
    ids: new Set<string>(),
  });
  const { data, error, isLoading, mutate } = useSWR<
    ChatSnapshot,
    Error & { info?: { error?: string; errorCode?: string }; status?: number }
  >([url, emailAccountId], {
    fetcher: async () => {
      // Only reconcile IDs known before this request. Sync can deliver a reply mid-read.
      const before = previous.current;
      const response: ThreadResponse = await swrFetcher(
        url,
        undefined,
        emailAccountId,
        {
          redirectOnAuthError: false,
        },
      );
      if (
        before.emailAccountId !== emailAccountId ||
        before.id !== id ||
        !before.ids.size
      )
        return response;
      const present = new Set(
        response.thread.messages.map((message) => message.id),
      );
      return {
        ...response,
        absentIds: [...before.ids].filter((key) => !present.has(key)),
      };
    },
    keepPreviousData: false,
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
  });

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

  const preview = useMemo(() => {
    if (!pageEndId || !local.data) return data;
    if (!data || (!data.thread.messages.length && !data.absentIds?.length))
      return local.data;
    return mergeLocalMessages(data, local.data, Boolean(error));
  }, [data, error, local.data, pageEndId]);

  useEffect(() => {
    const before = previous.current;
    const switched =
      before.emailAccountId !== emailAccountId || before.id !== id;
    if (switched) refresh.cancel();
    // Keep local changes pending until the first provider read settles.
    if (!switched && !data && !error) return;
    const ids = new Set(data?.thread.messages.map((message) => message.id));
    // Confirm provisional replies once, including those that sort before the latest ID.
    const needsConfirmation =
      ids.size > 0 &&
      !error &&
      preview !== data &&
      preview?.thread.messages.some(
        ({ id }) => !ids.has(id) && (switched || !before.ids.has(id)),
      );
    if (data) for (const messageId of synced) ids.add(messageId);
    previous.current = { emailAccountId, id, latestId, ids };
    if (needsConfirmation) {
      refresh();
      return;
    }
    if (switched) return;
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
    preview,
    refresh,
    local.data,
    synced,
  ]);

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
  cached: ChatSnapshot,
  local: ThreadResponse,
  offline: boolean,
) {
  if (cached.thread.id !== local.thread.id) return cached;
  const history = cached.thread.messages;
  const cachedIds = new Set(history.map((message) => message.id));
  const absent = new Set(cached.absentIds);
  const last = history.at(-1);
  const cutoff = last ? getMessageTimestamp(last) : 0;
  const additions = local.thread.messages.filter(
    (message) =>
      !cachedIds.has(message.id) &&
      !absent.has(message.id) &&
      (offline || getMessageTimestamp(message) >= cutoff),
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
