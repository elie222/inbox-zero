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
  const { emailAccountId } = useAccount();
  const { data, isLoading, error, mutate } = useSWR<SnoozedThreadsResponse>([
    "/api/user/snoozed-threads",
    emailAccountId,
  ]);
  const rows = data?.threads ?? [];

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
            <ul aria-label={t`Reminders`}>
              {rows.map((row) => (
                <ReminderRow
                  key={row.id}
                  row={row}
                  onOpen={onOpen}
                  onRemove={removeReminder}
                />
              ))}
            </ul>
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
  const { data } = useThread({ id: row.threadId });
  const latest = data?.thread.messages.at(-1);
  const from = latest?.headers.from;

  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 border-border border-b px-4 py-3">
      <button
        type="button"
        onClick={() => onOpen(row.threadId)}
        className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <p className="truncate font-medium text-foreground text-sm">
          {latest?.subject?.trim() ||
            latest?.headers.subject?.trim() ||
            t`(no subject)`}
        </p>
        <p className="truncate text-muted-foreground text-xs">
          {from ? extractNameFromEmail(from) || from : "\u00a0"}
        </p>
      </button>
      <p className="flex shrink-0 items-center gap-2 text-muted-foreground text-xs">
        <AlarmClockIcon className="size-3.5" />
        {i18n.date(new Date(row.scheduledFor), {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        })}
      </p>
      <InlineActionButton onClick={() => onRemove(row.threadId)}>
        <Trans>Remove reminder</Trans>
      </InlineActionButton>
    </li>
  );
}
