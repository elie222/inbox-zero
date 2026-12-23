import throttle from "lodash/throttle";
import { useEffect, useId, useMemo, useRef } from "react";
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
  const local = useThread({ id }, { includeUnscopedDeletions: true });
  const url = `/api/threads/${encodeURIComponent(id)}?complete=true`;

  const synced = useMemo(() => {
    const ids = new Set(local.localAvailability?.recentNonDraftMessageIds);
    for (const message of local.data?.thread.messages ?? [])
      ids.add(message.id);
    return ids;
  }, [local.data, local.localAvailability?.recentNonDraftMessageIds]);
  // A recovered mailbox can have expired deletion records. Never carry over its old provider cache.
  const { deletionSession } = local;
  const threadKey = JSON.stringify([emailAccountId, id]);
  // Legacy or unavailable engines cannot validate a cached provider response.
  const previewId = useId();
  const providerSession =
    deletionSession ?? (local.allowProviderFallback ? previewId : undefined);
  const observedByThread = useRef(new Map<string, Set<string>>());
  const removedByThread = useRef(new Map<string, Set<string>>());
  const previous = useRef({
    emailAccountId,
    id,
    synced: local.data ? synced : null,
  });
  const {
    data: providerData,
    error,
    isLoading,
    mutate,
  } = useSWR<
    ChatSnapshot,
    Error & { info?: { error?: string; errorCode?: string }; status?: number }
  >(providerSession ? [url, emailAccountId, providerSession] : null, {
    fetcher: async () => {
      // Only a previously returned provider ID can disappear. Local sync may be ahead.
      const observed = observedByThread.current.get(threadKey);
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

      return {
        ...response,
        absentIds: observed
          ? [...observed].filter((key) => !present.has(key))
          : [],
      };
    },
    keepPreviousData: false,
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
  });

  const data = providerSession ? providerData : undefined;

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
  const unscopedIds = local.localAvailability?.unscopedDeletionIds;
  const needsLookup =
    deletedIds === "overflow" &&
    [...providerIds].some((key) => !synced.has(key));
  const membership = useConversationMembership(
    emailAccountId,
    id,
    needsLookup ? providerIds : undefined,
    local.revision,
  );
  const removed = useMemo(() => {
    if (data) return new Set(data.absentIds);
    const remembered = removedByThread.current.get(threadKey);
    // A complete local snapshot can confirm a disappearance even while the provider is offline.
    if (
      !remembered ||
      !local.data ||
      !deletionSession ||
      local.localAvailability?.hasMore
    )
      return remembered;
    return new Set(
      [...remembered].filter(
        (key) =>
          synced.has(key) || local.localAvailability?.draftIds?.includes(key),
      ),
    );
  }, [
    data,
    threadKey,
    local.data,
    deletionSession,
    local.localAvailability,
    synced,
  ]);
  const preview = useMemo(() => {
    if (!data && local.data) {
      if (removed?.size) {
        const thread = local.data.thread;
        return {
          ...local.data,
          thread: {
            ...thread,
            messages: thread.messages.filter(
              (message) => !removed.has(message.id),
            ),
          },
        };
      }
    }
    if (!providerSession) return local.data;
    if (!local.data) return data;
    if (!data || (!data.thread.messages.length && !data.absentIds?.length))
      return local.data.thread.messages.length ? local.data : data;
    // Until the targeted lookup completes, only synced IDs are safe to display.
    const evidence = membership ? membership.deletedMessageIds : deletedIds;
    const hiddenIds =
      evidence === "overflow"
        ? [...providerIds].filter((key) => !synced.has(key))
        : [...(evidence ?? []), ...(unscopedIds ?? [])];
    return mergeLocalMessages(data, local.data, unconfirmed, hiddenIds);
  }, [
    data,
    local.data,
    unconfirmed,
    deletedIds,
    providerIds,
    synced,
    membership,
    unscopedIds,
    providerSession,
    removed,
  ]);

  useEffect(() => {
    const before = previous.current;
    const switched =
      before.emailAccountId !== emailAccountId || before.id !== id;
    if (switched) refresh.cancel();
    // The first local snapshot is a baseline, not a reason for a second complete read.
    const current = local.data ? synced : null;
    if (!data) {
      for (const key of removedByThread.current.get(threadKey) ?? []) {
        if (!removed?.has(key))
          observedByThread.current.get(threadKey)?.delete(key);
      }
    }
    if (removed?.size) removedByThread.current.set(threadKey, removed);
    else removedByThread.current.delete(threadKey);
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
    if (data) {
      observedByThread.current.set(threadKey, observed);
    }
    previous.current = {
      emailAccountId,
      id,
      synced: current,
    };
    if (changed) refresh();
  }, [
    emailAccountId,
    id,
    threadKey,
    removed,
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

  // The reader can page into a removed reply outside the loaded and recent IDs.
  const readerHasRemoved = Boolean(
    removed &&
      ([...removed].some((id) => synced.has(id)) ||
        local.localAvailability?.draftIds?.some((id) => removed.has(id))),
  );
  const checkRemoved =
    local.localAvailability?.hasMore && removed?.size && !readerHasRemoved
      ? removed
      : undefined;
  const removalMembership = useConversationMembership(
    emailAccountId,
    id,
    checkRemoved,
    local.revision,
  );
  const readerHasPreview = useMemo(() => {
    if (!local.data || readerHasRemoved) return false;
    if (checkRemoved && removalMembership?.matchedMessageIds?.length !== 0)
      return false;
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
    readerHasRemoved,
    checkRemoved,
    removalMembership,
    local.data,
    synced,
    local.localAvailability?.hasMessages,
    membership,
  ]);
  const readerMissingBodies = preview?.thread.messages.filter(
    (message) =>
      (message.textHtml || message.textPlain) &&
      local.localAvailability?.missingBodyIds?.has(message.id),
  );
  const canRetryReader = Boolean(
    readerHasPreview && readerMissingBodies?.length,
  );
  const incomplete = Boolean(
    preview && (error || unconfirmed.size || preview !== data),
  );
  const reconnectUrl = needsEmailConsent(error?.info?.errorCode)
    ? prefixPath(emailAccountId, "/permissions/consent")
    : undefined;
  const localError = local.error && {
    ...local.error,
    message: local.error.error,
  };
  return {
    data: preview,
    reconnectUrl,
    retryBody: local.localAvailability?.retryBody,
    missingBodyIds,
    error: preview ? undefined : (error ?? localError),
    isLoading: !preview && ((!providerSession && local.isLoading) || isLoading),
    mutate: () => {
      if (!providerSession)
        return local.localAvailability
          ? local.localAvailability.requestSync()
          : local.mutate();
      const availability = local.localAvailability;
      if (!availability) return mutate();
      const retryIds = new Set(missingBodyIds);
      if (canRetryReader) {
        for (const message of readerMissingBodies ?? [])
          retryIds.add(message.id);
        if (!incomplete)
          return Promise.allSettled(
            Array.from(retryIds, (id) => availability.retryBody(id)),
          );
      }
      const needsSync =
        retryIds.size ||
        unscopedIds?.some((key) => providerIds.has(key)) ||
        deletedIds === "overflow" ||
        deletedIds?.some((key) => providerIds.has(key));
      if (!needsSync) return mutate();
      return Promise.allSettled([
        mutate(),
        availability.requestSync(),
        ...Array.from(retryIds, (id) => availability.retryBody(id)),
      ]);
    },
    incomplete,
    canRetryHistory: Boolean(
      (error || incomplete || local.error) &&
        !isLoading &&
        !reconnectUrl &&
        (providerSession || local.error),
    ),
    canRetryReader,
    canOpenInReader:
      readerHasPreview &&
      !canRetryReader &&
      !local.error &&
      (!needsLookup || Boolean(membership)),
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
