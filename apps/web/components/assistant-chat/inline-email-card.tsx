"use client";

import type { ThreadMessage } from "@/components/email-list/types";
import { OpenedConversationAttachments } from "@/components/email-list/OpenedConversationAttachments";
import {
  Children,
  createContext,
  useEffect,
  isValidElement,
  useState,
  useContext,
  useMemo,
  cloneElement,
  type ReactNode,
} from "react";
import {
  ArchiveIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  InfoIcon,
  MailOpenIcon,
  MoreVerticalIcon,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  type EmailMeta,
  useEmailLookup,
  useKnownThreadIds,
} from "@/components/assistant-chat/email-lookup-context";
import { useInlineEmailActionContext } from "@/components/assistant-chat/inline-email-action-context";
import { useAccount } from "@/providers/EmailAccountProvider";
import {
  archiveThreadAction,
  markReadThreadAction,
} from "@/utils/actions/mail";
import { normalizeInlineEmailThreadIds } from "@/utils/ai/assistant/inline-email-actions";
import { getEmailUrlForMessage } from "@/utils/url";
import { formatShortDate } from "@/utils/date";
import { extractEmailAddress, extractNameFromEmail } from "@/utils/email";
import { MessageBodyRetry } from "@/components/email-list/MessageBodyRetry";
import { toastError, toastSuccess } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/Tooltip";
import { EmailAttachments } from "@/components/email-list/EmailAttachments";
import { HtmlEmail, PlainEmail } from "@/components/email-list/EmailContents";
import { EmailDetails } from "@/components/email-list/EmailDetails";
import { useChatThread } from "@/components/assistant-chat/use-chat-thread";
import { LoadingMiniSpinner } from "@/components/Loading";
import { SenderIcon } from "@/components/SenderIcon";
import { useAtom, useAtomValue } from "jotai";
import type { I18n } from "@lingui/core";
import { msg, plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { mailPreviewAtom, mailScreenMountedAtom } from "@/store/mail-preview";

type ActionState = "idle" | "loading" | "done";

const iconButtonClass =
  "inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50";

const iconIndicatorClass =
  "inline-flex h-7 w-7 items-center justify-center text-muted-foreground";

type InlineEmailListState = {
  archivedThreadIds: Set<string>;
  readThreadIds: Set<string>;
  markArchived: (threadIds: string[]) => void;
  markRead: (threadIds: string[]) => void;
};

const InlineEmailListContext = createContext<InlineEmailListState | null>(null);

export function InlineEmailList({ children }: { children?: ReactNode }) {
  const { t, i18n } = useLingui();
  const { emailAccountId } = useAccount();
  const inlineEmailActionContext = useInlineEmailActionContext();
  const [archiveAllState, setArchiveAllState] = useState<ActionState>("idle");
  const [markReadState, setMarkReadState] = useState<ActionState>("idle");
  const [collapsed, setCollapsed] = useState(false);
  const [hasAutoCollapsed, setHasAutoCollapsed] = useState(false);
  const [archivedThreadIds, setArchivedThreadIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [readThreadIds, setReadThreadIds] = useState<Set<string>>(
    () => new Set(),
  );
  const numberedChildren = useMemo(
    () => numberInlineEmailCards(children),
    [children],
  );
  const knownThreadIds = useKnownThreadIds();
  const threadIds = normalizeInlineEmailThreadIds(
    collectThreadIds(children, knownThreadIds),
  );
  const remainingArchiveThreadIds = threadIds.filter(
    (threadId) => !archivedThreadIds.has(threadId),
  );
  const remainingReadThreadIds = threadIds.filter(
    (threadId) => !readThreadIds.has(threadId),
  );
  const archiveAllDone =
    archiveAllState === "done" || remainingArchiveThreadIds.length === 0;
  const markReadDone =
    markReadState === "done" || remainingReadThreadIds.length === 0;
  const allHandled =
    threadIds.length > 0 &&
    threadIds.every(
      (threadId) =>
        archivedThreadIds.has(threadId) || readThreadIds.has(threadId),
    );

  useEffect(() => {
    if (!allHandled) {
      setCollapsed(false);
      setHasAutoCollapsed(false);
      return;
    }

    if (hasAutoCollapsed) return;

    const timeoutId = window.setTimeout(() => {
      setCollapsed(true);
      setHasAutoCollapsed(true);
    }, 800);

    return () => window.clearTimeout(timeoutId);
  }, [allHandled, hasAutoCollapsed]);

  function markArchived(threadIds: string[]) {
    setArchivedThreadIds((current) => addThreadIds(current, threadIds));
  }

  function markRead(threadIds: string[]) {
    setReadThreadIds((current) => addThreadIds(current, threadIds));
  }

  async function handleArchiveAll() {
    if (archiveAllState !== "idle" || remainingArchiveThreadIds.length === 0) {
      return;
    }
    setArchiveAllState("loading");
    try {
      const results = await Promise.all(
        remainingArchiveThreadIds.map((threadId) =>
          archiveThreadAction(emailAccountId, { threadId }),
        ),
      );
      const successfulThreadIds = getSuccessfulThreadIds(
        remainingArchiveThreadIds,
        results,
      );
      const failedCount = results.filter((r) => r?.serverError).length;
      if (failedCount === results.length) {
        toastError({ description: t`Failed to archive emails` });
        setArchiveAllState("idle");
      } else if (failedCount > 0) {
        markArchived(successfulThreadIds);
        inlineEmailActionContext?.queueAction(
          "archive_threads",
          successfulThreadIds,
        );
        toastSuccess({
          description: t`Archived ${results.length - failedCount} of ${plural(
            results.length,
            { one: "# email", other: "# emails" },
          )}`,
        });
        setArchiveAllState("idle");
      } else {
        markArchived(successfulThreadIds);
        inlineEmailActionContext?.queueAction(
          "archive_threads",
          successfulThreadIds,
        );
        toastSuccess({
          description: t`Archived ${plural(remainingArchiveThreadIds.length, {
            one: "# email",
            other: "# emails",
          })}`,
        });
        setArchiveAllState("done");
      }
    } catch {
      toastError({ description: t`Failed to archive emails` });
      setArchiveAllState("idle");
    }
  }

  async function handleMarkAllRead() {
    if (markReadState !== "idle" || remainingReadThreadIds.length === 0) {
      return;
    }
    setMarkReadState("loading");
    try {
      const results = await Promise.all(
        remainingReadThreadIds.map((threadId) =>
          markReadThreadAction(emailAccountId, { threadId, read: true }),
        ),
      );
      const successfulThreadIds = getSuccessfulThreadIds(
        remainingReadThreadIds,
        results,
      );
      const failedCount = results.filter((r) => r?.serverError).length;
      if (failedCount === results.length) {
        toastError({ description: t`Failed to mark emails as read` });
        setMarkReadState("idle");
      } else if (failedCount > 0) {
        markRead(successfulThreadIds);
        inlineEmailActionContext?.queueAction(
          "mark_read_threads",
          successfulThreadIds,
        );
        const total = results.length;
        toastSuccess({
          description: t`Marked ${plural(total - failedCount, {
            one: `# of ${total} as read`,
            other: `# of ${total} as read`,
          })}`,
        });
        setMarkReadState("idle");
      } else {
        markRead(successfulThreadIds);
        inlineEmailActionContext?.queueAction(
          "mark_read_threads",
          successfulThreadIds,
        );
        toastSuccess({
          description: t`Marked ${plural(remainingReadThreadIds.length, {
            one: "# as read",
            other: "# as read",
          })}`,
        });
        setMarkReadState("done");
      }
    } catch {
      toastError({ description: t`Failed to mark emails as read` });
      setMarkReadState("idle");
    }
  }

  return (
    <InlineEmailListContext.Provider
      value={{
        archivedThreadIds,
        readThreadIds,
        markArchived,
        markRead,
      }}
    >
      {collapsed ? (
        <button
          type="button"
          className="my-2 flex w-full items-center justify-between gap-3 overflow-hidden rounded-lg border bg-card px-3 py-2 text-left shadow-sm transition-colors hover:bg-muted/30"
          onClick={() => setCollapsed(false)}
        >
          <div className="min-w-0">
            <div className="text-sm font-medium">
              <Trans>Completed emails</Trans>
            </div>
            <div className="text-xs text-muted-foreground">
              {formatCompletedSummary({
                threadIds,
                archivedThreadIds,
                readThreadIds,
                i18n,
              })}
            </div>
          </div>
          <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
        </button>
      ) : (
        <div className="my-2 overflow-hidden rounded-lg border bg-card shadow-sm">
          {threadIds.length > 0 && (
            <div className="flex items-center justify-end gap-1 border-b px-3 py-1.5">
              <Tooltip
                content={archiveAllDone ? t`All archived` : t`Archive all`}
              >
                <Button
                  variant="ghost"
                  size="iconXs"
                  loading={archiveAllState === "loading"}
                  disabled={archiveAllDone}
                  onClick={handleArchiveAll}
                  Icon={archiveAllDone ? CheckIcon : ArchiveIcon}
                />
              </Tooltip>
              <Tooltip
                content={markReadDone ? t`All marked read` : t`Mark all read`}
              >
                <Button
                  variant="ghost"
                  size="iconXs"
                  loading={markReadState === "loading"}
                  disabled={markReadDone}
                  onClick={handleMarkAllRead}
                  Icon={markReadDone ? CheckIcon : MailOpenIcon}
                />
              </Tooltip>
            </div>
          )}
          {numberedChildren}
        </div>
      )}
    </InlineEmailListContext.Provider>
  );
}

function numberInlineEmailCards(children: ReactNode): ReactNode {
  let nextIndex = 0;
  return Children.map(children, (child) => {
    if (
      !isValidElement<{
        id?: string;
        threadid?: string;
        index?: number | string;
      }>(child)
    ) {
      return child;
    }
    if (!getRawInlineEmailThreadId(child.props)) return child;
    if (child.props.index !== undefined) {
      const explicit = Number(child.props.index);
      if (Number.isFinite(explicit)) {
        nextIndex = Math.max(nextIndex, explicit);
      }
      return child;
    }
    nextIndex += 1;
    return cloneElement(child, { index: nextIndex });
  });
}

export function InlineEmailCard({
  id,
  threadid,
  index,
  children,
}: {
  id?: string;
  threadid?: string;
  index?: number | string;
  children?: ReactNode;
}) {
  const emailLookup = useEmailLookup();
  const knownThreadIds = useKnownThreadIds();
  const listState = useContext(InlineEmailListContext);
  const inlineEmailActionContext = useInlineEmailActionContext();
  const { t, i18n } = useLingui();
  const { emailAccountId, provider, userEmail } = useAccount();
  const [actionState, setActionState] = useState<ActionState>("idle");
  const [markReadState, setMarkReadState] = useState<ActionState>("idle");
  const [showDetails, setShowDetails] = useState(false);
  const threadId = resolveInlineEmailThreadId({ id, threadid, knownThreadIds });
  const [expanded, toggleExpanded] = useExpandedThread(threadId);
  const mailScreenMounted = useAtomValue(mailScreenMountedAtom);
  const [preview, setPreview] = useAtom(mailPreviewAtom);
  // Beside the mail screen there's room to show the whole email there.
  const opensOnMailScreen = mailScreenMounted && Boolean(threadId);
  const isPreviewed =
    opensOnMailScreen &&
    preview?.threadId === threadId &&
    preview?.emailAccountId === emailAccountId;

  function toggleOpen() {
    if (!threadId) return;
    if (opensOnMailScreen) {
      setPreview(isPreviewed ? null : { emailAccountId, threadId });
      return;
    }
    toggleExpanded();
  }

  const meta = threadId ? emailLookup.get(threadId) : undefined;
  const isArchived = !!threadId && !!listState?.archivedThreadIds.has(threadId);
  const isMarkedRead = !!threadId && !!listState?.readThreadIds.has(threadId);

  const externalUrl = getInlineEmailExternalUrl({
    threadId,
    messageId: meta?.messageId,
    externalUrl: meta?.externalUrl,
    userEmail,
    provider,
  });

  async function handleArchive() {
    if (!threadId || actionState !== "idle") return;
    setActionState("loading");
    try {
      const result = await archiveThreadAction(emailAccountId, {
        threadId,
      });
      if (result?.serverError) {
        toastError({ description: result.serverError });
        setActionState("idle");
        return;
      }
      listState?.markArchived([threadId]);
      inlineEmailActionContext?.queueAction("archive_threads", [threadId]);
      toastSuccess({ description: t`Archived` });
      setActionState("done");
    } catch {
      toastError({ description: t`Failed to archive` });
      setActionState("idle");
    }
  }

  async function handleMarkRead() {
    if (!threadId || markReadState !== "idle") return;
    setMarkReadState("loading");
    try {
      const result = await markReadThreadAction(emailAccountId, {
        threadId,
        read: true,
      });
      if (result?.serverError) {
        toastError({ description: result.serverError });
        setMarkReadState("idle");
        return;
      }
      listState?.markRead([threadId]);
      inlineEmailActionContext?.queueAction("mark_read_threads", [threadId]);
      toastSuccess({ description: t`Marked as read` });
      setMarkReadState("done");
    } catch {
      toastError({ description: t`Failed to mark as read` });
      setMarkReadState("idle");
    }
  }

  const isDone = actionState === "done" || isArchived;
  const markReadComplete = isMarkedRead || markReadState === "done";
  const showArchive = Boolean(threadId);
  const hasSummary = Children.toArray(children).some(
    (child) => typeof child !== "string" || child.trim() !== "",
  );

  // An empty card for a thread no tool returned has nothing to show or open.
  if (!threadId && !hasSummary) return null;

  return (
    <div
      className={getCardClass({ inList: Boolean(listState), isPreviewed })}
      data-inline-email-card=""
    >
      <div
        role={threadId ? "button" : undefined}
        tabIndex={threadId ? 0 : undefined}
        className={`group flex items-center gap-2.5 px-3 text-sm ${hasSummary ? "py-3" : "py-2.5"} ${threadId ? "cursor-pointer" : ""} ${getRowStateClass({ isDone, inList: Boolean(listState) })}`}
        aria-current={isPreviewed ? "true" : undefined}
        data-chat-email-thread-id={opensOnMailScreen ? threadId : undefined}
        // The actions menu renders in a portal, but React still bubbles its
        // events here; only act on events from the row itself.
        onClick={(e) => {
          if (isFromRow(e)) toggleOpen();
        }}
        onKeyDown={(e) => {
          if (!isFromRow(e)) return;
          if (threadId && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            toggleOpen();
          }
        }}
      >
        {/* Outside a list the reply's own markdown list already numbers the card. */}
        {listState && index !== undefined ? (
          <span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
            {index}.
          </span>
        ) : null}

        <InlineEmailCardBody meta={meta} hasSummary={hasSummary}>
          {children}
        </InlineEmailCardBody>

        <div className="flex shrink-0 items-center gap-0.5">
          {meta ? (
            <span className="mr-1 text-xs tabular-nums text-muted-foreground">
              {formatShortDate(new Date(meta.date), {
                lowercase: true,
                locale: i18n.locale,
              })}
            </span>
          ) : null}
          {threadId ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={iconButtonClass}
                aria-label={t`More actions`}
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.stopPropagation();
                  }
                }}
              >
                <MoreVerticalIcon className="size-3.5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                {showArchive ? (
                  <DropdownMenuItem
                    disabled={isDone || actionState === "loading"}
                    onClick={handleArchive}
                  >
                    {isDone ? (
                      <CheckIcon className="mr-2 size-4" />
                    ) : (
                      <ArchiveIcon className="mr-2 size-4" />
                    )}
                    {isDone ? <Trans>Archived</Trans> : <Trans>Archive</Trans>}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem
                  disabled={markReadComplete || markReadState === "loading"}
                  onClick={handleMarkRead}
                >
                  {markReadComplete ? (
                    <CheckIcon className="mr-2 size-4" />
                  ) : (
                    <MailOpenIcon className="mr-2 size-4" />
                  )}
                  {markReadComplete ? (
                    <Trans>Marked read</Trans>
                  ) : (
                    <Trans>Mark as read</Trans>
                  )}
                </DropdownMenuItem>
                {opensOnMailScreen ? null : (
                  <DropdownMenuItem
                    onClick={() => {
                      setShowDetails((v) => !v);
                      if (!expanded) toggleExpanded();
                    }}
                  >
                    <InfoIcon className="mr-2 size-4" />
                    {showDetails ? (
                      <Trans>Hide details</Trans>
                    ) : (
                      <Trans>Show details</Trans>
                    )}
                  </DropdownMenuItem>
                )}
                {externalUrl ? (
                  <DropdownMenuItem asChild>
                    <a
                      href={externalUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <ExternalLinkIcon className="mr-2 size-4" />
                      <Trans>Open in email</Trans>
                    </a>
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}

          {threadId ? (
            <span className={iconIndicatorClass} aria-hidden="true">
              {expanded && !opensOnMailScreen ? (
                <ChevronDownIcon className="size-3.5" />
              ) : (
                <ChevronRightIcon className="size-3.5" />
              )}
            </span>
          ) : null}
        </div>
      </div>

      {expanded && threadId && !opensOnMailScreen && (
        <EmailPreview threadId={threadId} showDetails={showDetails} />
      )}
    </div>
  );
}

export function InlineEmailDetail({
  id,
  threadid,
  children,
}: {
  id?: string;
  threadid?: string;
  children?: ReactNode;
}) {
  const emailLookup = useEmailLookup();
  const knownThreadIds = useKnownThreadIds();
  const { t, i18n } = useLingui();
  const { provider, userEmail } = useAccount();
  const threadId = resolveInlineEmailThreadId({ id, threadid, knownThreadIds });
  const [expanded, toggleExpanded] = useExpandedThread(threadId);
  const meta = threadId ? emailLookup.get(threadId) : undefined;
  const externalUrl = getInlineEmailExternalUrl({
    threadId,
    messageId: meta?.messageId,
    externalUrl: meta?.externalUrl,
    userEmail,
    provider,
  });

  return (
    <div
      data-inline-email-detail=""
      className="my-2 overflow-hidden rounded-lg border bg-card shadow-sm"
    >
      <div className="flex items-center justify-between gap-3 px-3">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 py-2 text-left"
          aria-expanded={expanded}
          disabled={!threadId}
          onClick={toggleExpanded}
        >
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">
              {meta?.subject || t`Email`}
            </span>
            {meta ? (
              <span className="block text-xs text-muted-foreground">
                {meta.from}
                {" · "}
                {formatShortDate(new Date(meta.date), {
                  lowercase: true,
                  locale: i18n.locale,
                })}
              </span>
            ) : null}
            {children ? (
              <span className="block mt-1 text-xs text-muted-foreground">
                {children}
              </span>
            ) : null}
          </span>
          {expanded ? (
            <ChevronDownIcon className="size-4 shrink-0" />
          ) : (
            <ChevronRightIcon className="size-4 shrink-0" />
          )}
        </button>
        {externalUrl ? (
          <Tooltip content={t`Open in email`}>
            <a
              href={externalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ExternalLinkIcon className="size-3.5" />
            </a>
          </Tooltip>
        ) : null}
      </div>
      {expanded && threadId && <EmailPreview threadId={threadId} compact />}
      {!threadId && (
        <div className="px-3 py-2 text-xs text-muted-foreground">
          <Trans>No email content found.</Trans>
        </div>
      )}
    </div>
  );
}

// Streaming markup can replace the thread at the same position. Only load
// the conversation the user actually opened.
function useExpandedThread(threadId: string | undefined) {
  const [openedId, setOpenedId] = useState<string>();
  const expanded = Boolean(threadId && openedId === threadId);
  return [
    expanded,
    () => setOpenedId(expanded ? undefined : threadId),
  ] as const;
}

function InlineEmailCardBody({
  meta,
  hasSummary,
  children,
}: {
  meta: EmailMeta | undefined;
  hasSummary: boolean;
  children?: ReactNode;
}) {
  const { t } = useLingui();

  if (!meta) {
    if (hasSummary) {
      return <span className="min-w-0 flex-1 truncate">{children}</span>;
    }
    return (
      <span className="min-w-0 flex-1 truncate text-muted-foreground">
        <Trans>Open email</Trans>
      </span>
    );
  }

  const address = extractEmailAddress(meta.from) || meta.from;
  const name = extractNameFromEmail(meta.from);

  return (
    <>
      <SenderIcon email={address} name={name} size={28} />
      <div className="min-w-0 flex-1">
        <Tooltip content={address} side="right">
          <div className="truncate font-medium text-foreground">{name}</div>
        </Tooltip>
        {hasSummary ? (
          <div className="mt-0.5 text-sm text-foreground">{children}</div>
        ) : (
          <div className="mt-0.5 truncate text-[13px] text-muted-foreground">
            {meta.subject || t`(no subject)`}
          </div>
        )}
      </div>
    </>
  );
}

function isFromRow(event: { currentTarget: EventTarget; target: EventTarget }) {
  return (
    event.currentTarget instanceof Node &&
    event.target instanceof Node &&
    event.currentTarget.contains(event.target)
  );
}

function getCardClass({
  inList,
  isPreviewed,
}: {
  inList: boolean;
  isPreviewed: boolean;
}) {
  if (inList) return "border-b last:border-b-0";
  // A gray card sets the email apart from the reply's own text. The border is
  // an inset ring because the chat's scroll area clips anything drawn outside
  // a card, and hover tints the card so no row background covers the ring.
  const base = "my-1.5 overflow-hidden rounded-lg ring-1 ring-inset";
  return isPreviewed
    ? `${base} bg-primary/10 ring-primary/40`
    : `${base} bg-muted/60 ring-border hover:bg-muted`;
}

function getRowStateClass({
  isDone,
  inList,
}: {
  isDone: boolean;
  inList: boolean;
}) {
  if (isDone) return "line-through opacity-50";
  // A standalone card handles its own hover; see getCardClass.
  return inList ? "hover:bg-muted/50" : "";
}

function collectThreadIds(
  children: ReactNode,
  knownThreadIds: Map<string, string> | null,
): string[] {
  const ids: string[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement<{ id?: string; threadid?: string }>(child)) return;

    const threadId = resolveInlineEmailThreadId({
      ...child.props,
      knownThreadIds,
    });
    if (threadId) {
      ids.push(threadId);
    }
  });
  return ids;
}

function EmailPreview({
  threadId,
  compact = false,
  showDetails = false,
}: {
  threadId: string;
  compact?: boolean;
  showDetails?: boolean;
}) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const {
    data,
    isLoading,
    error,
    incomplete,
    missingBodyIds,
    retryBody,
    failedBodyRetries,
    canRetryHistory,
    mutate,
    reconnectUrl,
  } = useChatThread({
    id: threadId,
  });

  const [anchor, setAnchor] = useState<string>();
  const messages = data?.thread.messages;
  const pages = useMemo(() => previewPages(messages ?? []), [messages]);

  const reconnect = reconnectUrl && (
    <a className="underline" href={reconnectUrl}>
      <Trans>Reconnect</Trans>
    </a>
  );
  const retry = canRetryHistory && (
    <Button size="xs-2" variant="ghost" onClick={() => mutate()}>
      <Trans>Retry</Trans>
    </Button>
  );
  if (isLoading) {
    return (
      <div className="flex justify-center px-3 py-4 text-muted-foreground">
        <LoadingMiniSpinner />
      </div>
    );
  }

  if (error) {
    return (
      <div className="px-3 py-2 text-xs text-muted-foreground">
        <Trans>Could not load email content: {error.message}</Trans> {reconnect}
        {retry}
      </div>
    );
  }

  const historyNotice = incomplete && (
    <p className="text-xs text-muted-foreground">
      <Trans>This email history is incomplete.</Trans> {reconnect}
      {retry}
    </p>
  );
  if (!data?.thread?.messages?.length) {
    if (historyNotice) return historyNotice;
    return (
      <div className="px-3 py-2 text-xs text-muted-foreground">
        <Trans>No email content found.</Trans>
      </div>
    );
  }

  // Follow new replies by default, but keep a selected older reply in view during sync.
  const selected = anchor
    ? pages.findIndex((page) => page.some((message) => message.id === anchor))
    : -1;
  const index = selected < 0 ? pages.length - 1 : selected;
  const controls = pages.length > 1 && (
    <div className="flex flex-wrap items-center justify-between gap-1 border-b px-2 py-1 text-xs text-muted-foreground">
      <Button
        size="xs-2"
        variant="ghost"
        disabled={index === 0}
        onClick={() => setAnchor(pages[index - 1]?.[0]?.id)}
      >
        <Trans>Previous messages</Trans>
      </Button>
      <span className="tabular-nums">
        {index + 1} / {pages.length}
      </span>
      <Button
        size="xs-2"
        variant="ghost"
        disabled={index === pages.length - 1}
        onClick={() =>
          setAnchor(
            index + 1 === pages.length - 1
              ? undefined
              : pages[index + 1]?.[0]?.id,
          )
        }
      >
        <Trans>Next messages</Trans>
      </Button>
    </div>
  );
  const content = (
    <OpenedConversationAttachments
      messages={data.thread.messages}
      emailAccountId={emailAccountId}
      threadId={threadId}
      allowUncached
    >
      {controls}
      <div key={index} className="max-h-[32rem] overflow-auto px-4 py-3">
        {historyNotice}
        {pages[index].map((message) => (
          <div
            key={message.id}
            className="border-b py-3 first:pt-0 last:border-0 last:pb-0"
          >
            {showDetails ? (
              <EmailDetails message={message} />
            ) : (
              data.thread.messages.length > 1 && (
                <div className="mb-2 text-xs font-medium">
                  {message.headers?.from}
                </div>
              )
            )}
            {!missingBodyIds?.has(message.id) &&
              failedBodyRetries?.has(message.id) && (
                <MessageBodyRetry
                  retry={() => failedBodyRetries.get(message.id)?.()}
                />
              )}
            {missingBodyIds?.has(message.id) ? (
              <div className="text-sm text-muted-foreground">
                {message.snippet || t`No content available.`}
                <MessageBodyRetry retry={() => retryBody?.(message.id)} />
              </div>
            ) : message.textHtml ? (
              <HtmlEmail
                allowRemoteImages={false}
                emailAccountId={emailAccountId}
                html={message.textHtml}
                inlineAttachments={message.inline}
                messageId={message.id}
              />
            ) : (
              <PlainEmail
                text={
                  message.textPlain ||
                  message.snippet ||
                  t`No content available.`
                }
              />
            )}

            {message.attachments?.length ? (
              <EmailAttachments message={message} />
            ) : null}
          </div>
        ))}
      </div>
    </OpenedConversationAttachments>
  );
  if (compact) return content;

  return (
    <div className="border-t bg-muted/40 p-3">
      <div className="rounded-md border bg-background shadow-xs">{content}</div>
    </div>
  );
}

// Each HTML message mounts a separate frame. Bound both frame count and combined
// text per page, leaving a single oversized message intact on its own page.
function previewPages(messages: ThreadMessage[]) {
  const pages: ThreadMessage[][] = [];
  let page: ThreadMessage[] = [];
  let length = 0;
  for (const message of messages) {
    const size = (
      message.textHtml ||
      message.textPlain ||
      message.snippet ||
      ""
    ).length;
    if (page.length && (page.length >= 5 || length + size > 256 * 1024)) {
      pages.push(page);
      page = [];
      length = 0;
    }
    page.push(message);
    length += size;
  }
  if (page.length) pages.push(page);
  return pages;
}

// Models sometimes drop or change a character when copying a thread ID. Only
// link a card to IDs a tool actually returned, so a mistyped one renders as
// plain text instead of a card that fails to load.
function resolveInlineEmailThreadId({
  id,
  threadid,
  knownThreadIds,
}: {
  id?: string;
  threadid?: string;
  knownThreadIds: Map<string, string> | null;
}) {
  const threadId = getRawInlineEmailThreadId({ id, threadid });
  if (!threadId || !knownThreadIds) return threadId;
  return knownThreadIds.get(threadId);
}

function getRawInlineEmailThreadId({
  id,
  threadid,
}: {
  id?: string;
  threadid?: string;
}) {
  if (threadid) return threadid;
  if (!id) return;
  if (id.startsWith("user-content-")) {
    return id.slice("user-content-".length) || undefined;
  }
  return id;
}

function getInlineEmailExternalUrl({
  threadId,
  messageId,
  externalUrl,
  userEmail,
  provider,
}: {
  threadId?: string;
  messageId?: string;
  externalUrl?: string;
  userEmail?: string | null;
  provider?: string;
}) {
  if (externalUrl) return externalUrl;
  if (!threadId) return null;
  if (provider === "microsoft") return null;

  return getEmailUrlForMessage(
    messageId ?? threadId,
    threadId,
    userEmail,
    provider,
  );
}

function addThreadIds(current: Set<string>, threadIds: string[]) {
  if (!threadIds.length) return current;

  const next = new Set(current);

  for (const threadId of threadIds) {
    next.add(threadId);
  }

  return next;
}

function getSuccessfulThreadIds(
  threadIds: string[],
  results: Array<{ serverError?: string } | undefined>,
) {
  return threadIds.filter((_, index) => !results[index]?.serverError);
}

function formatCompletedSummary({
  threadIds,
  archivedThreadIds,
  readThreadIds,
  i18n,
}: {
  threadIds: string[];
  archivedThreadIds: Set<string>;
  readThreadIds: Set<string>;
  i18n: I18n;
}) {
  const archivedCount = threadIds.filter((threadId) =>
    archivedThreadIds.has(threadId),
  ).length;
  const readOnlyCount = threadIds.filter(
    (threadId) =>
      !archivedThreadIds.has(threadId) && readThreadIds.has(threadId),
  ).length;

  if (archivedCount > 0 && readOnlyCount > 0) {
    return i18n._(
      msg`${plural(archivedCount, {
        one: "# archived",
        other: "# archived",
      })}, ${plural(readOnlyCount, {
        one: "# marked read",
        other: "# marked read",
      })}`,
    );
  }
  if (archivedCount > 0) {
    return i18n._(
      msg`${plural(archivedCount, { one: "# archived", other: "# archived" })}`,
    );
  }
  if (readOnlyCount > 0) {
    return i18n._(
      msg`${plural(readOnlyCount, {
        one: "# marked read",
        other: "# marked read",
      })}`,
    );
  }
  return "";
}
