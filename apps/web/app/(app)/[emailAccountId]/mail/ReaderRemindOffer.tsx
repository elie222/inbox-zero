"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { BellIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatDayAtTime } from "@/utils/date";

/**
 * Offered when Enter is pressed on a date picked with Tab: the conversation
 * comes back to the inbox at that time, like Remind me (H). Enter confirms,
 * Escape cancels; the reminder can be undone with Z like any other.
 */
export function ReaderRemindOffer({
  date,
  text,
  onConfirm,
  onCancel,
}: {
  date: Date;
  text: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t, i18n } = useLingui();
  const when = formatDayAtTime(date, i18n);
  const isPast = date.getTime() <= Date.now();

  return (
    <div
      aria-label={t`Remind me then`}
      className="pointer-events-auto absolute inset-x-0 bottom-4 z-20 mx-auto flex w-fit max-w-[90%] items-center gap-3 rounded-lg border border-border bg-popover px-3 py-2 text-popover-foreground text-sm shadow-lg"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
      role="dialog"
    >
      <BellIcon className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0">
        {isPast ? (
          <Trans>"{text}" has already passed.</Trans>
        ) : (
          <Trans>
            Remind me {when}{" "}
            <span className="text-muted-foreground">("{text}")</span>
          </Trans>
        )}
      </span>
      {!isPast && (
        <Button autoFocus onClick={onConfirm} size="sm">
          <Trans>Remind me then</Trans>
        </Button>
      )}
      <Button autoFocus={isPast} onClick={onCancel} size="sm" variant="ghost">
        <Trans>Cancel</Trans>
      </Button>
    </div>
  );
}
