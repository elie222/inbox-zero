import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuerySnapshot } from "@inboxzero/mail-react/use-query-snapshot";
import type { QuerySnapshot } from "@inboxzero/mail-core/queries";
import type { ConversationView } from "@inboxzero/mail-core/ports/mail-store";
import { useOptionalMailClient } from "@inboxzero/mail-react/MailEngineProvider";
import type { ThreadResponse } from "@/app/api/threads/[id]/route";
import { useAccount } from "@/providers/EmailAccountProvider";
import { hasDesktopMailEngineIpc } from "@/utils/mail-engine/desktop-ipc";
import { useMailEngineDemand } from "@/utils/mail-engine/MailEngineHost";
import {
  CONVERSATION_PAGE_SIZE,
  conversationOutgoingMessages,
  conversationSendOperationIds,
  conversationViewToThreadResponse,
  missingConversationBodyIds,
  requestMissingMessageContent,
} from "@/utils/mail-engine/conversation-thread";

const LEGACY_IPC_PAGE_LIMIT = 100;

const EMPTY_SNAPSHOT: QuerySnapshot<ConversationView> = {
  status: "loading",
  revision: null,
  data: null,
  refreshing: false,
  error: null,
};

const EMPTY_HANDLE = {
  getSnapshot: () => EMPTY_SNAPSHOT,
  subscribe: () => () => undefined,
  close: () => undefined,
};

export type ReaderPreview = {
  emailAccountId: string;
  threadId: string;
  messages: Pick<
    ThreadResponse["thread"]["messages"][number],
    "id" | "textPlain" | "textHtml" | "attachments" | "inline"
  >[];
};

export function useThread(
  {
    id,
    emailAccountId: explicitEmailAccountId,
  }: { id: string | null; emailAccountId?: string },
  options?: {
    includeDrafts?: boolean;
    includeUnscopedDeletions?: boolean;
    localMail?: boolean;
    parseReplies?: boolean;
    preview?: ReaderPreview;
  },
) {
  const engineStatus = useMailEngineDemand(Boolean(id));
  const { emailAccountId: currentEmailAccountId } = useAccount();
  const emailAccountId = explicitEmailAccountId ?? currentEmailAccountId;
  const client = useOptionalMailClient();
  const preview =
    options?.preview?.emailAccountId === emailAccountId &&
    options?.preview?.threadId === id
      ? options.preview
      : undefined;
  const includeUnscopedDeletions = preview
    ? true
    : options?.includeUnscopedDeletions;
  const retryEngine =
    typeof engineStatus === "object" ? engineStatus.retry : undefined;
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
      return EMPTY_HANDLE;
    }
    return client.observeConversation(
      { accountId: emailAccountId, conversationId: id },
      { after: null, pageSize, includeUnscopedDeletions },
    );
  }, [client, emailAccountId, id, pageSize, includeUnscopedDeletions]);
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

  // Preserve the image policy for the entire handoff, even after local hydration.
  const projection = useMemo(() => {
    if (!id || !view) return;
    const data = conversationViewToThreadResponse(view, { includeDrafts });
    const missingBodyIds = missingConversationBodyIds(view);
    // Keep hydration running against the original view. Only local rows can borrow preview content.
    if (preview && missingBodyIds.size) {
      const bodies = new Map(
        preview.messages.map((message) => [message.id, message]),
      );
      for (const message of data.thread.messages) {
        if (!missingBodyIds.has(message.id)) continue;
        const body = bodies.get(message.id);
        if (
          !body ||
          !(
            body.textHtml ||
            body.textPlain ||
            body.attachments?.length ||
            body.inline?.length
          )
        )
          continue;
        message.attachments = body.attachments;
        message.inline = body.inline;
        message.textHtml = body.textHtml;
        message.textPlain = body.textPlain;
        missingBodyIds.delete(message.id);
      }
    }
    return { data, missingBodyIds };
  }, [id, includeDrafts, view, preview]);
  const data = projection?.data;

  const mutate = useCallback(async () => {
    if (retryEngine) {
      retryEngine();
      return data;
    }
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
  }, [client, data, emailAccountId, view, retryEngine]);

  const mailboxUnavailable =
    Boolean(retryEngine) || snapshot.status === "unavailable";
  const isLoading =
    Boolean(id) &&
    !mailboxUnavailable &&
    (!client || !data) &&
    snapshot.status !== "error";
  const errorCode =
    snapshot.error?.code ?? (mailboxUnavailable ? "unavailable" : undefined);
  // Kept referentially stable so a memoized reader only re-renders when the
  // conversation actually changes.
  const error = useMemo(() => conversationQueryError(errorCode), [errorCode]);
  const loadingMore = snapshot.refreshing && pageSize > CONVERSATION_PAGE_SIZE;
  // Keep the first page subscribed. Legacy desktop engines can reject the optional larger read.
  const checkLegacyPage = Boolean(
    options?.includeUnscopedDeletions &&
      snapshot.status === "ready" &&
      view?.nextPage &&
      !view.deletionSession &&
      pageSize < LEGACY_IPC_PAGE_LIMIT,
  );
  const legacyPage = useQuerySnapshot(
    useCallback(() => {
      if (!client || !emailAccountId || !id || !checkLegacyPage)
        return EMPTY_HANDLE;
      return client.observeConversation(
        { accountId: emailAccountId, conversationId: id },
        { after: null, pageSize: LEGACY_IPC_PAGE_LIMIT },
      );
    }, [client, emailAccountId, id, checkLegacyPage]),
  );
  const legacyMessages =
    legacyPage.status === "ready" &&
    coversRevision(legacyPage.revision, snapshot.revision)
      ? legacyPage.data?.messages
      : undefined;
  const localAvailability = useMemo(() => {
    if (!projection || !view) return;
    const limit =
      view.readerPageLimit ??
      (hasDesktopMailEngineIpc()
        ? LEGACY_IPC_PAGE_LIMIT
        : Number.POSITIVE_INFINITY);
    const canLoadMore = Boolean(view.nextPage) && pageSize < limit;
    const reachable =
      preview && view.readerMessageIds
        ? new Set(view.readerMessageIds)
        : undefined;
    const previewOutOfReach = Boolean(
      reachable &&
        preview?.messages.some((message) => !reachable.has(message.id)),
    );
    return {
      hasMessages: view.messages.length > 0,
      draftIds: (legacyMessages ?? view.messages)
        .filter((message) => message.metadata.roles.includes("draft"))
        .map((message) => message.key.messageId),
      requestSync: () => client?.requestSync([view.key.accountId]),
      allowRemoteImages: !preview,
      missingBodyIds: projection.missingBodyIds,
      failedBodyRetries: new Map(
        view.messages
          // SQLite also reports an unresolved download as not_requested.
          .filter(
            ({ content }) =>
              content.status === "unavailable" ||
              content.status === "not_requested",
          )
          .map(
            ({ key }) =>
              [key.messageId, () => client?.ensureMessageContent(key)] as const,
          ),
      ),
      retryBody: (id: string) => {
        const message = view.messages.find(({ key }) => key.messageId === id);
        if (message && client) return client.ensureMessageContent(message.key);
      },
      outgoing: conversationOutgoingMessages(view),
      sendOperationIds: conversationSendOperationIds(view),
      readerMessageIds: view.readerMessageIds,
      recentNonDraftMessageIds:
        view.recentNonDraftMessageIds ??
        legacyMessages
          ?.filter((message) => !message.metadata.roles.includes("draft"))
          .map((message) => message.key.messageId),
      deletedMessageIds: view.deletedMessageIds,
      unscopedDeletionIds: view.unscopedDeletionIds,
      partialRevision: view.nextPage ? snapshot.revision : undefined,
      hasMore: Boolean(view.nextPage),
      canLoadMore,
      previewOutOfReach,
      loadingMore,
      loadMore: () => {
        if (!canLoadMore) return;
        setPagination({
          accountId: emailAccountId,
          id,
          pageSize: Math.min(limit, pageSize + CONVERSATION_PAGE_SIZE),
        });
      },
    };
  }, [
    client,
    projection,
    preview,
    emailAccountId,
    id,
    loadingMore,
    pageSize,
    view,
    legacyMessages,
    snapshot.revision,
  ]);

  return {
    data,
    error,
    isLoading,
    isValidating: snapshot.refreshing,
    revision: snapshot.revision,
    allowProviderFallback:
      !mailboxUnavailable &&
      (engineStatus === "unavailable" ||
        (snapshot.status === "ready" && !view?.deletionSession)),
    deletionSession:
      snapshot.status === "ready" ? view?.deletionSession : undefined,
    mutate,
    localAvailability,
  };
}

export function useConversationMembership(
  emailAccountId: string,
  id: string,
  messageIds: Set<string> | undefined,
  revision: QuerySnapshot<ConversationView>["revision"],
) {
  const client = useOptionalMailClient();
  const createHandle = useCallback(() => {
    if (!client || !messageIds?.size || messageIds.size > 1000) {
      return EMPTY_HANDLE;
    }
    return client.observeConversation(
      { accountId: emailAccountId, conversationId: id },
      { after: null, pageSize: 1, checkMessageIds: [...messageIds] },
    );
  }, [client, emailAccountId, id, messageIds]);
  const snapshot = useQuerySnapshot(createHandle);
  if (
    !client ||
    !messageIds?.size ||
    messageIds.size > 1000 ||
    !revision ||
    snapshot.status === "error" ||
    snapshot.status === "unavailable" ||
    (snapshot.status === "ready" && !snapshot.data?.matchedMessageIds)
  )
    return { status: "unavailable", data: undefined } as const;
  // Never apply deletion evidence older than the current mailbox view.
  if (
    snapshot.status !== "ready" ||
    !coversRevision(snapshot.revision, revision)
  )
    return { status: "pending", data: undefined } as const;
  return { status: "ready", data: snapshot.data } as const;
}

function coversRevision(
  candidate: QuerySnapshot<ConversationView>["revision"],
  current: QuerySnapshot<ConversationView>["revision"],
) {
  return (
    candidate &&
    current &&
    candidate.databaseEpoch === current.databaseEpoch &&
    candidate.sequence >= current.sequence
  );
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
      view.recentNonDraftMessageIds,
      view.readerPageLimit,
      view.readerMessageIds,
      view.deletedMessageIds,
      view.unscopedDeletionIds,
      view.deletionSession,
    ]);
    if (previous.current?.key === key) return previous.current.view;
    previous.current = { key, view };
    return view;
  }, [view]);
}
