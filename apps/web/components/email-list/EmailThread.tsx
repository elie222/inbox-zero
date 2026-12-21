import { OpenedConversationAttachments } from "./OpenedConversationAttachments";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useRef,
  type ReactNode,
} from "react";
import { isSendCommandFor } from "@/app/(app)/[emailAccountId]/compose/queued-reply";
import { useHotkeys } from "react-hotkeys-hook";
import { useReaderCommands } from "@/components/email-list/reader-commands";
import { isTypingTarget } from "@/lib/shortcuts/registry";
import { ChevronsDownUpIcon, ChevronsUpDownIcon } from "lucide-react";
import { Tooltip } from "@/components/Tooltip";
import type { ThreadMessage } from "@/components/email-list/types";
import { EmailMessage } from "@/components/email-list/EmailMessage";
import { LinksAndAttachmentsDialog } from "@/components/email-list/LinksAndAttachmentsDialog";
import { useAccount } from "@/providers/EmailAccountProvider";
import { useReplyDrafts } from "@/hooks/useReplyDrafts";
import { ThreadDeliveryStatus } from "@/components/email-list/ThreadDeliveryStatus";
import { useHiddenDraftMessageIds } from "@/hooks/useHiddenDraftMessageIds";
import { useDraftSaveInFlight } from "@/hooks/useDraftSaveInFlight";
import { Button } from "@/components/ui/button";
import { cn } from "@/utils";
import {
  getDraftSessionMessageId,
  getLatestDraftMessageId,
  getReplyDraftMode,
  getReplyDraftSessionId,
  type ReplyDraftMode,
  type StoredReplyDraft,
} from "@/utils/mail-engine/reply-drafts";
import { internalDateToDate } from "@/utils/date";
import { GmailLabel } from "@/utils/gmail/label";
import { useSentMessageOpens } from "@/hooks/useSentMessageOpens";
import type { OutgoingThreadMessage } from "@/utils/mail-engine/conversation-thread";
import {
  InstantReplyBar,
  type InstantReplyMode,
} from "@/components/email-list/InstantReplyBar";
import { extractEmailAddress } from "@/utils/email";

const NO_OUTGOING: OutgoingThreadMessage[] = [];
// A send that never reaches the thread, or a body that never measures, must not
// hold its composer open.
const SENT_REPLY_HANDOFF_TIMEOUT_MS = 1000;

export function EmailThread({
  messages,
  missingBodyIds,
  outgoing = NO_OUTGOING,
  sendOperationIds,
  refetch,
  showReplyButton,
  autoOpenReplyForMessageId,
  autoOpenReplyAll = false,
  autoOpenReplyRequestId,
  autoOpenForwardForMessageId,
  topRightComponent,
  onSendSuccess,
  onMarkDone,
  onOpenSenderContext,
  onThreadDiscarded,
  withHeader,
  renderToolbar,
  renderMessageMenu,
  enableMessageNavigation = false,
  instantReply,
}: {
  messages: ThreadMessage[];
  missingBodyIds?: Set<string>;
  /** Sends queued on this device, shown after the thread until they sync. */
  outgoing?: OutgoingThreadMessage[];
  /** The send each confirmed message came from, so it replaces its outgoing copy in place. */
  sendOperationIds?: Map<string, string>;
  refetch: () => void;
  showReplyButton: boolean;
  autoOpenReplyForMessageId?: string;
  autoOpenReplyAll?: boolean;
  autoOpenReplyRequestId?: number;
  autoOpenForwardForMessageId?: string;
  topRightComponent?: React.ReactNode;
  onSendSuccess?: (
    messageId: string,
    sentThreadId: string,
    repliedThreadId: string,
  ) => void;
  onMarkDone?: () => void;
  onOpenSenderContext?: (message: ThreadMessage) => void;
  /** The conversation's only message was a draft, and it has been discarded. */
  onThreadDiscarded?: () => void;
  withHeader?: boolean;
  enableMessageNavigation?: boolean;
  renderMessageMenu?: (message: ThreadMessage) => ReactNode;
  /** Instant Reply's suggestions under a conversation that waits for the user. */
  instantReply?: {
    enabled: boolean;
    onUse: (text: string, mode: InstantReplyMode) => void;
  };
  renderToolbar?: (controls: {
    allExpanded: boolean;
    canExpand: boolean;
    onToggleAll: () => void;
  }) => ReactNode;
}) {
  const { emailAccountId, userEmail } = useAccount();
  const threadId = messages[0]?.threadId ?? "";
  const { drafts: localDrafts, isLoading: draftsLoading } = useReplyDrafts(
    emailAccountId,
    threadId,
    [
      ...messages
        .filter((message) => !message.labelIds?.includes(GmailLabel.DRAFT))
        .map((message) => getComposerMessageId(message.id, sendOperationIds)),
      ...outgoing.map((item) => item.message.id),
    ],
  );
  const { data: sentMessageOpens } = useSentMessageOpens(threadId || null);
  const hiddenDraftMessageIds = useHiddenDraftMessageIds(emailAccountId);
  // Concealed from the moment the send is submitted, because the thread can
  // render its message before the composer learns the send was queued. The
  // drafts shown at submit stay shown until then too: a send drops the mailbox
  // draft it replaces, which would remove its composer before the message can
  // take its place.
  const [sentReplyHandoff, setSentReplyHandoff] = useState<{
    operationId: string;
    heldDrafts: ThreadMessage[];
    release?: () => void;
  }>();
  const heldDrafts = sentReplyHandoff?.heldDrafts;
  // Gmail saves a draft as a new message, which sync can deliver before the
  // save says which open composer it belongs to. Until then the thread keeps
  // the drafts it had, so that copy can't replace the editor being typed in.
  const draftSaving = useDraftSaveInFlight(emailAccountId, threadId);
  const [draftsBeforeSave, setDraftsBeforeSave] = useState<ThreadMessage[]>();
  if (draftSaving && !draftsBeforeSave)
    setDraftsBeforeSave(messages.filter(isDraftMessage));
  if (!draftSaving && draftsBeforeSave) setDraftsBeforeSave(undefined);
  const threadMessages = useMemo(() => {
    const shown = draftsBeforeSave
      ? [
          ...messages.filter((message) => !isDraftMessage(message)),
          ...draftsBeforeSave,
        ]
      : messages;
    return heldDrafts ? withHeldDrafts(shown, heldDrafts) : shown;
  }, [messages, draftsBeforeSave, heldDrafts]);
  const shownHiddenDraftMessageIds = useMemo(
    () =>
      heldDrafts
        ? hiddenDraftMessageIds.filter(
            (id) => !heldDrafts.some((draft) => draft.id === id),
          )
        : hiddenDraftMessageIds,
    [hiddenDraftMessageIds, heldDrafts],
  );
  const organizedMessages = useMemo(
    (): Array<{
      message: ThreadMessage;
      draftMessages: ThreadMessage[];
      outgoing?: OutgoingThreadMessage;
    }> => [
      ...organizeThreadMessages(
        withoutDraftMessages(
          withoutReplacedDrafts(threadMessages, emailAccountId),
          [
            ...localDrafts.flatMap(
              (draft) => draft.content?.providerDraftMessageIds ?? [],
            ),
            ...shownHiddenDraftMessageIds,
            // Opening a mailbox copy before the local lookup creates a second session.
            ...(draftsLoading
              ? threadMessages.map((message) => message.id)
              : []),
          ],
        ),
      ),
      ...outgoing.map((item) => ({
        message: {
          ...item.message,
          headers: { ...item.message.headers, from: userEmail },
        },
        draftMessages: [],
        outgoing: item,
      })),
    ],
    [
      threadMessages,
      emailAccountId,
      localDrafts,
      draftsLoading,
      shownHiddenDraftMessageIds,
      outgoing,
      userEmail,
    ],
  );

  // A conversation whose only message is a draft — how the Drafts folder lists
  // one — stops existing the moment that draft is discarded.
  const isDraftOnlyConversation =
    organizedMessages.length === 1 &&
    Boolean(organizedMessages[0].message.labelIds?.includes(GmailLabel.DRAFT));
  const lastMessageId = organizedMessages.at(-1)?.message.id;
  // A reply that hasn't reached the provider has no id to thread on yet, so
  // replying to it threads on the newest message the provider has.
  const replyAnchor = organizedMessages.findLast(
    ({ message, outgoing }) =>
      !outgoing && !message.labelIds?.includes(GmailLabel.DRAFT),
  )?.message;

  const [expansionOverrides, setExpansionOverrides] = useState<
    Map<string, boolean>
  >(
    () =>
      new Map(
        organizedMessages
          .filter(({ message }) =>
            message.labelIds?.includes(GmailLabel.UNREAD),
          )
          .map(({ message }) => [message.id, true]),
      ),
  );
  const [activeCompose, setActiveCompose] = useState<{
    threadId: string;
    messageId: string;
  }>();
  const activeComposeMessageId =
    activeCompose?.threadId === threadId
      ? getComposerMessageId(activeCompose.messageId, sendOperationIds)
      : undefined;
  const [recoveredReply, setRecoveredReply] = useState<{
    messageId: string;
    mode: ReplyDraftMode;
    version: number;
    /** The reply request current when it was recovered; a later one wins. */
    replyRequestId: number | undefined;
  }>();
  useEffect(() => {
    const messageId = autoOpenForwardForMessageId ?? autoOpenReplyForMessageId;
    if (messageId) {
      setActiveCompose({ threadId, messageId });
      setExpansionOverrides((previous) =>
        new Map(previous).set(messageId, true),
      );
    }
  }, [autoOpenForwardForMessageId, autoOpenReplyForMessageId, threadId]);
  const expanded = (id: string, hasDraft: boolean) =>
    expansionOverrides.get(id) ?? (id === lastMessageId || hasDraft);
  // A sent reply keeps its local draft until delivery so undo can restore it,
  // but it is no longer an open draft. Leaving and returning to the thread
  // must not reopen it with a live Send button.
  const unsentLocalDrafts = useMemo(() => {
    const submitted = [
      ...outgoing.map((item) => item.operationId),
      ...(sendOperationIds?.values() ?? []),
    ];
    return localDrafts.filter((draft) => {
      const requestId = draft.content?.requestId;
      return !(
        requestId &&
        submitted.some((operationId) =>
          isSendCommandFor(operationId, requestId),
        )
      );
    });
  }, [localDrafts, outgoing, sendOperationIds]);
  const localDraftModeFor = (message: ThreadMessage) => {
    if (message.labelIds?.includes(GmailLabel.DRAFT)) return;
    return getLocalDraftMode(
      unsentLocalDrafts,
      getComposerMessageId(message.id, sendOperationIds),
    );
  };
  const hasLocalDraft = (message: ThreadMessage) =>
    Boolean(localDraftModeFor(message));
  const isAutoExpanded = (id: string) => {
    const organized = organizedMessages.find(
      ({ message }) => message.id === id,
    );
    return Boolean(
      organized &&
        (autoOpenReplyForMessageId === id ||
          autoOpenForwardForMessageId === id ||
          recoveredReply?.messageId === id ||
          organized.draftMessages.length > 0 ||
          hasLocalDraft(organized.message)),
    );
  };
  const allExpanded = organizedMessages.every(({ message }) =>
    expanded(message.id, isAutoExpanded(message.id)),
  );

  const toggleAll = () =>
    setExpansionOverrides(
      new Map(
        organizedMessages.map(({ message }) => [
          message.id,
          allExpanded ? message.id === lastMessageId : true,
        ]),
      ),
    );
  const currentDrafts = () =>
    messages.filter(
      (message) =>
        message.labelIds?.includes(GmailLabel.DRAFT) &&
        !hiddenDraftMessageIds.includes(message.id),
    );
  const concealSentReply = (operationId: string) => {
    setSentReplyHandoff({ operationId, heldDrafts: currentDrafts() });
    return () =>
      setSentReplyHandoff((current) =>
        current?.operationId === operationId && !current.release
          ? undefined
          : current,
      );
  };
  const awaitSentReply = (operationId: string) =>
    new Promise<void>((release) =>
      setSentReplyHandoff((current) => ({
        operationId,
        release,
        heldDrafts:
          current?.operationId === operationId
            ? current.heldDrafts
            : currentDrafts(),
      })),
    );
  useEffect(() => {
    if (!sentReplyHandoff?.release) return;
    const { operationId, release } = sentReplyHandoff;
    let frame = 0;
    const finish = () => {
      release();
      setSentReplyHandoff(undefined);
    };
    const timeout = setTimeout(finish, SENT_REPLY_HANDOFF_TIMEOUT_MS);
    // The row commits before its html body has been prepared and measured.
    const check = () => {
      const row = Array.from(
        threadRef.current?.querySelectorAll<HTMLElement>(
          "[data-send-operation-id]",
        ) ?? [],
      ).find((item) => item.dataset.sendOperationId === operationId);
      const bodies = row?.querySelectorAll<HTMLElement>("[data-email-ready]");
      if (
        bodies &&
        Array.from(bodies).every((body) => body.dataset.emailReady === "true")
      ) {
        clearTimeout(timeout);
        finish();
        return;
      }
      frame = requestAnimationFrame(check);
    };
    check();
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timeout);
      release();
    };
  }, [sentReplyHandoff]);
  const isConcealed = (sendOperationId?: string) =>
    Boolean(sendOperationId) &&
    sentReplyHandoff?.operationId === sendOperationId;
  const [selectedMessageId, setSelectedMessageId] = useState<string>();
  const selectedId = organizedMessages.some(
    ({ message }) => message.id === selectedMessageId,
  )
    ? selectedMessageId
    : lastMessageId;
  const threadRef = useRef<HTMLDivElement>(null);
  const [linksMessageId, setLinksMessageId] = useState<string>();
  const linksMessage = organizedMessages.find(
    ({ message }) => message.id === linksMessageId,
  )?.message;
  const selectRelativeMessage = (direction: -1 | 1, fromId = selectedId) => {
    const currentIndex = organizedMessages.findIndex(
      ({ message }) => message.id === fromId,
    );
    const nextIndex = Math.max(
      0,
      Math.min(organizedMessages.length - 1, currentIndex + direction),
    );
    const nextId = organizedMessages[nextIndex]?.message.id;
    if (!nextId) return;
    setSelectedMessageId(nextId);
    const element = Array.from(
      threadRef.current?.querySelectorAll<HTMLElement>(
        "[data-thread-message-id]",
      ) ?? [],
    ).find((item) => item.dataset.threadMessageId === nextId);
    element?.focus({ preventScroll: true });
    element?.scrollIntoView({ block: "nearest" });
  };
  useReaderCommands(enableMessageNavigation, (command) => {
    if (command === "nextMessage") selectRelativeMessage(1);
    else if (command === "previousMessage") selectRelativeMessage(-1);
    else if (command === "expandAllMessages") toggleAll();
    else if (command === "openLinksAndAttachments")
      setLinksMessageId(selectedId);
    else if (selectedId && organizedMessages.length > 1)
      setExpansionOverrides((previous) =>
        new Map(previous).set(
          selectedId,
          !expanded(selectedId, isAutoExpanded(selectedId)),
        ),
      );
  });
  useHotkeys(
    "arrowup,arrowdown",
    (event) => selectRelativeMessage(event.key === "ArrowUp" ? -1 : 1),
    {
      enabled: enableMessageNavigation,
      scopes: ["mail"],
      useKey: true,
      preventDefault: true,
      ignoreEventWhen: (event: KeyboardEvent) =>
        event.isComposing ||
        window.getSelection()?.isCollapsed === false ||
        isTypingTarget(event.target) ||
        (event.target instanceof Element &&
          Boolean(
            event.target.closest(
              '[role="dialog"], [role="menu"], [role="listbox"]',
            ),
          )),
    },
  );

  // Offered only while nothing is being written in the conversation and its
  // newest message is someone else's.
  const latestEntry = organizedMessages.at(-1);
  const latestReceived =
    latestEntry &&
    !latestEntry.outgoing &&
    latestEntry.draftMessages.length === 0 &&
    !isDraftMessage(latestEntry.message) &&
    !latestEntry.message.labelIds?.includes(GmailLabel.SENT) &&
    // Newsletters never get suggestions, so they are not even asked for.
    !latestEntry.message.headers["list-unsubscribe"] &&
    extractEmailAddress(latestEntry.message.headers.from).toLowerCase() !==
      userEmail?.toLowerCase()
      ? latestEntry.message
      : undefined;
  const showInstantReplies = Boolean(
    instantReply?.enabled &&
      threadId &&
      latestReceived &&
      !activeComposeMessageId &&
      !draftsLoading &&
      !draftSaving &&
      unsentLocalDrafts.length === 0 &&
      !organizedMessages.some(({ draftMessages }) => draftMessages.length),
  );

  return (
    <OpenedConversationAttachments
      allowUncached
      emailAccountId={emailAccountId}
      threadId={threadId}
    >
      <div className="min-w-0" ref={threadRef}>
        {renderToolbar?.({
          allExpanded,
          canExpand: organizedMessages.length > 1,
          onToggleAll: toggleAll,
        })}
        {withHeader && (
          <div className="flex items-center justify-between">
            <div className="font-semibold text-2xl text-foreground">
              {messages[0]?.headers.subject}
            </div>
            {topRightComponent && (
              <div className="flex items-center gap-2">{topRightComponent}</div>
            )}
          </div>
        )}

        {!renderToolbar && organizedMessages.length > 1 && (
          <div className="flex justify-end pt-2">
            <Tooltip
              content={
                allExpanded ? "Collapse all messages" : "Expand all messages"
              }
            >
              <Button
                aria-label={
                  allExpanded ? "Collapse all messages" : "Expand all messages"
                }
                onClick={toggleAll}
                size="iconXs"
                variant="ghostMuted"
              >
                {allExpanded ? (
                  <ChevronsDownUpIcon className="size-3.5" />
                ) : (
                  <ChevronsUpDownIcon className="size-3.5" />
                )}
              </Button>
            </Tooltip>
          </div>
        )}

        <ul className="relative flex flex-col gap-2 pt-1">
          {enableMessageNavigation && (
            <SelectionBar
              animateSelection={selectedMessageId === selectedId}
              selectedId={selectedId}
              selectedConcealed={organizedMessages.some(
                ({ message, outgoing }) =>
                  message.id === selectedId &&
                  isConcealed(
                    outgoing?.operationId ?? sendOperationIds?.get(message.id),
                  ),
              )}
            />
          )}
          {organizedMessages.map(({ message, draftMessages, outgoing }) => {
            const sendOperationId =
              outgoing?.operationId ?? sendOperationIds?.get(message.id);
            let autoOpenMode: ReplyDraftMode | undefined;
            if (autoOpenForwardForMessageId === message.id)
              autoOpenMode = "forward";
            else if (autoOpenReplyForMessageId === message.id)
              autoOpenMode = "reply";
            const recoveredMode =
              recoveredReply?.messageId === message.id &&
              recoveredReply.replyRequestId === autoOpenReplyRequestId
                ? recoveredReply.mode
                : undefined;
            const defaultComposeMode =
              recoveredMode ?? autoOpenMode ?? localDraftModeFor(message);
            return (
              <EmailMessage
                bodyAvailable={!missingBodyIds?.has(message.id)}
                missingBodyIds={missingBodyIds}
                onNavigateMessage={
                  enableMessageNavigation
                    ? (direction) =>
                        selectRelativeMessage(direction, message.id)
                    : undefined
                }
                selected={
                  enableMessageNavigation
                    ? message.id === selectedId
                    : undefined
                }
                onSelect={
                  enableMessageNavigation
                    ? () => setSelectedMessageId(message.id)
                    : undefined
                }
                hideComposer={Boolean(
                  activeComposeMessageId &&
                    activeComposeMessageId !==
                      getComposerMessageId(message.id, sendOperationIds),
                )}
                onStartCompose={() =>
                  setActiveCompose({ threadId, messageId: message.id })
                }
                defaultComposeMode={defaultComposeMode}
                defaultReplyAll={
                  autoOpenReplyAll && autoOpenMode === "reply" && !recoveredMode
                }
                replyRequestId={
                  autoOpenMode === "reply" && !recoveredMode
                    ? autoOpenReplyRequestId
                    : undefined
                }
                draftMessages={draftMessages}
                expanded={expanded(
                  message.id,
                  Boolean(defaultComposeMode) || draftMessages.length > 0,
                )}
                hasDraft={draftMessages.length > 0 || hasLocalDraft(message)}
                // A draft-only row follows its draft across Gmail's per-save
                // message IDs, and a sent row keeps the place of its outgoing copy.
                key={`${sendOperationId ?? getDraftSessionMessageId(emailAccountId, message.id)}:${recoveredReply?.messageId === message.id ? recoveredReply.version : 0}`}
                message={message}
                menu={renderMessageMenu?.(message)}
                replyAnchor={outgoing ? replyAnchor : undefined}
                composerSessionMessageId={
                  sendOperationId ? `outgoing:${sendOperationId}` : undefined
                }
                sendOperationId={sendOperationId}
                concealed={isConcealed(sendOperationId)}
                concealSentReply={concealSentReply}
                awaitSentReply={awaitSentReply}
                onReplySent={() => {
                  // The sent reply lands below as the newest message; keep this
                  // one open and let selection fall through to the reply.
                  setExpansionOverrides((prev) =>
                    new Map(prev).set(message.id, true),
                  );
                  setSelectedMessageId(undefined);
                }}
                onOpenSenderContext={onOpenSenderContext}
                onMarkDone={onMarkDone}
                onDraftDiscarded={
                  isDraftOnlyConversation ? onThreadDiscarded : undefined
                }
                onExpand={() =>
                  setExpansionOverrides((prev) =>
                    new Map(prev).set(message.id, true),
                  )
                }
                onSendSuccess={(messageId, sentThreadId) => {
                  setExpansionOverrides((prev) =>
                    new Map(prev).set(messageId, true),
                  );

                  onSendSuccess?.(messageId, sentThreadId, threadId);
                }}
                // A one-message thread has nothing to collapse back to.
                onToggle={
                  organizedMessages.length === 1
                    ? undefined
                    : () => {
                        setExpansionOverrides((prev) =>
                          new Map(prev).set(
                            message.id,
                            !expanded(
                              message.id,
                              Boolean(defaultComposeMode) ||
                                draftMessages.length > 0,
                            ),
                          ),
                        );
                      }
                }
                refetch={refetch}
                sentMessageOpen={sentMessageOpens?.opens[message.id]}
                showReplyButton={
                  showReplyButton &&
                  !message.labelIds?.includes(GmailLabel.DRAFT)
                }
              />
            );
          })}
        </ul>
        {showInstantReplies && instantReply && latestReceived && (
          <InstantReplyBar
            emailAccountId={emailAccountId}
            threadId={threadId}
            messageId={latestReceived.id}
            onUse={instantReply.onUse}
          />
        )}
        {threadId && (
          <ThreadDeliveryStatus
            emailAccountId={emailAccountId}
            canEditReply={showReplyButton}
            threadId={threadId}
            messageIds={messages.map((message) => message.id)}
            refetch={refetch}
            onEditReply={(messageId, mode) => {
              setActiveCompose({ threadId, messageId });
              setExpansionOverrides((previous) =>
                new Map(previous).set(messageId, true),
              );
              setRecoveredReply((previous) => ({
                messageId,
                mode,
                version: (previous?.version ?? 0) + 1,
                replyRequestId: autoOpenReplyRequestId,
              }));
            }}
          />
        )}
        {linksMessage && (
          <LinksAndAttachmentsDialog
            message={linksMessage}
            onClose={() => setLinksMessageId(undefined)}
          />
        )}
      </div>
    </OpenedConversationAttachments>
  );
}

function getComposerMessageId(
  messageId: string,
  sendOperationIds?: Map<string, string>,
) {
  const operationId = sendOperationIds?.get(messageId);
  return operationId ? `outgoing:${operationId}` : messageId;
}

function getLocalDraftMode(drafts: StoredReplyDraft[], messageId: string) {
  const latest = drafts
    .filter(
      (draft) =>
        draft.messageId === getReplyDraftSessionId(messageId, "reply") ||
        draft.messageId === getReplyDraftSessionId(messageId, "forward"),
    )
    .sort((left, right) => right.updatedAt - left.updatedAt)[0];
  if (!latest) return;
  return latest.messageId === getReplyDraftSessionId(messageId, "forward")
    ? ("forward" as const)
    : getReplyDraftMode(latest);
}

// Drafts without reply headers still belong to this conversation. Keep each
// composer, falling back to the latest message when its parent is unavailable.
export function organizeThreadMessages(messages: ThreadMessage[]) {
  const drafts: ThreadMessage[] = [];
  const regularMessages: ThreadMessage[] = [];

  for (const message of messages) {
    if (message.labelIds?.includes(GmailLabel.DRAFT)) drafts.push(message);
    else regularMessages.push(message);
  }

  if (regularMessages.length === 0) {
    return sortDraftsOldestFirst(drafts).map((draft) => ({
      message: draft,
      draftMessages: [draft],
    }));
  }

  const messagesByHeaderId = new Map<string, ThreadMessage>();
  for (const message of regularMessages) {
    const headerId = message.headers["message-id"];
    if (headerId && !messagesByHeaderId.has(headerId)) {
      messagesByHeaderId.set(headerId, message);
    }
  }
  const draftsByMessageId = new Map<string, ThreadMessage[]>();
  for (const draft of drafts) {
    const parentId =
      draft.headers.references?.trim().split(/\s+/).at(-1) ||
      draft.headers["in-reply-to"]?.trim();
    const parent = parentId ? messagesByHeaderId.get(parentId) : undefined;
    const target = parent ?? regularMessages.at(-1);
    if (!target) continue;
    const existing = draftsByMessageId.get(target.id);
    if (existing) existing.push(draft);
    else draftsByMessageId.set(target.id, [draft]);
  }

  return regularMessages.map((message) => ({
    message,
    draftMessages: sortDraftsOldestFirst(
      draftsByMessageId.get(message.id) ?? [],
    ),
  }));
}

function isDraftMessage(message: ThreadMessage) {
  return Boolean(message.labelIds?.includes(GmailLabel.DRAFT));
}

function withHeldDrafts(messages: ThreadMessage[], held: ThreadMessage[]) {
  const ids = new Set(messages.map((message) => message.id));
  const missing = held.filter((draft) => !ids.has(draft.id));
  return missing.length ? [...messages, ...missing] : messages;
}

// A saved draft's old and new Gmail messages can both be in the conversation
// until sync removes the old one. Only the latest save is the draft being edited.
function withoutReplacedDrafts(
  messages: ThreadMessage[],
  emailAccountId: string,
) {
  const messageIds = new Set(messages.map((message) => message.id));
  return messages.filter((message) => {
    if (!message.labelIds?.includes(GmailLabel.DRAFT)) return true;
    const latest = getLatestDraftMessageId(
      emailAccountId,
      getDraftSessionMessageId(emailAccountId, message.id),
    );
    return !latest || latest === message.id || !messageIds.has(latest);
  });
}

// A reply with files is saved to the mailbox while its composer is open, and
// stays there until a scheduled send goes out from it. The composer or the
// delivery status already shows it, so the saved copy would be a second editor.
function withoutDraftMessages(messages: ThreadMessage[], draftIds: string[]) {
  if (!draftIds.length) return messages;
  return messages.filter(
    (message) =>
      !message.labelIds?.includes(GmailLabel.DRAFT) ||
      !draftIds.includes(message.id),
  );
}

function sortDraftsOldestFirst(drafts: ThreadMessage[]) {
  return [...drafts].sort(
    (left, right) => draftRecency(left) - draftRecency(right),
  );
}

function draftRecency(draft: ThreadMessage) {
  const value = draft.internalDate ?? draft.headers.date;
  const time = internalDateToDate(value, { fallbackToNow: false }).getTime();
  return Number.isNaN(time) ? 0 : time;
}

// One bar for the whole thread so it can slide between messages. It only
// animates for deliberate selection changes; automatic selection and layout
// changes reposition it instantly so it never trails the card.
function SelectionBar({
  animateSelection,
  selectedId,
  selectedConcealed,
}: {
  animateSelection: boolean;
  selectedId?: string;
  selectedConcealed: boolean;
}) {
  const barRef = useRef<HTMLLIElement>(null);
  const [position, setPosition] = useState<{
    top: number;
    height: number;
    animate: boolean;
  }>();
  const previousId = useRef<string>(undefined);

  useLayoutEffect(() => {
    const list = barRef.current?.parentElement;
    if (!list || !selectedId) {
      setPosition(undefined);
      return;
    }
    const measure = (animate: boolean) => {
      const item = Array.from(
        list.querySelectorAll<HTMLElement>(":scope > [data-thread-message-id]"),
      ).find((element) => element.dataset.threadMessageId === selectedId);
      // A sent reply stays hidden until its body loads. It takes its
      // composer's place, so the list may not resize when it is revealed.
      if (!item || selectedConcealed) return setPosition(undefined);
      const top = item.offsetTop;
      const height = item.offsetHeight;
      setPosition((previous) =>
        previous?.top === top && previous.height === height
          ? previous
          : { top, height, animate },
      );
    };
    measure(
      animateSelection &&
        previousId.current !== undefined &&
        previousId.current !== selectedId,
    );
    previousId.current = selectedId;
    // The composer can close after the initial measurement. Even the first
    // observer delivery must correct that layout before the browser paints.
    // Unchanged measurements keep the selection's slide animation running.
    const observer = new ResizeObserver(() => measure(false));
    observer.observe(list);
    for (const item of list.querySelectorAll<HTMLElement>(
      ":scope > [data-thread-message-id]",
    )) {
      observer.observe(item);
    }
    return () => observer.disconnect();
  });

  return (
    <li
      aria-hidden
      data-testid="thread-selection-bar"
      ref={barRef}
      role="presentation"
      className={cn(
        "pointer-events-none absolute top-0 left-0 z-10 w-1 rounded-l bg-primary",
        !position && "hidden",
        position?.animate &&
          "transition-[transform,height] duration-200 ease-out motion-reduce:transition-none",
      )}
      style={
        position && {
          height: position.height,
          transform: `translateY(${position.top}px)`,
        }
      }
    />
  );
}
