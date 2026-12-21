"use client";

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { toast } from "sonner";
import useSWR from "swr";
import type { NotificationSettingsResponse } from "@/app/api/mail/notifications/route";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { MailNotificationMode } from "@/generated/prisma/enums";
import { useAccounts } from "@/hooks/useAccounts";
import { useAccount } from "@/providers/EmailAccountProvider";
import { updateNotificationSettingsAction } from "@/utils/actions/notification-settings";
import { getActionErrorMessage } from "@/utils/error";
import { getAccountScopedKey } from "@/utils/swr";
import { cn } from "@/utils";

/** Superhuman's notification modes, in its order. */
export const NOTIFICATION_MODE_OPTIONS: {
  mode: MailNotificationMode;
  label: MessageDescriptor;
  description: MessageDescriptor;
}[] = [
  {
    mode: MailNotificationMode.ALL,
    label: msg`All`,
    description: msg`Every new email that lands in your inbox.`,
  },
  {
    mode: MailNotificationMode.HIGH_PRIORITY,
    label: msg`High priority`,
    description: msg`Emails the assistant marks To Reply or important.`,
  },
  {
    mode: MailNotificationMode.SPLITS,
    label: msg`Split`,
    description: msg`New mail in the splits you choose.`,
  },
  {
    mode: MailNotificationMode.OFF,
    label: msg`Off`,
    description: msg`No new-mail notifications.`,
  },
];

/**
 * Picks which new mail notifies on the phone and desktop apps. The mode is
 * stored per account, so the dialog names the account it changes and, with
 * several accounts (the All accounts view included), lets the reader pick one.
 */
export function NotificationsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t, i18n } = useLingui();
  const { emailAccountId: currentAccountId } = useAccount();
  const { data: accountsData } = useAccounts(open);
  const accounts = accountsData?.emailAccounts ?? [];
  const [chosenAccountId, setChosenAccountId] = useState<string | null>(null);
  const emailAccountId = chosenAccountId ?? currentAccountId;
  const accountEmail = accounts.find(
    (account) => account.id === emailAccountId,
  )?.email;
  const { data, isLoading, mutate } = useSWR<NotificationSettingsResponse>(
    open
      ? getAccountScopedKey("/api/mail/notifications", emailAccountId)
      : null,
  );
  const [mode, setMode] = useState<MailNotificationMode | null>(null);
  const [splitIds, setSplitIds] = useState<string[]>([]);
  const [isSaving, setIsSaving] = useState(false);

  // Each opening starts on the account on screen.
  useEffect(() => {
    if (!open) setChosenAccountId(null);
  }, [open]);

  useEffect(() => {
    if (!open || !data) return;
    setMode(data.mode);
    setSplitIds(data.splits.filter((split) => split.notify).map((s) => s.id));
  }, [data, open]);

  const save = async () => {
    if (!mode || isSaving) return;
    if (mode === MailNotificationMode.SPLITS && !splitIds.length) {
      toast.error(t`Choose at least one split.`);
      return;
    }
    setIsSaving(true);
    try {
      const result = await updateNotificationSettingsAction(emailAccountId, {
        mode,
        splitIds,
      });
      if (result?.serverError || result?.validationErrors) {
        toast.error(getActionErrorMessage(result));
        return;
      }
      if (result?.data) await mutate(result.data, { revalidate: false });
      toast.success(t`Notifications updated`);
      onOpenChange(false);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogTitle>
          <Trans>Notifications</Trans>
        </DialogTitle>
        <DialogDescription>
          {accountEmail ? (
            <Trans>
              Which new mail notifies on your phone and the desktop app for{" "}
              {accountEmail}. Verification codes always notify.
            </Trans>
          ) : (
            <Trans>
              Which new mail notifies on your phone and the desktop app, for
              this account. Verification codes always notify.
            </Trans>
          )}
        </DialogDescription>

        {accounts.length > 1 ? (
          <Select
            value={emailAccountId}
            onValueChange={(id) => {
              setMode(null);
              setChosenAccountId(id);
            }}
          >
            <SelectTrigger aria-label={t`Account`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {accounts.map((account) => (
                <SelectItem key={account.id} value={account.id}>
                  {account.email}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}

        {data && !data.mode && !mode ? (
          <p className="rounded-md bg-muted px-3 py-2 text-muted-foreground text-xs">
            <Trans>
              No mode picked yet. Your phone notifies for High priority mail and
              the desktop app for all new mail until you pick one.
            </Trans>
          </p>
        ) : null}

        {isLoading || !data ? (
          <div className="flex justify-center py-6">
            <Loader2Icon className="size-5 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <div
            role="radiogroup"
            aria-label={t`Notify me about`}
            className="space-y-1.5"
          >
            {NOTIFICATION_MODE_OPTIONS.map((option) => {
              const selected = option.mode === mode;
              const disabled =
                option.mode === MailNotificationMode.SPLITS &&
                !data.splits.length;
              return (
                <div key={option.mode}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={disabled}
                    onClick={() => setMode(option.mode)}
                    className={cn(
                      "flex w-full flex-col rounded-lg border px-3 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                      selected
                        ? "border-primary/40 bg-primary/5"
                        : "border-border hover:bg-muted",
                    )}
                  >
                    <span className="font-medium text-sm">
                      {i18n._(option.label)}
                    </span>
                    <span className="text-muted-foreground text-xs">
                      {disabled
                        ? t`Add a split first to be notified about it.`
                        : i18n._(option.description)}
                    </span>
                  </button>
                  {selected && option.mode === MailNotificationMode.SPLITS ? (
                    <ul className="mt-1.5 space-y-1 pl-3">
                      {data.splits.map((split) => {
                        const checked = splitIds.includes(split.id);
                        return (
                          <li key={split.id}>
                            <div className="flex items-center gap-2 text-sm">
                              <Checkbox
                                id={`notify-split-${split.id}`}
                                checked={checked}
                                onCheckedChange={(value) =>
                                  setSplitIds((current) =>
                                    value
                                      ? [...current, split.id]
                                      : current.filter((id) => id !== split.id),
                                  )
                                }
                              />
                              <label htmlFor={`notify-split-${split.id}`}>
                                {split.name}
                              </label>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}

        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button onClick={save} disabled={!mode || isSaving}>
            {isSaving ? (
              <Loader2Icon className="mr-1.5 size-3.5 animate-spin" />
            ) : null}
            <Trans>Save</Trans>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
