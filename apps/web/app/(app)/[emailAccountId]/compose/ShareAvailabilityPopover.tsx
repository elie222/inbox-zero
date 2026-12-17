"use client";

import { type RefObject, useEffect, useRef, useState } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { CalendarClockIcon } from "lucide-react";
import type { EmailEditorHandle } from "@inboxzero/email-editor/web";
import { Tooltip } from "@/components/Tooltip";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { getShareAvailabilityAction } from "@/utils/actions/calendar-event";
import { SHARE_AVAILABILITY_DURATIONS } from "@/utils/actions/calendar-event.validation";
import type { ShareAvailability } from "@/utils/calendar/share-availability";
import {
  buildAvailabilityHtml,
  dateKeyToLocalDate,
  rangeKey,
} from "@/app/(app)/[emailAccountId]/compose/share-availability-html";
import { getActionErrorMessage } from "@/utils/error";

/**
 * Share Availability (Cmd+Shift+A in a draft): free times over the next
 * working days and the booking links, inserted into the draft as text with
 * the time zone named.
 */
export function ShareAvailabilityPopover({
  emailAccountId,
  editorRef,
  open,
  onOpenChange,
  shortcutOwnerId,
  disabled,
}: {
  emailAccountId: string;
  editorRef: RefObject<EmailEditorHandle | null>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  shortcutOwnerId: string;
  disabled?: boolean;
}) {
  const { t, i18n } = useLingui();
  const [durationMinutes, setDurationMinutes] = useState(30);
  const [data, setData] = useState<ShareAvailability | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [selectedRanges, setSelectedRanges] = useState<Set<string>>(
    () => new Set(),
  );
  const [selectedLinks, setSelectedLinks] = useState<Set<string>>(
    () => new Set(),
  );
  const requestRef = useRef(0);

  useEffect(() => {
    if (!open) return;
    const request = ++requestRef.current;
    setIsLoading(true);
    setError(null);
    getShareAvailabilityAction(emailAccountId, {
      durationMinutes,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    })
      .then((result) => {
        if (request !== requestRef.current) return;
        const availability = result?.data;
        if (!availability) {
          setError(
            getActionErrorMessage(result, t`Couldn't load your free times`),
          );
          return;
        }
        setData(availability);
        // Every free time starts selected; untick what not to offer.
        setSelectedRanges(
          new Set(availability.days.flatMap((day) => day.ranges.map(rangeKey))),
        );
        setSelectedLinks(new Set());
      })
      .catch(() => {
        if (request === requestRef.current)
          setError(t`Couldn't load your free times`);
      })
      .finally(() => {
        if (request === requestRef.current) setIsLoading(false);
      });
  }, [open, emailAccountId, durationMinutes, t]);

  const toggle =
    (setter: typeof setSelectedRanges) => (key: string, checked: boolean) =>
      setter((current) => {
        const next = new Set(current);
        if (checked) next.add(key);
        else next.delete(key);
        return next;
      });
  const toggleRange = toggle(setSelectedRanges);
  const toggleLink = toggle(setSelectedLinks);

  const ranges =
    data?.days.flatMap((day) =>
      day.ranges.filter((range) => selectedRanges.has(rangeKey(range))),
    ) ?? [];
  const links =
    data?.bookingLinks.filter((link) => selectedLinks.has(link.url)) ?? [];

  const insert = () => {
    if (!data || (!ranges.length && !links.length)) return;
    const html = buildAvailabilityHtml({
      ranges,
      links: links.map((link) => ({
        url: link.url,
        title: link.title ?? t`Book a time`,
      })),
      timeZone: data.timezone,
      locale: i18n.locale,
      timeZoneNote: (zone) => t`Times are in ${zone}.`,
    });
    onOpenChange(false);
    // Let the popover hand focus back before inserting at the caret.
    requestAnimationFrame(() => {
      editorRef.current?.focus();
      editorRef.current?.insertHtml(html);
    });
  };

  // Day keys are calendar dates in the account's zone, so they are shown
  // as plain dates rather than converted.
  const dayFormat = new Intl.DateTimeFormat(i18n.locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  const timeFormat = new Intl.DateTimeFormat(i18n.locale, {
    timeZone: data?.timezone,
    hour: "numeric",
    minute: "2-digit",
  });

  return (
    <Popover onOpenChange={onOpenChange} open={open}>
      <Tooltip shortcuts={["shareAvailability"]}>
        <PopoverTrigger asChild>
          <Button
            aria-label={t`Share availability`}
            className="hover:bg-transparent"
            disabled={disabled}
            size="icon"
            type="button"
            variant="ghostMuted"
          >
            <CalendarClockIcon className="size-4" />
          </Button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        align="end"
        className="w-80 p-0"
        data-compose-shortcut-owner={shortcutOwnerId}
      >
        <div className="flex items-center justify-between gap-2 border-border border-b px-3 py-2">
          <span className="font-medium text-sm">
            <Trans>Share availability</Trans>
          </span>
          <Select
            onValueChange={(value) => setDurationMinutes(Number(value))}
            value={String(durationMinutes)}
          >
            <SelectTrigger
              aria-label={t`Meeting length`}
              className="h-7 w-24 text-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent data-compose-shortcut-owner={shortcutOwnerId}>
              {SHARE_AVAILABILITY_DURATIONS.map((minutes) => (
                <SelectItem key={minutes} value={String(minutes)}>
                  {t`${minutes} min`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="max-h-80 space-y-3 overflow-y-auto px-3 py-3 text-sm">
          {isLoading && !data ? (
            <div aria-busy className="space-y-2" role="status">
              <span className="sr-only">
                <Trans>Loading free times…</Trans>
              </span>
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-5 w-full" />
              <Skeleton className="h-5 w-1/2" />
            </div>
          ) : error ? (
            <p className="text-destructive text-xs" role="alert">
              {error}
            </p>
          ) : data ? (
            <>
              {!data.calendarConnected ? (
                <p className="text-muted-foreground text-xs">
                  <Trans>
                    No calendar is connected, so these are your working hours
                    without busy times.
                  </Trans>
                </p>
              ) : null}
              {data.workingHours === "default" ? (
                <p className="text-muted-foreground text-xs">
                  <Trans>
                    Working hours are Monday to Friday, 9:00 to 17:00 until you
                    set your own in the calendar settings.
                  </Trans>
                </p>
              ) : null}
              {data.days.map((day) => (
                <fieldset className="space-y-1" key={day.date}>
                  <legend className="font-medium text-muted-foreground text-xs">
                    {dayFormat.format(dateKeyToLocalDate(day.date))}
                  </legend>
                  {day.ranges.length ? (
                    day.ranges.map((range) => {
                      const key = rangeKey(range);
                      const id = `share-${shortcutOwnerId}-${key}`;
                      return (
                        <div className="flex items-center gap-2" key={key}>
                          <Checkbox
                            checked={selectedRanges.has(key)}
                            id={id}
                            onCheckedChange={(checked) =>
                              toggleRange(key, checked === true)
                            }
                          />
                          <label className="text-sm" htmlFor={id}>
                            {timeFormat.format(new Date(range.start))} –{" "}
                            {timeFormat.format(new Date(range.end))}
                          </label>
                        </div>
                      );
                    })
                  ) : (
                    <p className="text-muted-foreground text-xs">
                      <Trans>No free time</Trans>
                    </p>
                  )}
                </fieldset>
              ))}
              {data.bookingLinks.length ? (
                <fieldset className="space-y-1 border-border border-t pt-3">
                  <legend className="sr-only">
                    <Trans>Booking links</Trans>
                  </legend>
                  {data.bookingLinks.map((link) => {
                    const id = `share-${shortcutOwnerId}-${link.url}`;
                    return (
                      <div className="flex items-center gap-2" key={link.url}>
                        <Checkbox
                          checked={selectedLinks.has(link.url)}
                          id={id}
                          onCheckedChange={(checked) =>
                            toggleLink(link.url, checked === true)
                          }
                        />
                        <label className="min-w-0 text-sm" htmlFor={id}>
                          <span className="block truncate">
                            {link.title ?? t`Booking link`}
                          </span>
                          <span className="block truncate text-muted-foreground text-xs">
                            {link.url}
                          </span>
                        </label>
                      </div>
                    );
                  })}
                </fieldset>
              ) : null}
            </>
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-2 border-border border-t px-3 py-2">
          <span className="truncate text-muted-foreground text-xs">
            {data?.timezone}
          </span>
          <Button
            disabled={!data || (!ranges.length && !links.length)}
            onClick={insert}
            size="sm"
            type="button"
          >
            <Trans>Insert</Trans>
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
