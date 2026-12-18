"use client";

import { memo, useMemo, type Ref } from "react";
import { BellOffIcon, CopyIcon, PaperclipIcon } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { MailThreadRow } from "@inboxzero/mail-ui/MailThreadRow";
import { isThreadStarred } from "@/app/(app)/[emailAccountId]/mail/star-state";
import { MailLabelChip } from "@/app/(app)/[emailAccountId]/mail/MailLabelChip";
import { isThreadUnread } from "@/app/(app)/[emailAccountId]/mail/read-state";
import { getListParticipantMessages } from "@/utils/mail-engine/list-thread";
import { getThreadParticipantNames } from "@/app/(app)/[emailAccountId]/mail/thread-participants";
import type {
  ListThread,
  MailLayoutMode,
} from "@/app/(app)/[emailAccountId]/mail/types";
import { SentMessageOpenStatus } from "@/components/email-list/SentMessageOpenStatus";
import { getEmailThreadLabels } from "@/components/EmailMessageCellLabels";
import { toastError, toastSuccess } from "@/components/Toast";
import { Tooltip } from "@/components/Tooltip";
import { Checkbox } from "@/components/ui/checkbox";
import { getMailRowCheckboxClassName } from "@/app/(app)/[emailAccountId]/mail/SelectAllCheckbox";
import {
  Avatar,
  AvatarFallbackColor,
  AvatarImage,
} from "@/components/ui/avatar";
import type { EmailLabels } from "@/providers/email-label-types";
import { formatShortDate, internalDateToDate } from "@/utils/date";
import { decodeSnippet } from "@/utils/gmail/decode";
import { GmailLabel } from "@/utils/gmail/label";
import { getConversationSubject } from "@/utils/email/subject";
import { getThreadOtpCode } from "./otp-code";
import { findMutedLabelId, isThreadMuted } from "@/utils/mute/label";
import { getReturnedReminderLabel } from "./reminder-tag";

export type ThreadRowProps = {
  thread: ListThread;
  /** Position in the rendered list — selection and focus are index-addressed. */
  index: number;
  layout: MailLayoutMode;
  userEmail: string;
  userLabels: EmailLabels;
  isFocused: boolean;
  isSelected: boolean;
  /** Keeps every checkbox visible once the list has a selection. */
  hasAnySelection: boolean;
  compact?: boolean;
  /** Wraps the snippet onto its own line so more of it is readable. */
  expandedPreview?: boolean;
  selectionEnabled?: boolean;
  onOpen: (index: number) => void;
  onToggleSelect: (index: number) => void;
  onSelectRangeTo: (index: number) => void;
  rowRef?: Ref<HTMLDivElement>;
  /** This tab, or another, holds an unsent reply for the thread. */
  hasLocalDraft?: boolean;
  sentMessageOpen?: {
    firstOpenedAt: string | null;
    lastOpenedAt: string | null;
    openCount: number;
  };
};

export const ThreadRow = memo(function ThreadRow({
  thread,
  index,
  layout,
  userEmail,
  userLabels,
  isFocused,
  isSelected,
  hasAnySelection,
  compact = false,
  expandedPreview = false,
  selectionEnabled = true,
  onOpen,
  onToggleSelect,
  onSelectRangeTo,
  rowRef,
  hasLocalDraft = false,
  sentMessageOpen,
}: ThreadRowProps) {
  const { t, i18n } = useLingui();
  const message = thread.messages.at(-1);
  const mutedLabelId = useMemo(
    () => findMutedLabelId(userLabels),
    [userLabels],
  );
  const isMuted = isThreadMuted(thread.messages, mutedLabelId);
  // A muted conversation shows the bell icon instead of a Muted chip.
  const labels = useMemo(
    () =>
      getEmailThreadLabels({
        messages: thread.messages,
        userLabels,
      }).filter((label) => label.id !== mutedLabelId),
    [thread.messages, userLabels, mutedLabelId],
  );
  const reminder = useMemo(
    () => getReturnedReminderLabel(thread.messages, userLabels),
    [thread.messages, userLabels],
  );
  const account = "account" in thread ? thread.account : null;
  const accountEmail = account?.email ?? userEmail;
  const participantSummary = useMemo(
    () =>
      getThreadParticipantNames(
        getListParticipantMessages(thread),
        accountEmail,
        t`me`,
      ).join(", "),
    [thread, accountEmail, t],
  );

  if (!message) return null;

  const chips = labels.slice(
    0,
    (layout === "list" && !compact ? 3 : 2) - (reminder ? 1 : 0),
  );
  const isDraft =
    hasLocalDraft ||
    thread.hasDraft ||
    thread.messages.some((message) =>
      message.labelIds?.includes(GmailLabel.DRAFT),
    );
  const hasAttachment = thread.messages.some(
    (message) => message.hasAttachment,
  );
  const snippet = decodeSnippet(thread.snippet || message.snippet);
  const otpCode = getThreadOtpCode(thread, userLabels);

  return (
    <MailThreadRow
      accountAvatar={account ? <AccountAvatar account={account} /> : null}
      compact={compact}
      date={
        <div className="flex items-center justify-end gap-1.5">
          {hasAttachment ? (
            <>
              <PaperclipIcon
                aria-hidden
                className="size-3.5 shrink-0 text-muted-foreground"
              />
              <span className="sr-only">
                <Trans>Has attachment</Trans>
              </span>
            </>
          ) : null}
          {sentMessageOpen ? (
            <SentMessageOpenStatus compact open={sentMessageOpen} />
          ) : null}
          <span className="shrink-0 whitespace-nowrap text-muted-foreground text-xs">
            {formatShortDate(internalDateToDate(message.internalDate), {
              lowercase: true,
              locale: i18n.locale,
            })}
          </span>
        </div>
      }
      expandedPreview={expandedPreview}
      hasAnySelection={hasAnySelection}
      index={index}
      isDraft={isDraft}
      isFocused={isFocused}
      isSelected={isSelected}
      isStarred={isThreadStarred(thread.messages)}
      isUnread={isThreadUnread(thread.messages)}
      labels={[
        ...(isMuted ? [<MutedIndicator key="muted" />] : []),
        ...(reminder
          ? [
              <MailLabelChip
                color={reminder.color}
                key="returned-reminder"
                name={t`Reminder`}
              />,
            ]
          : []),
        ...chips.map((label) => (
          <MailLabelChip color={label.color} key={label.id} name={label.name} />
        )),
        ...(otpCode ? [<OtpCodeButton code={otpCode} key="otp-code" />] : []),
      ]}
      layout={layout}
      messageCount={thread.messages.length}
      onOpen={onOpen}
      onSelectRangeTo={onSelectRangeTo}
      onToggleSelect={onToggleSelect}
      participantSummary={participantSummary}
      renderSelectionControl={({ ariaLabel, checked, onClick, visible }) => (
        // Opening above would cover the select-all checkbox for the first row.
        <Tooltip shortcuts={["select"]} side="right">
          <Checkbox
            aria-label={ariaLabel}
            checked={checked}
            className={getMailRowCheckboxClassName(visible)}
            onClick={onClick}
          />
        </Tooltip>
      )}
      rowRef={rowRef}
      selectionEnabled={selectionEnabled}
      snippet={snippet}
      strings={{
        draft: t`Draft`,
        starredConversation: t`Starred conversation`,
        unreadConversation: t`Unread conversation`,
        selectConversation: (participants) =>
          t`Select conversation with ${participants}`,
      }}
      subject={getConversationSubject(thread.messages)}
    />
  );
});

function MutedIndicator() {
  const { t } = useLingui();
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-1.5 py-px text-muted-foreground text-xs leading-4"
      title={t`Muted: new replies skip your inbox`}
    >
      <BellOffIcon aria-hidden className="size-3" />
      <Trans>Muted</Trans>
    </span>
  );
}

function OtpCodeButton({ code }: { code: string }) {
  const { t } = useLingui();
  return (
    <button
      aria-label={t`Copy code ${code}`}
      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-1.5 py-px font-medium text-foreground text-xs tabular-nums leading-4 hover:bg-muted"
      onClick={async (event) => {
        event.stopPropagation();
        try {
          await navigator.clipboard.writeText(code);
          toastSuccess({ description: t`Code copied` });
        } catch {
          toastError({ description: t`Failed to copy code` });
        }
      }}
      // Enter would otherwise bubble to the row and open the thread.
      onKeyDown={(event) => event.stopPropagation()}
      type="button"
    >
      {code}
      <CopyIcon aria-hidden className="size-3 text-muted-foreground" />
    </button>
  );
}

function AccountAvatar({
  account,
}: {
  account: { email: string; image: string | null; name: string | null };
}) {
  const { t } = useLingui();
  const label = account.name || account.email;
  const initial = label.trim().at(0)?.toUpperCase() || "A";

  return (
    <Avatar
      aria-label={t`Inbox: ${label}`}
      className="size-5"
      title={account.email}
    >
      <AvatarImage alt="" src={account.image || undefined} />
      <AvatarFallbackColor
        className="text-[10px] font-medium"
        content={initial}
      />
    </Avatar>
  );
}
