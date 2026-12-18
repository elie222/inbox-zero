import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import useSWR from "swr";
import { useQuerySnapshot } from "@inboxzero/mail-react/use-query-snapshot";
import type { QuerySnapshot } from "@inboxzero/mail-core/queries";
import type { ConversationView } from "@inboxzero/mail-core/ports/mail-store";
import { useOptionalMailClient } from "@inboxzero/mail-react/MailEngineProvider";
import type { ThreadResponse } from "@/app/api/threads/[id]/route";
import { useAccount } from "@/providers/EmailAccountProvider";
import { useMailEngineDemand } from "@/utils/mail-engine/MailEngineHost";
import {
  CONVERSATION_PAGE_SIZE,
  conversationOutgoingMessages,
  conversationSendOperationIds,
  conversationViewToThreadResponse,
  missingConversationBodyIds,
  requestMissingMessageContent,
} from "@/utils/mail-engine/conversation-thread";

const EMPTY_SNAPSHOT: QuerySnapshot<ConversationView> = {
  status: "loading",
  revision: null,
  data: null,
  refreshing: false,
  error: null,
};

export function useThread(
  {
    id,
    emailAccountId: explicitEmailAccountId,
  }: { id: string | null; emailAccountId?: string },
  options?: {
    includeDrafts?: boolean;
    localMail?: boolean;
    parseReplies?: boolean;
    /**
     * Reads the conversation from the mailbox when the local store does not
     * hold it, such as a snoozed (archived) one opened from Reminders.
     */
    fetchWhenMissing?: boolean;
  },
) {
  useMailEngineDemand(Boolean(id));
  const { emailAccountId: currentEmailAccountId } = useAccount();
  const emailAccountId = explicitEmailAccountId ?? currentEmailAccountId;
  const client = useOptionalMailClient();
  const includeDrafts = options?.includeDrafts;
  const [pagination, setPagination] = useState({
    accountId: emailAccountId,
    id,
    pageSize: CONVERSATION_PAGE_SIZE,
  });
  const pageSize =
    pagination.accountId === emailAccountId && pagination.id === id
      ? pagination.pageSize
      : CONVERSATION_PAGE_SIZE;
  const createHandle = useCallback(() => {
    if (!client || !emailAccountId || !id) {
      return {
        getSnapshot: () => EMPTY_SNAPSHOT,
        subscribe: () => () => undefined,
        close: () => undefined,
      };
    }
    return client.observeConversation(
      { accountId: emailAccountId, conversationId: id },
      { after: null, pageSize },
    );
  }, [client, emailAccountId, id, pageSize]);
  const snapshot = useQuerySnapshot(createHandle);
  const view = useStableConversationView(snapshot.data);
  const requestedContent = useRef({ createHandle, ids: new Set<string>() });

  useEffect(() => {
    if (!client || !view) return;
    // The view can republish several times before bodies arrive; one request
    // per message for each observation is enough.
    if (requestedContent.current.createHandle !== createHandle) {
      requestedContent.current = { createHandle, ids: new Set() };
    }
    requestMissingMessageContent(client, view, requestedContent.current.ids);
  }, [client, createHandle, view]);

  const localData = useMemo<ThreadResponse | undefined>(() => {
    if (!id || !view) return;
    return conversationViewToThreadResponse(view, { includeDrafts });
  }, [id, includeDrafts, view]);

  const missingLocally =
    Boolean(options?.fetchWhenMissing && id && client) &&
    isMissingConversation(snapshot);
  const remote = useSWR<ThreadResponse>(
    missingLocally && id && emailAccountId
      ? [remoteThreadUrl(id, includeDrafts), emailAccountId]
      : null,
    { revalidateOnFocus: false },
  );
  const data = missingLocally ? remote.data : localData;

  const mutate = useCallback(async () => {
    if (!client || !emailAccountId) return data;
    await client.requestSync([emailAccountId]);
    if (view) {
      await Promise.all(
        view.messages.map((message) =>
          client.ensureMessageContent(message.key),
        ),
      );
    }
    return data;
  }, [client, data, emailAccountId, view]);

  const isLoading = missingLocally
    ? !remote.data && !remote.error
    : Boolean(id) && (!client || !data) && snapshot.status !== "error";
  const errorCode = missingLocally
    ? remote.error
      ? "remote_failed"
      : undefined
    : snapshot.error?.code;
  // Kept referentially stable so a memoized reader only re-renders when the
  // conversation actually changes.
  const error = useMemo(() => conversationQueryError(errorCode), [errorCode]);
  const loadingMore = snapshot.refreshing && pageSize > CONVERSATION_PAGE_SIZE;
  const localAvailability = useMemo(() => {
    if (missingLocally || !data || !view) return;
    return {
      missingBodyIds: missingConversationBodyIds(view),
      outgoing: conversationOutgoingMessages(view),
      sendOperationIds: conversationSendOperationIds(view),
      hasMore: Boolean(view.nextPage),
      loadingMore,
      loadMore: () =>
        setPagination({
          accountId: emailAccountId,
          id,
          pageSize: pageSize + CONVERSATION_PAGE_SIZE,
        }),
    };
  }, [data, emailAccountId, id, loadingMore, missingLocally, pageSize, view]);

  return {
    data,
    error,
    isLoading,
    isValidating: snapshot.refreshing,
    mutate,
    localAvailability,
  };
}

/** The store answered, and holds nothing for this conversation. */
export function isMissingConversation(
  snapshot: Pick<QuerySnapshot<ConversationView>, "status" | "data" | "error">,
) {
  if (snapshot.status === "error") return snapshot.error?.code === "not_found";
  if (snapshot.status !== "ready" || !snapshot.data) return false;
  return snapshot.data.messages.length === 0 && !snapshot.data.outgoing?.length;
}

function remoteThreadUrl(id: string, includeDrafts?: boolean) {
  const params = new URLSearchParams({
    includeDrafts: includeDrafts ? "true" : "false",
  });
  return `/api/threads/${encodeURIComponent(id)}?${params}`;
}

function conversationQueryError(
  code: string | undefined,
): { error: string; info: { error: string } } | undefined {
  if (!code) return;
  const message =
    code === "not_found"
      ? "This conversation isn't available yet."
      : "Couldn't open this conversation.";
  return { error: message, info: { error: message } };
}

// Writes elsewhere, such as saving a new draft, can republish this view with
// the same messages. Keeping the previous view spares the open reader a full
// re-render for them.
function useStableConversationView(view: ConversationView | null) {
  const previous = useRef<{ key: string; view: ConversationView } | null>(null);
  return useMemo(() => {
    if (!view) return view;
    const key = JSON.stringify([
      view.key,
      view.messages,
      view.outgoing,
      view.nextPage,
    ]);
    if (previous.current?.key === key) return previous.current.view;
    previous.current = { key, view };
    return view;
  }, [view]);
}
