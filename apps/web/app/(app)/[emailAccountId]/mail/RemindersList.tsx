"use client";

import useSWR from "swr";
import { AlarmClockIcon } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { SnoozedThreadsResponse } from "@/app/api/user/snoozed-threads/route";
import { InlineActionButton } from "@/components/InlineActionButton";
import { LoadingContent } from "@/components/LoadingContent";
import { toastError } from "@/components/Toast";
import { useThread } from "@/hooks/useThread";
import { useAccount } from "@/providers/EmailAccountProvider";
import { extractNameFromEmail } from "@/utils/email";
import { groupReminders } from "./reminder-tag";
import { fetchWithAccount } from "@/utils/fetch";

type SnoozedThread = SnoozedThreadsResponse["threads"][number];

/** Refresh shortly after the next reminder is due, so it leaves the list. */
const DUE_REFRESH_DELAY_MS = 5000;
const MIN_REFRESH_MS = 15_000;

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
  const { emailAccountId } = useAccount();
  const { data, isLoading, error, mutate } = useSWR<SnoozedThreadsResponse>(
    ["/api/user/snoozed-threads", emailAccountId],
    { refreshInterval: nextDueRefreshMs },
  );
  const rows = data?.threads ?? [];
  const { dated, someday } = groupReminders(rows);

  const removeReminder = async (threadId: string) => {
    try {
      const response = await fetchWithAccount({
        url: "/api/user/snoozed-threads",
        emailAccountId,
        init: {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ threadIds: [threadId] }),
        },
      });
      if (!response.ok) throw new Error(response.statusText);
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
                        onOpen={onOpen}
                        onRemove={removeReminder}
                      />
                    ))}
                  </ul>
                </section>
              ) : null}
            </>
          )}
        </LoadingContent>
      </div>
    </div>
  );
}

function ReminderRow({
  row,
  onOpen,
  onRemove,
}: {
  row: SnoozedThread;
  onOpen: (threadId: string) => void;
  onRemove: (threadId: string) => void;
}) {
  const { t, i18n } = useLingui();
  // The server reads subject and sender from the mailbox; the local store is
  // only a fallback. The reader opens either way: it reads a conversation the
  // store has dropped from the mailbox.
  const { data } = useThread({ id: row.threadId });
  const latest = data?.thread.messages.at(-1);
  const subject =
    row.subject?.trim() ||
    latest?.subject?.trim() ||
    latest?.headers.subject?.trim();
  const from = row.from || latest?.headers.from;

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
      <InlineActionButton onClick={() => onRemove(row.threadId)}>
        <Trans>Remove reminder</Trans>
      </InlineActionButton>
    </li>
  );
}

function nextDueRefreshMs(data: SnoozedThreadsResponse | undefined) {
  const next = data?.threads
    .flatMap((thread) =>
      thread.scheduledFor ? [new Date(thread.scheduledFor).getTime()] : [],
    )
    .filter((time) => Number.isFinite(time))
    .sort((a, b) => a - b)[0];
  if (next === undefined) return 0;
  return Math.max(next - Date.now() + DUE_REFRESH_DELAY_MS, MIN_REFRESH_MS);
}
