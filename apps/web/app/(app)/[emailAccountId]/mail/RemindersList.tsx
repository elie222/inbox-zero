"use client";

import { useState } from "react";
import useSWRInfinite from "swr/infinite";
import { AlarmClockIcon } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  nextDueRefreshMs,
  uniqueReminders,
} from "@/app/(app)/[emailAccountId]/mail/reminders-refresh";
import type {
  SnoozedThreadsResponse,
  UnsnoozeThreadsResponse,
} from "@/app/api/user/snoozed-threads/route";
import { Button } from "@/components/ui/button";
import { getEmailMessageCellActions } from "@/components/EmailMessageCellActions";
import { InlineActionButton } from "@/components/InlineActionButton";
import { LoadingContent } from "@/components/LoadingContent";
import { toastError } from "@/components/Toast";
import { useThread } from "@/hooks/useThread";
import { useAccount } from "@/providers/EmailAccountProvider";
import { extractNameFromEmail } from "@/utils/email";
import { groupReminders } from "./reminder-tag";
import { fetchWithAccount } from "@/utils/fetch";

type SnoozedThread = SnoozedThreadsResponse["threads"][number];

/**
 * Snoozes live in our database rather than in the mailbox, and the local mail
 * store forgets them on its next sync, so this view reads them from the server.
 */
export function RemindersList({
  onOpen,
}: {
  onOpen: (threadId: string) => void;
}) {
  const { t } = useLingui();
  const { emailAccountId, provider, userEmail } = useAccount();
  // Each row costs the server a mailbox lookup, so reminders come in pages.
  // A refresh reloads every page already shown, each from the end of the one
  // before, so a reminder removed or added elsewhere never leaves a later page
  // stale. Most lists fit on the first page, which is then all it loads.
  const { data, isLoading, error, mutate, size, setSize, isValidating } =
    useSWRInfinite<SnoozedThreadsResponse>(
      (pageIndex, previousPage: SnoozedThreadsResponse | null) => {
        if (pageIndex === 0)
          return ["/api/user/snoozed-threads", emailAccountId];
        if (!previousPage?.nextCursor) return null;
        return [
          `/api/user/snoozed-threads?after=${encodeURIComponent(previousPage.nextCursor)}`,
          emailAccountId,
        ];
      },
      { refreshInterval: nextDueRefreshMs, revalidateAll: true },
    );
  const rows = uniqueReminders(data);
  const { dated, someday } = groupReminders(rows);
  const hasMore = data?.at(-1)?.nextCursor != null;

  const removeReminder = async (row: SnoozedThread) => {
    try {
      const response = await fetchWithAccount({
        url: "/api/user/snoozed-threads",
        emailAccountId,
        init: {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          // The reminder's own id, so a newer one set meanwhile is kept.
          body: JSON.stringify({ threadIds: [row.threadId], ids: [row.id] }),
        },
      });
      if (!response.ok) throw new Error(response.statusText);
      // The server answers 200 even when the mailbox refused the restore.
      const result: UnsnoozeThreadsResponse = await response.json();
      if (!result.unsnoozedThreadIds.includes(row.threadId))
        throw new Error("Reminder not removed");
    } catch {
      toastError({ description: t`Couldn't remove the reminder` });
    }
    await mutate();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        <LoadingContent loading={isLoading} error={error}>
          {rows.length === 0 ? (
            <div className="px-6 py-12 text-center text-muted-foreground text-sm">
              <Trans>
                No reminders. Press H on a conversation to bring it back to your
                inbox later.
              </Trans>
            </div>
          ) : (
            <>
              {dated.length ? (
                <ul aria-label={t`Reminders`}>
                  {dated.map((row) => (
                    <ReminderRow
                      key={row.id}
                      row={row}
                      provider={provider}
                      userEmail={userEmail}
                      onOpen={onOpen}
                      onRemove={removeReminder}
                    />
                  ))}
                </ul>
              ) : null}
              {someday.length ? (
                <section aria-labelledby="reminders-someday">
                  <h3
                    id="reminders-someday"
                    className="border-border border-b bg-muted/40 px-4 py-1.5 font-medium text-muted-foreground text-xs"
                  >
                    <Trans>Someday</Trans>
                  </h3>
                  <ul aria-label={t`Someday`}>
                    {someday.map((row) => (
                      <ReminderRow
                        key={row.id}
                        row={row}
                        provider={provider}
                        userEmail={userEmail}
                        onOpen={onOpen}
                        onRemove={removeReminder}
                      />
                    ))}
                  </ul>
                </section>
              ) : null}
            </>
          )}
          {hasMore ? (
            <div className="flex justify-center px-4 py-3">
              <Button
                variant="outline"
                size="sm"
                loading={isValidating && size > (data?.length ?? 0)}
                onClick={() => setSize(size + 1)}
              >
                <Trans>Load more</Trans>
              </Button>
            </div>
          ) : null}
        </LoadingContent>
      </div>
    </div>
  );
}

function ReminderRow({
  row,
  provider,
  userEmail,
  onOpen,
  onRemove,
}: {
  row: SnoozedThread;
  provider: string | undefined;
  userEmail: string | undefined;
  onOpen: (threadId: string) => void;
  onRemove: (row: SnoozedThread) => Promise<void>;
}) {
  const { t, i18n } = useLingui();
  const [removing, setRemoving] = useState(false);
  // The server reads subject and sender from the mailbox; the local store is
  // only a fallback. The reader opens either way: it reads a conversation the
  // store has dropped from the mailbox. A conversation the store lacks also
  // gets a link to the provider (Graph's own link for Outlook).
  const { data } = useThread({ id: row.threadId });
  const latest = data?.thread.messages.at(-1);
  const subject =
    row.subject?.trim() ||
    latest?.subject?.trim() ||
    latest?.headers.subject?.trim();
  const from = row.from || latest?.headers.from;
  const externalUrl =
    !latest && row.messageId && provider
      ? getEmailMessageCellActions({
          externalUrl: row.externalUrl,
          messageId: row.messageId,
          provider,
          threadId: row.threadId,
          userEmail: userEmail ?? "",
        })?.openUrl
      : undefined;

  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 border-border border-b px-4 py-3">
      <button
        type="button"
        onClick={() => onOpen(row.threadId)}
        className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <p className="truncate font-medium text-foreground text-sm">
          {subject || t`(no subject)`}
        </p>
        <p className="truncate text-muted-foreground text-xs">
          {from ? extractNameFromEmail(from) || from : "\u00a0"}
        </p>
      </button>
      {row.mode === "if_no_reply" ? (
        <span className="shrink-0 rounded-md bg-muted px-1.5 py-px text-muted-foreground text-xs">
          <Trans>If no reply</Trans>
        </span>
      ) : null}
      {row.scheduledFor ? (
        <p className="flex shrink-0 items-center gap-2 text-muted-foreground text-xs">
          <AlarmClockIcon className="size-3.5" />
          {i18n.date(new Date(row.scheduledFor), {
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          })}
        </p>
      ) : null}
      {externalUrl && (
        <InlineActionButton
          onClick={() =>
            window.open(externalUrl, "_blank", "noopener,noreferrer")
          }
        >
          <Trans>Open in email provider</Trans>
        </InlineActionButton>
      )}
      <InlineActionButton
        disabled={removing}
        onClick={async () => {
          setRemoving(true);
          try {
            await onRemove(row);
          } finally {
            setRemoving(false);
          }
        }}
      >
        <Trans>Remove reminder</Trans>
      </InlineActionButton>
    </li>
  );
}
