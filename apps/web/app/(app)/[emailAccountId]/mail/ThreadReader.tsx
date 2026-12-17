"use client";

import {
  useCallback,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import dynamic from "next/dynamic";
import { Trans, useLingui } from "@lingui/react/macro";
import { AlertCircleIcon, Loader2Icon, MailIcon } from "lucide-react";
import { latestShownMessage } from "@/app/(app)/[emailAccountId]/mail/latest-shown-message";
import { ReaderToolbar } from "@/app/(app)/[emailAccountId]/mail/ReaderToolbar";
import { ThreadSummaryLine } from "@/app/(app)/[emailAccountId]/mail/ThreadSummaryLine";
import { MailReaderSurface } from "@inboxzero/mail-ui/MailReaderSurface";
import { isThreadStarred } from "@/app/(app)/[emailAccountId]/mail/star-state";
import { useThreadTranslation } from "@/app/(app)/[emailAccountId]/mail/use-thread-translation";
import type {
  ListThread,
  MailLayoutMode,
} from "@/app/(app)/[emailAccountId]/mail/types";
import { EmailThread } from "@/components/email-list/EmailThread";
import type { ThreadMessage } from "@/components/email-list/types";
import { getEmailMessageCellLabels } from "@/components/EmailMessageCellLabels";
import { LoadingContent } from "@/components/LoadingContent";
import { getSWRFetchErrorMessage } from "@/providers/swr-error";
import { Button } from "@/components/ui/button";
import type { EmailLabels } from "@/providers/email-label-types";
import { useAccount } from "@/providers/EmailAccountProvider";
import { useHiddenDraftMessageIds } from "@/hooks/useHiddenDraftMessageIds";
import { extractEmailAddress, extractNameFromEmail } from "@/utils/email";
import { PublisherDiscussion } from "@/components/team-comments/PublisherDiscussion";
import type { OutgoingThreadMessage } from "@/utils/mail-engine/conversation-thread";
import { getConversationSubject } from "@/utils/email/subject";

const SenderContextPanel = dynamic(
  () =>
    import("@/app/(app)/[emailAccountId]/mail/SenderContextPanel").then(
      (module) => module.SenderContextPanel,
    ),
  { ssr: false },
);

/**
 * Below this the reader would be squeezed too far by a pane beside it, so the
 * sender profile slides over the reader instead.
 */
const INLINE_SENDER_CONTEXT_MIN_WIDTH = 880;

export type ThreadReaderProps = {
  enableMessageNavigation: boolean;
  /** The row that is open. It may lag behind the selected thread while loading. */
  thread: ListThread | null;
  /** The selected thread, including while its row and messages are loading. */
  threadId: string | null;
  /** Whether the deferred detail selection has caught up to the open row. */
  detailSelectionSettled: boolean;
  loading: boolean;
  error?: ComponentProps<typeof LoadingContent>["error"];
  /**
   * Messages currently available to the reader, including partial local pages.
   */
  messages: ThreadMessage[];
  localAvailability?: {
    missingBodyIds: Set<string>;
    outgoing: OutgoingThreadMessage[];
    sendOperationIds: Map<string, string>;
    hasMore: boolean;
    loadingMore: boolean;
    loadMore: () => unknown;
  };
  userLabels: EmailLabels;
  layout: MailLayoutMode;
  labelHref: (labelId: string) => string;
  onRemoveLabel?: (labelId: string) => void;
  onBackToInbox: () => void;
  onSnooze: () => void;
  onArchive: () => void;
  onMoveToInbox?: () => void;
  isUnread: boolean;
  onMarkRead: () => void;
  onMarkUnread: () => void;
  /** Refreshes the open thread after a reply is sent or a draft changes. */
  refetch: () => void;
  /** Opens a different provider thread when a sent message starts one. */
  onSendSuccess?: (
    messageId: string,
    sentThreadId: string,
    repliedThreadId: string,
  ) => void;
  /**
   * Set by the reply action. Left unset the composer still opens on its own for
   * a message that already has an AI draft.
   */
  autoOpenReplyForMessageId?: string;
  /** The reply opened by `autoOpenReplyForMessageId` goes to everyone. */
  autoOpenReplyAll?: boolean;
  /** Changes with every reply request, so a repeated one is not ignored. */
  autoOpenReplyRequestId?: number;
  autoOpenForwardForMessageId?: string;
  showActionShortcuts?: boolean;
  showChat?: boolean;
  /** The ⋯ dropdown, i.e. `ThreadActionsMenu`, composed by the shell. */
  menu?: ReactNode;
  renderMessageMenu?: (message: ThreadMessage) => ReactNode;
  /** Shows Auto Summarize's AI line above long conversations. */
  autoSummarize?: boolean;
  onToggleAutoSummarize?: () => void;
  /** Instant Reply under a conversation whose newest message waits for the user. */
  instantReply?: ComponentProps<typeof EmailThread>["instantReply"];
};

export function ThreadReader({
  enableMessageNavigation,
  thread,
  threadId,
  detailSelectionSettled,
  loading,
  error,
  messages,
  localAvailability,
  userLabels,
  layout,
  labelHref,
  onRemoveLabel,
  onBackToInbox,
  onSnooze,
  onArchive,
  onMoveToInbox,
  isUnread,
  onMarkRead,
  onMarkUnread,
  refetch,
  onSendSuccess,
  autoOpenReplyForMessageId,
  autoOpenReplyAll,
  autoOpenReplyRequestId,
  autoOpenForwardForMessageId,
  menu,
  showActionShortcuts = true,
  showChat = true,
  renderMessageMenu,
  autoSummarize = false,
  onToggleAutoSummarize,
  instantReply,
}: ThreadReaderProps) {
  const { t } = useLingui();
  const [senderContext, setSenderContext] = useState<{
    messageId: string;
    senderEmail: string;
    senderName: string;
  } | null>(null);
  const [readerRef, readerWidth] = useElementWidth();
  const { emailAccountId } = useAccount();
  const hiddenDraftMessageIds = useHiddenDraftMessageIds(emailAccountId);
  const headerMessage =
    latestShownMessage(thread?.messages ?? [], hiddenDraftMessageIds) ??
    latestShownMessage(messages, hiddenDraftMessageIds) ??
    thread?.messages.at(-1) ??
    messages.at(-1);
  const translation = useThreadTranslation(
    emailAccountId,
    headerMessage?.threadId,
  );
  const translatedSubject = translation?.showOriginal
    ? undefined
    : translation?.subject;

  // A failed refresh must not tear down a conversation and its active reply
  // when we already have messages to display.
  if (
    (error && messages.length === 0) ||
    (!headerMessage && !localAvailability)
  ) {
    return (
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 px-6 py-16 text-center"
        data-detail-selection-settled={detailSelectionSettled}
        data-testid="thread-reader"
      >
        <LoadingContent
          error={error}
          loading={loading}
          errorComponent={<ThreadReaderError error={error} onRetry={refetch} />}
          loadingComponent={
            <Loader2Icon
              aria-label={t`Loading email`}
              className="size-6 animate-spin text-muted-foreground"
            />
          }
        >
          <MailIcon className="size-6 text-muted-foreground" />
          <div className="text-foreground text-sm">
            <Trans>Nothing selected</Trans>
          </div>
          <div className="text-muted-foreground text-xs">
            <Trans>Pick another view, or head back to the inbox.</Trans>
          </div>
        </LoadingContent>
      </div>
    );
  }

  const labels =
    getEmailMessageCellLabels({
      labelIds: headerMessage?.labelIds,
      userLabels,
    }) ?? [];

  const renderToolbar = (
    messageExpansion?: ComponentProps<typeof ReaderToolbar>["messageExpansion"],
  ) => (
    <ReaderToolbar
      isStarred={isThreadStarred(
        thread?.messages.length ? thread.messages : messages,
      )}
      isUnread={isUnread}
      messageExpansion={messageExpansion}
      labelHref={labelHref}
      labels={labels}
      menu={menu}
      showActionShortcuts={showActionShortcuts}
      showChat={showChat}
      onSnooze={onSnooze}
      onArchive={onArchive}
      onMoveToInbox={onMoveToInbox}
      onMarkRead={onMarkRead}
      onMarkUnread={onMarkUnread}
      onBackToInbox={onBackToInbox}
      onRemoveLabel={onRemoveLabel}
      subject={
        translatedSubject ??
        getConversationSubject(
          thread?.messages.length ? thread.messages : messages,
        ) ??
        t`Conversation`
      }
    />
  );

  return (
    <MailReaderSurface
      containerRef={readerRef}
      detailSelectionSettled={detailSelectionSettled}
      layout={layout}
      localAvailability={localAvailability}
      renderLoadMoreButton={({ disabled, loading, onClick }) => (
        <Button
          className="mb-4"
          disabled={disabled}
          onClick={onClick}
          variant="outline"
        >
          {loading ? (
            <Trans>Loading messages…</Trans>
          ) : (
            <Trans>Load older messages</Trans>
          )}
        </Button>
      )}
      sidePanel={
        senderContext ? (
          <SenderContextPanel
            messageId={senderContext.messageId}
            threadId={threadId ?? undefined}
            onClose={() => setSenderContext(null)}
            senderEmail={senderContext.senderEmail}
            senderName={senderContext.senderName}
            variant={
              readerWidth >= INLINE_SENDER_CONTEXT_MIN_WIDTH
                ? "inline"
                : "sheet"
            }
          />
        ) : null
      }
    >
      {messages.length > 0 ? (
        <EmailThread
          renderToolbar={(messageExpansion) => (
            <>
              {renderToolbar(messageExpansion)}
              {autoSummarize && emailAccountId && (
                <ThreadSummaryLine
                  key={threadId}
                  emailAccountId={emailAccountId}
                  messages={messages}
                  onHide={onToggleAutoSummarize}
                />
              )}
            </>
          )}
          renderMessageMenu={renderMessageMenu}
          enableMessageNavigation={enableMessageNavigation}
          instantReply={instantReply}
          autoOpenReplyForMessageId={autoOpenReplyForMessageId}
          autoOpenReplyAll={autoOpenReplyAll}
          autoOpenReplyRequestId={autoOpenReplyRequestId}
          autoOpenForwardForMessageId={autoOpenForwardForMessageId}
          key={threadId}
          messages={messages}
          missingBodyIds={localAvailability?.missingBodyIds}
          outgoing={localAvailability?.outgoing}
          sendOperationIds={localAvailability?.sendOperationIds}
          onMarkDone={onArchive}
          onOpenSenderContext={(message) => {
            const senderEmail = extractEmailAddress(message.headers.from);
            setSenderContext({
              messageId: message.id,
              senderEmail,
              senderName:
                extractNameFromEmail(message.headers.from) || senderEmail,
            });
          }}
          refetch={refetch}
          onSendSuccess={onSendSuccess}
          onThreadDiscarded={
            // A partially loaded conversation can look draft-only, so only
            // leave once every message is here to say it is.
            localAvailability?.hasMore ? undefined : onBackToInbox
          }
          showReplyButton
        />
      ) : (
        renderToolbar()
      )}
      {emailAccountId && threadId && messages.length > 0 && (
        <PublisherDiscussion
          key={`${emailAccountId}:${threadId}`}
          emailAccountId={emailAccountId}
          threadId={threadId}
        />
      )}
    </MailReaderSurface>
  );
}

/**
 * Loading a thread can fail for reasons the reader can recover from, such as a
 * message that the provider has not made readable yet, so this offers a retry
 * instead of the generic app-wide error screen.
 */
function ThreadReaderError({
  error,
  onRetry,
}: {
  error: ThreadReaderProps["error"];
  onRetry: () => void;
}) {
  return (
    <>
      <AlertCircleIcon className="size-6 text-muted-foreground" />
      <div className="text-foreground text-sm">
        <Trans>Couldn't open this conversation</Trans>
      </div>
      <div className="text-muted-foreground text-xs">
        {getSWRFetchErrorMessage(error?.info)}
      </div>
      <Button className="mt-2" onClick={onRetry} size="sm" variant="outline">
        <Trans>Try again</Trans>
      </Button>
    </>
  );
}

/**
 * A callback ref rather than an effect: the reader mounts its measured element
 * only once a thread is open, after the loading branch has come and gone.
 */
function useElementWidth() {
  const [width, setWidth] = useState(0);
  const ref = useCallback((element: HTMLElement | null) => {
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      setWidth(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return [ref, width] as const;
}
