"use client";

import {
  forwardRef,
  type KeyboardEvent,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import {
  CalendarDaysIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  MessageSquareReplyIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";
import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Tooltip } from "@/components/Tooltip";
import { Kbd } from "@/components/Kbd";
import { getShortcutHint } from "@/lib/shortcuts/registry";
import { getActionErrorMessage } from "@/utils/error";
import { getSmartSendTimeAction } from "@/utils/actions/smart-send";
import {
  getSendLaterPickerKeyAction,
  getSendLaterPresets,
  smartSendReasonMessage,
  type SmartSendReasonInput,
} from "./delivery-times";

type SmartSendTime = SmartSendReasonInput & { sendAt: string };

/** Send later's extras: Smart Send and "Cancel if they reply first". */
type SendLaterExtras = {
  emailAccountId: string;
  recipients: string[];
  canCancelOnReply: boolean;
  cancelOnReply: boolean;
  onCancelOnReplyChange: (value: boolean) => void;
};

export type DeliveryOptionsHandle = {
  open: (option: "sendLater" | "remindMe") => void;
};

export const DeliveryOptions = forwardRef<
  DeliveryOptionsHandle,
  {
    sendAt: string;
    remindAt: string;
    disabled: boolean;
    onSendAtChange: (value: string) => void;
    onRemindAtChange: (value: string) => void;
    shortcutOwnerId: string;
  } & SendLaterExtras
>(function DeliveryOptions(
  {
    sendAt,
    remindAt,
    disabled,
    onSendAtChange,
    onRemindAtChange,
    shortcutOwnerId,
    emailAccountId,
    recipients,
    canCancelOnReply,
    cancelOnReply,
    onCancelOnReplyChange,
  },
  ref,
) {
  const { t } = useLingui();
  const [openOption, setOpenOption] = useState<"sendLater" | "remindMe" | null>(
    null,
  );
  useImperativeHandle(ref, () => ({ open: setOpenOption }), []);

  return (
    <>
      <DeliveryTimePicker
        label={t`Send later`}
        value={sendAt}
        onChange={onSendAtChange}
        disabled={disabled}
        open={openOption === "sendLater"}
        onOpenChange={(open) => setOpenOption(open ? "sendLater" : null)}
        shortcut="sendLater"
        shortcutOwnerId={shortcutOwnerId}
        sendLaterExtras={{
          emailAccountId,
          recipients,
          canCancelOnReply,
          cancelOnReply,
          onCancelOnReplyChange,
        }}
      />
      <DeliveryTimePicker
        label={t`Remind me`}
        value={remindAt}
        onChange={onRemindAtChange}
        disabled={disabled}
        after={sendAt}
        open={openOption === "remindMe"}
        onOpenChange={(open) => setOpenOption(open ? "remindMe" : null)}
        shortcut="remindMe"
        shortcutOwnerId={shortcutOwnerId}
      />
    </>
  );
});

function DeliveryTimePicker({
  label,
  value,
  onChange,
  disabled,
  after,
  open,
  onOpenChange,
  shortcut,
  shortcutOwnerId,
  sendLaterExtras,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  after?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  shortcut: "sendLater" | "remindMe";
  shortcutOwnerId: string;
  sendLaterExtras?: SendLaterExtras;
}) {
  const { t, i18n } = useLingui();
  const smartSend = useSmartSendTime(open ? sendLaterExtras : undefined);
  const [custom, setCustom] = useState("");
  const [showCustom, setShowCustom] = useState(false);
  const [referenceTime, setReferenceTime] = useState(() => Date.now());
  const isReminder = shortcut === "remindMe";
  const dateTimeLabel = isReminder
    ? t`Remind me date and time`
    : t`Send later date and time`;
  const earliest = getEarliestTimestamp(referenceTime, after);
  useEffect(() => {
    if (open) {
      setReferenceTime(Date.now());
    } else {
      setCustom("");
      setShowCustom(false);
    }
  }, [open]);
  const choose = (date: Date) => {
    const now = Date.now();
    if (date.getTime() <= getEarliestTimestamp(now, after)) {
      setReferenceTime(now);
      return;
    }
    onChange(date.toISOString());
    setShowCustom(false);
    onOpenChange(false);
  };
  const presets = isReminder
    ? [1, 2, 7].map((days) => {
        const date = new Date(earliest);
        date.setDate(date.getDate() + days);
        date.setHours(9, 0, 0, 0);
        let presetLabel: string;
        if (after) {
          presetLabel = t`${plural(days, { one: "# day after sending", other: "# days after sending" })}`;
        } else if (days === 1) {
          presetLabel = t`Tomorrow morning`;
        } else {
          presetLabel = t`${plural(days, { one: "In # day", other: "In # days" })}`;
        }
        return {
          id: `days-${days}`,
          label: presetLabel,
          date,
        };
      })
    : getSendLaterPresets(new Date(earliest)).map((preset) => ({
        id: preset.id,
        label: i18n._(preset.label),
        date: preset.date,
      }));
  const chooseSmartSend = () => {
    if (smartSend.time && new Date(smartSend.time.sendAt).getTime() > earliest)
      choose(new Date(smartSend.time.sendAt));
  };
  const toggleCancelOnReply = () => {
    if (!sendLaterExtras?.canCancelOnReply) return;
    sendLaterExtras.onCancelOnReplyChange(!sendLaterExtras.cancelOnReply);
  };
  const handlePickerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!sendLaterExtras || showCustom) return;
    const action = getSendLaterPickerKeyAction(event);
    if (!action) return;
    // Keeps the mail screen's single-letter shortcuts from also firing.
    event.preventDefault();
    event.stopPropagation();
    if (action === "smartSend") chooseSmartSend();
    else toggleCancelOnReply();
  };
  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        onOpenChange(nextOpen);
        if (!nextOpen) setShowCustom(false);
      }}
    >
      <Tooltip shortcuts={[shortcut]} showShortcutLabels={!!value}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghostMuted"
            size="sm"
            disabled={disabled}
            className="px-2 text-xs hover:bg-transparent"
            aria-label={label}
          >
            {value
              ? new Date(value).toLocaleString(i18n.locale, {
                  month: "short",
                  day: "numeric",
                  hour: "numeric",
                  minute: "2-digit",
                })
              : label}
          </Button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        className="w-72 p-1"
        align="start"
        data-compose-shortcut-owner={shortcutOwnerId}
        role="dialog"
        aria-label={label}
        onKeyDown={handlePickerKeyDown}
      >
        {showCustom ? (
          <div className="space-y-3 p-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-1 h-7 gap-1 px-1 text-xs"
              onClick={() => setShowCustom(false)}
            >
              <ChevronLeftIcon className="size-3.5" />
              <Trans>Back</Trans>
            </Button>
            <label className="block text-xs text-muted-foreground">
              <Trans>Choose a date and time</Trans>
              <input
                aria-label={dateTimeLabel}
                type="datetime-local"
                value={custom}
                onChange={(event) => setCustom(event.target.value)}
                className="mt-2 w-full rounded-md border border-input bg-background p-2 text-sm text-foreground"
              />
            </label>
            <Button
              type="button"
              size="sm"
              className="w-full"
              disabled={
                !custom ||
                new Date(custom).getTime() <=
                  getEarliestTimestamp(Date.now(), after)
              }
              onClick={() => choose(new Date(custom))}
            >
              <Trans>Set time</Trans>
            </Button>
          </div>
        ) : (
          <>
            {isReminder && (
              <p className="px-2 py-2 text-xs font-medium text-muted-foreground">
                <Trans>Remind me if no reply</Trans>
              </p>
            )}
            {sendLaterExtras && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  className="flex h-auto w-full flex-col items-stretch gap-0.5 px-2 py-2 text-left text-xs font-normal"
                  disabled={!smartSend.time}
                  onClick={chooseSmartSend}
                  aria-label={t`Smart Send`}
                >
                  <span className="flex items-center gap-2">
                    <SparklesIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="font-medium">
                      <Trans>Smart Send</Trans>
                    </span>
                    <span className="ml-auto shrink-0 text-muted-foreground">
                      {smartSend.time
                        ? new Date(smartSend.time.sendAt).toLocaleString(
                            i18n.locale,
                            {
                              weekday: "short",
                              hour: "numeric",
                              minute: "2-digit",
                            },
                          )
                        : smartSend.loading
                          ? t`Checking…`
                          : ""}
                    </span>
                    <Kbd className="shrink-0">
                      {getShortcutHint("sendLaterSmartSend")}
                    </Kbd>
                  </span>
                  <span className="whitespace-normal pl-5 text-muted-foreground">
                    {smartSend.time
                      ? i18n._(smartSendReasonMessage(smartSend.time))
                      : smartSend.error
                        ? smartSend.error
                        : smartSend.loading
                          ? t`Looking at when they usually reply…`
                          : t`Add a recipient to get a time.`}
                  </span>
                </Button>
                <div className="my-1 border-t" />
              </>
            )}
            {presets.map(({ id, label: presetLabel, date }) => (
              <Button
                key={id}
                type="button"
                variant="ghost"
                className="flex h-9 w-full justify-between gap-3 px-2 text-xs font-normal"
                onClick={() => choose(date)}
              >
                <span>{presetLabel}</span>
                <span className="shrink-0 text-muted-foreground">
                  {date.toLocaleDateString(i18n.locale, {
                    month: "short",
                    day: "numeric",
                  })}{" "}
                  ·{" "}
                  {date.toLocaleTimeString(i18n.locale, {
                    hour: "numeric",
                    minute: "2-digit",
                  })}
                </span>
              </Button>
            ))}
            <div className="my-1 border-t" />
            <Button
              type="button"
              variant="ghost"
              className="h-9 w-full justify-start gap-2 px-2 text-xs font-normal"
              onClick={() => setShowCustom(true)}
            >
              <CalendarDaysIcon className="size-3.5 text-muted-foreground" />
              <Trans>Choose date and time</Trans>
              <ChevronRightIcon className="ml-auto size-3.5 text-muted-foreground" />
            </Button>
            {sendLaterExtras?.canCancelOnReply && (
              <Button
                type="button"
                variant="ghost"
                role="switch"
                aria-checked={sendLaterExtras.cancelOnReply}
                className="h-9 w-full justify-start gap-2 px-2 text-xs font-normal"
                onClick={toggleCancelOnReply}
              >
                <MessageSquareReplyIcon className="size-3.5 text-muted-foreground" />
                <Trans>Cancel if they reply first</Trans>
                <span
                  aria-hidden
                  className={`ml-auto inline-flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors ${
                    sendLaterExtras.cancelOnReply ? "bg-primary" : "bg-muted"
                  }`}
                >
                  <span
                    className={`size-3 rounded-full bg-background transition-transform ${
                      sendLaterExtras.cancelOnReply ? "translate-x-3" : ""
                    }`}
                  />
                </span>
                <Kbd className="shrink-0">
                  {getShortcutHint("sendLaterCancelOnReply")}
                </Kbd>
              </Button>
            )}
            {value && (
              <Button
                type="button"
                variant="ghostMuted"
                className="h-9 w-full justify-start gap-2 px-2 text-xs font-normal"
                onClick={() => {
                  onChange("");
                  onOpenChange(false);
                }}
              >
                <XIcon className="size-3.5" />
                <Trans>Clear time</Trans>
              </Button>
            )}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

function getEarliestTimestamp(now: number, after?: string) {
  return Math.max(now, after ? new Date(after).getTime() : 0);
}

/**
 * Asks the server for the Smart Send time while the picker is open, once per
 * set of recipients. The server caches each contact's reply history, so a
 * reopened picker costs no provider reads.
 */
function useSmartSendTime(extras: SendLaterExtras | undefined) {
  const { t } = useLingui();
  const [state, setState] = useState<{
    key: string;
    time?: SmartSendTime;
    error?: string;
  }>({ key: "" });
  // The key whose answer is on its way or already here, so a re-render does
  // not ask again. A request dropped before it answered clears it.
  const requestedKey = useRef("");
  const recipients = extras?.recipients.filter((item) => item.trim()) ?? [];
  const key = extras ? `${extras.emailAccountId}|${recipients.join(",")}` : "";
  const emailAccountId = extras?.emailAccountId;
  useEffect(() => {
    if (!key || !emailAccountId || requestedKey.current === key) return;
    const recipientList = key.split("|")[1]?.split(",").filter(Boolean) ?? [];
    if (!recipientList.length) return;
    requestedKey.current = key;
    let active = true;
    let settled = false;
    const settle = (next: { time?: SmartSendTime; error?: string }) => {
      settled = true;
      if (active) setState({ key, ...next });
    };
    getSmartSendTimeAction(emailAccountId, {
      recipients: recipientList,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    })
      .then((result) =>
        settle(
          result?.data
            ? { time: result.data }
            : {
                error: getActionErrorMessage(
                  result ?? {},
                  t`Smart Send is not available now.`,
                ),
              },
        ),
      )
      .catch(() => settle({ error: t`Smart Send is not available now.` }));
    return () => {
      active = false;
      if (!settled && requestedKey.current === key) requestedKey.current = "";
    };
  }, [key, emailAccountId, t]);
  const current = state.key === key ? state : { key };
  return {
    time: current.time,
    error: current.error,
    loading: Boolean(
      key && recipients.length && !current.time && !current.error,
    ),
  };
}
