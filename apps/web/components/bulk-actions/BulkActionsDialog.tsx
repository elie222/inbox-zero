"use client";

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useAtom } from "jotai";
import { Loader2Icon } from "lucide-react";
import { useState } from "react";
import useSWR from "swr";
import type { GetBulkActionsResponse } from "@/app/api/user/bulk-actions/route";
import { toastError } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAccount } from "@/providers/EmailAccountProvider";
import { bulkActionsOpenAtom } from "@/store/command-palette";
import {
  stopBulkRunAction,
  undoBulkRunAction,
} from "@/utils/actions/bulk-actions";
import type { BulkRunSummary } from "@/utils/bulk-actions/runs";
import { formatShortDate } from "@/utils/date";
import { getActionErrorMessage } from "@/utils/error";
import { getAccountScopedKey } from "@/utils/swr";

const POLL_MS = 3000;

/** Superhuman's Bulk Actions: recent bulk runs, each undoable for 7 days. */
export function BulkActionsDialog() {
  const [open, setOpen] = useAtom(bulkActionsOpenAtom);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {open && <BulkActionsContent />}
    </Dialog>
  );
}

function BulkActionsContent() {
  const { emailAccountId } = useAccount();
  const { data, isLoading, error, mutate } = useSWR<GetBulkActionsResponse>(
    getAccountScopedKey("/api/user/bulk-actions", emailAccountId),
    {
      // Progress moves while a run is going, so the list follows it.
      refreshInterval: (latest) =>
        latest?.runs.some((run) => run.status === "running") ? POLL_MS : 0,
    },
  );

  return (
    <DialogContent className="sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>
          <Trans>Bulk Actions</Trans>
        </DialogTitle>
        <DialogDescription>
          <Trans>
            Bulk changes from the last 7 days. Undo puts every conversation a
            run changed back.
          </Trans>
        </DialogDescription>
      </DialogHeader>
      {isLoading ? (
        <div className="flex justify-center py-6">
          <Loader2Icon className="size-5 animate-spin text-muted-foreground" />
        </div>
      ) : error ? (
        <p className="text-destructive text-sm">
          <Trans>Couldn't load bulk actions.</Trans>
        </p>
      ) : data?.runs.length ? (
        <ul className="max-h-96 divide-y overflow-y-auto">
          {data.runs.map((run) => (
            <BulkRunRow
              key={run.id}
              run={run}
              emailAccountId={emailAccountId}
              onChanged={() => mutate()}
            />
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground text-sm">
          <Trans>No bulk actions in the last 7 days.</Trans>
        </p>
      )}
    </DialogContent>
  );
}

function BulkRunRow({
  run,
  emailAccountId,
  onChanged,
}: {
  run: BulkRunSummary;
  emailAccountId: string;
  onChanged: () => void;
}) {
  const { t } = useLingui();
  const [pending, setPending] = useState<"undo" | "stop" | null>(null);
  const act = async (kind: "undo" | "stop") => {
    setPending(kind);
    const result =
      kind === "undo"
        ? await undoBulkRunAction(emailAccountId, { runId: run.id })
        : await stopBulkRunAction(emailAccountId, { runId: run.id });
    setPending(null);
    if (result?.serverError || result?.validationErrors)
      toastError({
        description: getActionErrorMessage(result) || t`Couldn't do that`,
      });
    onChanged();
  };

  return (
    <li className="flex items-center gap-3 py-3">
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium text-sm">{run.description}</p>
        <p className="text-muted-foreground text-xs">
          {formatShortDate(new Date(run.createdAt))} · <RunStatus run={run} />
        </p>
      </div>
      {run.canStop && (
        <Button
          size="sm"
          variant="outline"
          disabled={pending !== null}
          onClick={() => act("stop")}
        >
          <Trans>Stop</Trans>
        </Button>
      )}
      {run.canUndo && (
        <Button
          size="sm"
          variant="outline"
          disabled={pending !== null}
          onClick={() => act("undo")}
        >
          {pending === "undo" && (
            <Loader2Icon className="mr-1.5 size-3.5 animate-spin" />
          )}
          {run.undoFailed ? <Trans>Try undo again</Trans> : <Trans>Undo</Trans>}
        </Button>
      )}
    </li>
  );
}

function RunStatus({ run }: { run: BulkRunSummary }) {
  if (run.undone)
    return (
      <Plural
        value={run.restored}
        one="Undone: # conversation put back"
        other="Undone: # conversations put back"
      />
    );
  if (run.undoing)
    return (
      <Trans>
        Undoing: {run.restored} of {run.changed} put back
      </Trans>
    );
  if (run.undoFailed)
    return run.error ? (
      <Trans>
        Undo stopped after {run.restored} of {run.changed}: {run.error} Try
        again.
      </Trans>
    ) : (
      <Trans>
        Undo stopped after {run.restored} of {run.changed}. Try again.
      </Trans>
    );
  if (run.status === "running")
    return (
      <Plural
        value={run.changed}
        one="Running: # conversation so far"
        other="Running: # conversations so far"
      />
    );
  if (run.status === "failed")
    return run.error ? (
      <Trans>Failed: {run.error}</Trans>
    ) : (
      <Trans>Failed</Trans>
    );
  if (run.status === "stopped")
    return (
      <Plural
        value={run.changed}
        one="Stopped after # conversation"
        other="Stopped after # conversations"
      />
    );
  return run.limitReached ? (
    <Plural
      value={run.changed}
      one="# conversation, the limit for one run. Run it again for the rest."
      other="# conversations, the limit for one run. Run it again for the rest."
    />
  ) : (
    <Plural value={run.changed} one="# conversation" other="# conversations" />
  );
}
