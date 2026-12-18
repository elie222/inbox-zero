"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import useSWR, { useSWRConfig } from "swr";
import type { GetCalendarsResponse } from "@/app/api/user/calendars/route";
import {
  type EventGuest,
  formatGuestList,
  getBrowserTimeZone,
  getDefaultEventTimes,
  getTimeZoneOptions,
  parseGuestList,
} from "@/app/(app)/[emailAccountId]/mail/create-event-form";
import { isCalendarEventsKey } from "@/app/(app)/[emailAccountId]/mail/use-calendar-panel";
import { toastError, toastSuccess } from "@/components/Toast";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import {
  createCalendarEventAction,
  draftCalendarEventAction,
} from "@/utils/actions/calendar-event";
import { getActionErrorMessage } from "@/utils/error";

const DEFAULT_CALENDAR = "default";

export type CreateEventRequest = {
  emailAccountId: string;
  messageIds: string[];
  /** Shown as the title when the model cannot draft one. */
  subject?: string;
};

type FormState = {
  title: string;
  start: string;
  end: string;
  timeZone: string;
  location: string;
  description: string;
  guests: string;
  calendarId: string;
  addVideoCall: boolean;
};

/**
 * Create event (B): the model proposes title, time, place and guests from the
 * open conversation; the user edits them here, and nothing reaches the
 * calendar until Save, which also invites the guests.
 */
export function CreateEventDialog({
  request,
  onClose,
}: {
  request: CreateEventRequest | null;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const { mutate } = useSWRConfig();
  const formId = useId();
  const [form, setForm] = useState<FormState | null>(null);
  const [timeFound, setTimeFound] = useState(true);
  const [startsInPast, setStartsInPast] = useState(false);
  const [isDrafting, setIsDrafting] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const requestRef = useRef<CreateEventRequest | null>(null);
  const emailAccountId = request?.emailAccountId;
  const { data: calendarsData } = useSWR<GetCalendarsResponse>(
    emailAccountId ? ["/api/user/calendars", emailAccountId] : null,
  );
  const calendars = (calendarsData?.connections ?? [])
    .filter((connection) => connection.isConnected)
    .flatMap((connection) =>
      connection.calendars
        .filter((calendar) => calendar.isEnabled)
        .map((calendar) => ({
          ...calendar,
          label:
            calendarsData && calendarsData.connections.length > 1
              ? `${calendar.name} (${connection.email})`
              : calendar.name,
        })),
    );

  useEffect(() => {
    requestRef.current = request;
    if (!request) {
      setForm(null);
      return;
    }
    const fallback = emptyForm(request.subject);
    setForm(null);
    setTimeFound(true);
    setStartsInPast(false);
    setIsDrafting(true);
    draftCalendarEventAction(request.emailAccountId, {
      messageIds: request.messageIds,
    })
      .then((result) => {
        if (requestRef.current !== request) return;
        const draft = result?.data;
        if (!draft) {
          toastError({
            description: getActionErrorMessage(
              result,
              t`Couldn't read the event from this email. Fill it in yourself.`,
            ),
          });
          setForm(fallback);
          return;
        }
        setTimeFound(draft.timeFound);
        setStartsInPast(draft.startsInPast);
        setForm({
          ...fallback,
          title: draft.title,
          start: draft.start,
          end: draft.end,
          timeZone: draft.timeZone,
          location: draft.location ?? "",
          description: draft.description ?? "",
          guests: formatGuestList(draft.attendees),
        });
      })
      .catch(() => {
        if (requestRef.current !== request) return;
        toastError({
          description: t`Couldn't read the event from this email. Fill it in yourself.`,
        });
        setForm(fallback);
      })
      .finally(() => {
        if (requestRef.current === request) setIsDrafting(false);
      });
  }, [request, t]);

  const update = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((current) => (current ? { ...current, [key]: value } : current));

  const parsedGuests: { guests: EventGuest[]; invalid: string[] } = form
    ? parseGuestList(form.guests)
    : { guests: [], invalid: [] };

  const save = async () => {
    if (!form || !request || isSaving) return;
    if (parsedGuests.invalid.length) {
      toastError({
        description: t`Not an email address: ${parsedGuests.invalid.join(", ")}`,
      });
      return;
    }
    setIsSaving(true);
    try {
      const result = await createCalendarEventAction(request.emailAccountId, {
        title: form.title,
        start: form.start,
        end: form.end,
        timeZone: form.timeZone,
        attendees: parsedGuests.guests,
        location: form.location || undefined,
        description: form.description || undefined,
        calendarId:
          form.calendarId === DEFAULT_CALENDAR ? undefined : form.calendarId,
        addVideoCall: form.addVideoCall,
      });
      const event = result?.data;
      if (!event) {
        toastError({
          description: getActionErrorMessage(
            result,
            t`Couldn't create the event`,
          ),
        });
        return;
      }
      const eventUrl = event.eventUrl;
      toastSuccess({
        description: event.invited.length
          ? t`Event created and invitations sent`
          : t`Event created`,
        action: eventUrl
          ? {
              label: t`Open`,
              onClick: () =>
                window.open(eventUrl, "_blank", "noopener,noreferrer"),
            }
          : undefined,
      });
      mutate(isCalendarEventsKey);
      onClose();
    } catch {
      toastError({ description: t`Couldn't create the event` });
    } finally {
      setIsSaving(false);
    }
  };

  const timeZones = form ? getTimeZoneOptions(form.timeZone) : [];

  return (
    <Dialog onOpenChange={(open) => !open && onClose()} open={Boolean(request)}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <Trans>Create event</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>
              Check the details. Nothing is added to your calendar until you
              save.
            </Trans>
          </DialogDescription>
        </DialogHeader>

        {isDrafting || !form ? (
          <div aria-busy className="space-y-3" role="status">
            <span className="sr-only">
              <Trans>Reading the email…</Trans>
            </span>
            <Skeleton className="h-10 w-full" />
            <div className="grid grid-cols-2 gap-3">
              <Skeleton className="h-10" />
              <Skeleton className="h-10" />
            </div>
            <Skeleton className="h-20 w-full" />
          </div>
        ) : (
          <form
            className="space-y-3"
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            {!timeFound ? (
              <p className="rounded-md bg-amber-50 px-3 py-2 text-amber-900 text-xs dark:bg-amber-950/30 dark:text-amber-200">
                <Trans>
                  The email names no time, so check the date and time.
                </Trans>
              </p>
            ) : startsInPast ? (
              <p className="rounded-md bg-amber-50 px-3 py-2 text-amber-900 text-xs dark:bg-amber-950/30 dark:text-amber-200">
                <Trans>
                  This time has already passed, so check the date and time.
                </Trans>
              </p>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor={`${formId}-title`}>
                <Trans>Title</Trans>
              </Label>
              <Input
                autoFocus
                id={`${formId}-title`}
                onChange={(event) => update("title", event.target.value)}
                required
                value={form.title}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor={`${formId}-start`}>
                  <Trans>Starts</Trans>
                </Label>
                <Input
                  id={`${formId}-start`}
                  onChange={(event) => update("start", event.target.value)}
                  required
                  type="datetime-local"
                  value={form.start}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${formId}-end`}>
                  <Trans>Ends</Trans>
                </Label>
                <Input
                  id={`${formId}-end`}
                  min={form.start}
                  onChange={(event) => update("end", event.target.value)}
                  required
                  type="datetime-local"
                  value={form.end}
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${formId}-zone`}>
                <Trans>Time zone</Trans>
              </Label>
              <Input
                id={`${formId}-zone`}
                list={`${formId}-zones`}
                onChange={(event) => update("timeZone", event.target.value)}
                required
                value={form.timeZone}
              />
              <datalist id={`${formId}-zones`}>
                {timeZones.map((zone) => (
                  <option key={zone} value={zone} />
                ))}
              </datalist>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${formId}-guests`}>
                <Trans>Guests</Trans>
              </Label>
              <Textarea
                id={`${formId}-guests`}
                onChange={(event) => update("guests", event.target.value)}
                placeholder={t`One email address per line`}
                rows={Math.min(5, Math.max(2, parsedGuests.guests.length))}
                value={form.guests}
              />
              {parsedGuests.guests.length ? (
                <p className="text-muted-foreground text-xs">
                  <Plural
                    one="Saving sends an invitation to # guest."
                    other="Saving sends an invitation to # guests."
                    value={parsedGuests.guests.length}
                  />
                </p>
              ) : null}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${formId}-location`}>
                <Trans>Location</Trans>
              </Label>
              <Input
                disabled={form.addVideoCall}
                id={`${formId}-location`}
                onChange={(event) => update("location", event.target.value)}
                value={form.location}
              />
            </div>
            <div className="flex items-center gap-2">
              <Checkbox
                checked={form.addVideoCall}
                id={`${formId}-video`}
                onCheckedChange={(checked) =>
                  update("addVideoCall", checked === true)
                }
              />
              <Label className="font-normal" htmlFor={`${formId}-video`}>
                <Trans>Add a video call link</Trans>
              </Label>
            </div>
            {calendars.length > 1 ? (
              <div className="space-y-1.5">
                <Label htmlFor={`${formId}-calendar`}>
                  <Trans>Calendar</Trans>
                </Label>
                <Select
                  onValueChange={(value) => update("calendarId", value)}
                  value={form.calendarId}
                >
                  <SelectTrigger id={`${formId}-calendar`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT_CALENDAR}>
                      <Trans>Primary calendar</Trans>
                    </SelectItem>
                    {calendars.map((calendar) => (
                      <SelectItem key={calendar.id} value={calendar.id}>
                        {calendar.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor={`${formId}-description`}>
                <Trans>Description</Trans>
              </Label>
              <Textarea
                id={`${formId}-description`}
                onChange={(event) => update("description", event.target.value)}
                rows={3}
                value={form.description}
              />
            </div>
          </form>
        )}

        <DialogFooter>
          <Button onClick={onClose} type="button" variant="outline">
            <Trans>Cancel</Trans>
          </Button>
          <Button
            disabled={!form || isDrafting}
            form={formId}
            loading={isSaving}
            type="submit"
          >
            <Trans>Save</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function emptyForm(subject?: string): FormState {
  return {
    title: subject?.replace(/^\s*((re|fwd?|aw|wg)\s*:\s*)+/i, "").trim() ?? "",
    ...getDefaultEventTimes(),
    timeZone: getBrowserTimeZone(),
    location: "",
    description: "",
    guests: "",
    calendarId: DEFAULT_CALENDAR,
    addVideoCall: false,
  };
}
