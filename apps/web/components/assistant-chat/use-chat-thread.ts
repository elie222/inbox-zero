import throttle from "lodash/throttle";
import { useEffect, useMemo, useRef } from "react";
import useSWR from "swr";
import type { ThreadResponse } from "@/app/api/threads/[id]/route";
import { useConversationMembership, useThread } from "@/hooks/useThread";
import { useAccount } from "@/providers/EmailAccountProvider";
import { needsEmailConsent, swrFetcher } from "@/providers/swr-fetcher";
import { prefixPath } from "@/utils/path";
import { getMessageTimestamp } from "@/utils/email/message-timestamp";

type ChatSnapshot = ThreadResponse & {
  absentIds?: string[];
};

// Search can return conversations outside the locally synced mailbox.
export function useChatThread({ id }: { id: string }) {
  const { emailAccountId } = useAccount();
  const local = useThread({ id });
  const url = `/api/threads/${encodeURIComponent(id)}?complete=true`;

  const synced = useMemo(() => {
    const ids = new Set(local.localAvailability?.recentNonDraftMessageIds);
    for (const message of local.data?.thread.messages ?? [])
      ids.add(message.id);
    return ids;
  }, [local.data, local.localAvailability?.recentNonDraftMessageIds]);
  const previous = useRef({
    emailAccountId,
    id,
    synced: local.data ? synced : null,
    providerIds: new Set<string>(),
  });
  const { data, error, isLoading, mutate } = useSWR<
    ChatSnapshot,
    Error & { info?: { error?: string; errorCode?: string }; status?: number }
  >([url, emailAccountId], {
    fetcher: async () => {
      // Only a previously returned provider ID can disappear. Local sync may be ahead.
      const before = previous.current;
      const response: ThreadResponse = await swrFetcher(
        url,
        undefined,
        emailAccountId,
        {
          redirectOnAuthError: false,
        },
      );
      const present = new Set(
        response.thread.messages.map((message) => message.id),
      );
      const sameThread =
        before.emailAccountId === emailAccountId && before.id === id;
      return {
        ...response,
        absentIds: sameThread
          ? [...before.providerIds].filter((key) => !present.has(key))
          : [],
      };
    },
    keepPreviousData: false,
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
  });

  // A complete read can fetch up to 1,000 messages. Coalesce bursts of replies.
  const refresh = useMemo(() => throttle(() => mutate(), 30_000), [mutate]);
  useEffect(() => () => refresh.cancel(), [refresh]);

  const providerIds = useMemo(
    () => new Set(data?.thread.messages.map((message) => message.id)),
    [data],
  );
  const unconfirmed = useMemo(() => {
    const ids = new Set(synced);
    for (const key of providerIds) ids.delete(key);
    for (const key of data?.absentIds ?? []) ids.delete(key);
    return ids;
  }, [synced, providerIds, data]);

  const deletedIds = local.localAvailability?.deletedMessageIds;
  const membership = useConversationMembership(
    emailAccountId,
    id,
    deletedIds === "overflow" ? providerIds : undefined,
    local.revision,
  );
  const preview = useMemo(() => {
    if (!local.data) return data;
    if (!data || (!data.thread.messages.length && !data.absentIds?.length))
      return local.data.thread.messages.length ? local.data : data;
    // Until the targeted lookup completes, only synced IDs are safe to display.
    const evidence = membership ? membership.deletedMessageIds : deletedIds;
    const hiddenIds =
      evidence === "overflow"
        ? [...providerIds].filter((key) => !synced.has(key))
        : evidence;
    return mergeLocalMessages(data, local.data, unconfirmed, hiddenIds);
  }, [
    data,
    local.data,
    unconfirmed,
    deletedIds,
    providerIds,
    synced,
    membership,
  ]);

  useEffect(() => {
    const before = previous.current;
    const switched =
      before.emailAccountId !== emailAccountId || before.id !== id;
    if (switched) refresh.cancel();
    // The first local snapshot is a baseline, not a reason for a second complete read.
    const current = local.data ? synced : null;
    if (!switched && !data && !error && before.synced) return;
    const baseline = before.synced;
    const changed =
      !switched &&
      baseline &&
      current &&
      ([...current].some(
        (key) => !baseline.has(key) && !providerIds.has(key),
      ) ||
        [...baseline].some((key) => !current.has(key) && providerIds.has(key)));
    // Retain observed removals across subsequent reads while local sync catches up.
    const observed = new Set(providerIds);
    for (const key of data?.absentIds ?? []) {
      if (synced.has(key) && (switched || !baseline || baseline.has(key)))
        observed.add(key);
    }
    previous.current = {
      emailAccountId,
      id,
      synced: current,
      providerIds: observed,
    };
    if (changed) refresh();
  }, [
    emailAccountId,
    id,
    data,
    error,
    refresh,
    local.data,
    synced,
    providerIds,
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
    const matched = new Set(membership?.matchedMessageIds);
    return preview.thread.messages.every(
      (message) => synced.has(message.id) || matched.has(message.id),
    );
  }, [
    preview,
    local.data,
    synced,
    local.localAvailability?.hasMessages,
    membership,
  ]);
  const incomplete = Boolean(
    preview && (error || unconfirmed.size || preview !== data),
  );
  const reconnectUrl = needsEmailConsent(error?.info?.errorCode)
    ? prefixPath(emailAccountId, "/permissions/consent")
    : undefined;
  return {
    data: preview,
    reconnectUrl,
    retryBody: local.localAvailability?.retryBody,
    missingBodyIds,
    error: preview ? undefined : error,
    isLoading: !preview && isLoading,
    mutate: () => {
      if (missingBodyIds?.size)
        return Promise.allSettled([mutate(), local.mutate()]);
      if (
        local.localAvailability &&
        (deletedIds === "overflow" ||
          deletedIds?.some((key) => providerIds.has(key)))
      )
        return Promise.allSettled([
          mutate(),
          local.localAvailability.requestSync(),
        ]);
      return mutate();
    },
    incomplete,
    canRetryHistory: Boolean(
      (error || incomplete) && !isLoading && !reconnectUrl,
    ),
    syncReader:
      !readerHasPreview && preview?.thread.messages.length && !reconnectUrl
        ? local.localAvailability?.requestSync
        : undefined,
    canOpenInReader: readerHasPreview && !local.error,
  };
}

function mergeLocalMessages(
  cached: ChatSnapshot,
  local: ThreadResponse,
  unconfirmed: Set<string>,
  deletedMessageIds?: string[],
) {
  if (cached.thread.id !== local.thread.id) return cached;
  // Thread reads can lag a confirmed deletion. Only sync can clear it.
  const deleted = new Set(deletedMessageIds);

  const history = deleted.size
    ? cached.thread.messages.filter((message) => !deleted.has(message.id))
    : cached.thread.messages;
  const additions = local.thread.messages.filter((message) =>
    unconfirmed.has(message.id),
  );
  if (!additions.length) {
    if (history.length === cached.thread.messages.length) return cached;
    return { ...cached, thread: { ...cached.thread, messages: history } };
  }

  // Match SQLite's received_at_ms and binary message_id ordering on ties.
  const messages = [...history, ...additions].sort((a, b) => {
    const delta = getMessageTimestamp(a) - getMessageTimestamp(b);
    if (delta || a.id === b.id) return delta;
    return a.id < b.id ? -1 : 1;
  });
  return { ...cached, thread: { ...cached.thread, messages } };
}
