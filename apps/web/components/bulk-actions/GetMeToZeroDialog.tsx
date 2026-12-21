"use client";

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useAtom } from "jotai";
import { Loader2Icon } from "lucide-react";
import { useEffect, useState } from "react";
import { GET_ME_TO_ZERO_AGE_LABELS } from "@/components/bulk-actions/age-labels";
import { toastError, toastUndo } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { getShortcutHint } from "@/lib/shortcuts/registry";
import { useAccount } from "@/providers/EmailAccountProvider";
import { getMeToZeroOpenAtom } from "@/store/command-palette";
import {
  countGetMeToZeroAction,
  startGetMeToZeroAction,
  undoBulkRunAction,
} from "@/utils/actions/bulk-actions";
import {
  GET_ME_TO_ZERO_AGES,
  type GetMeToZeroAge,
} from "@/utils/bulk-actions/ages";
import type { OlderThanCount } from "@/utils/bulk-actions/count";
import { cn } from "@/utils";
import { getActionErrorMessage } from "@/utils/error";

/**
 * Superhuman's Get Me To Zero: archive every inbox conversation older than a
 * chosen age, in the background. Starred conversations stay unless included,
 * and Bulk Actions can undo the run for 7 days.
 */
export function GetMeToZeroDialog() {
  const [open, setOpen] = useAtom(getMeToZeroOpenAtom);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {open && <GetMeToZeroContent onClose={() => setOpen(false)} />}
    </Dialog>
  );
}

function GetMeToZeroContent({ onClose }: { onClose: () => void }) {
  const { i18n, t } = useLingui();
  const { emailAccountId } = useAccount();
  const [age, setAge] = useState<GetMeToZeroAge>("1w");
  const [includeStarred, setIncludeStarred] = useState(false);
  const [count, setCount] = useState<OlderThanCount | null>(null);
  const [countError, setCountError] = useState<string | null>(null);
  const [isStarting, setIsStarting] = useState(false);

  useEffect(() => {
    let current = true;
    setCount(null);
    setCountError(null);
    countGetMeToZeroAction(emailAccountId, { age, includeStarred }).then(
      (result) => {
        if (!current) return;
        if (result?.data) setCount(result.data);
        else setCountError(getActionErrorMessage(result) || t`Couldn't count`);
      },
      () => current && setCountError(t`Couldn't count`),
    );
    return () => {
      current = false;
    };
  }, [age, includeStarred, emailAccountId, t]);

  const ageLabel = i18n._(GET_ME_TO_ZERO_AGE_LABELS[age]);
  const start = async () => {
    setIsStarting(true);
    const result = await startGetMeToZeroAction(emailAccountId, {
      age,
      includeStarred,
      description: t`Get Me To Zero: older than ${ageLabel}`,
    });
    setIsStarting(false);
    const runId = result?.data?.runId;
    if (!runId) {
      toastError({
        description: getActionErrorMessage(result) || t`Couldn't start that`,
      });
      return;
    }
    onClose();
    toastUndo({
      message: t`Marking conversations older than ${ageLabel} done`,
      shortcut: getShortcutHint("undo"),
      onUndo: async () => {
        const undone = await undoBulkRunAction(emailAccountId, { runId });
        if (undone?.serverError)
          toastError({ description: getActionErrorMessage(undone) });
      },
    });
  };

  return (
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>
          <Trans>Get Me To Zero</Trans>
        </DialogTitle>
        <DialogDescription>
          <Trans>
            Mark every inbox conversation older than this done. It runs in the
            background, and Bulk Actions in ⌘K can undo it for 7 days.
          </Trans>
        </DialogDescription>
      </DialogHeader>

      <fieldset className="grid grid-cols-4 gap-2">
        <legend className="sr-only">
          <Trans>Older than</Trans>
        </legend>
        {GET_ME_TO_ZERO_AGES.map((option) => (
          <Button
            key={option}
            type="button"
            size="sm"
            variant={option === age ? "default" : "outline"}
            aria-pressed={option === age}
            onClick={() => setAge(option)}
          >
            {i18n._(GET_ME_TO_ZERO_AGE_LABELS[option])}
          </Button>
        ))}
      </fieldset>

      <label
        htmlFor="get-me-to-zero-keep-starred"
        className="flex items-center gap-2 text-sm"
      >
        <Checkbox
          id="get-me-to-zero-keep-starred"
          checked={!includeStarred}
          onCheckedChange={(checked) => setIncludeStarred(checked !== true)}
        />
        <Trans>Keep starred conversations in the inbox</Trans>
      </label>

      <p
        aria-live="polite"
        className={cn(
          "text-sm",
          countError ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {countError ??
          (count ? (
            count.complete ? (
              <Plural
                value={count.count}
                one="# conversation is older than that."
                other="# conversations are older than that."
              />
            ) : (
              <Trans>
                Too many to count quickly. All of them will be marked done.
              </Trans>
            )
          ) : (
            <span className="inline-flex items-center gap-2">
              <Loader2Icon className="size-3.5 animate-spin" />
              <Trans>Counting…</Trans>
            </span>
          ))}
      </p>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          <Trans>Cancel</Trans>
        </Button>
        <Button
          type="button"
          onClick={start}
          disabled={
            isStarting ||
            !!countError ||
            !count ||
            (count.complete && count.count === 0)
          }
        >
          {isStarting && <Loader2Icon className="mr-2 size-4 animate-spin" />}
          {count?.complete ? (
            <Plural
              value={count.count}
              one="Mark # conversation done"
              other="Mark # conversations done"
            />
          ) : (
            <Trans>Mark them done</Trans>
          )}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
