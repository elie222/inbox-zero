"use client";

import { useState, type ChangeEvent, type ReactNode } from "react";
import { useLingui } from "@lingui/react/macro";
import { Input, Label } from "@/components/Input";
import { Button } from "@/components/ui/button";
import { getProviderVideoLocationType } from "@/utils/booking/location";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { normalizeBookingSlug } from "@/utils/booking/slug";
import { cn } from "@/utils";
import { VideoConferencingItem } from "./VideoConferencingItem";
import {
  DURATION_OPTIONS,
  getCalendarOptions,
  getVideoLocationLabel,
  type BookingLinkCalendarData,
} from "./booking-calendar-helpers";

export type BookingLinkValues = {
  title: string;
  slug: string;
  durationMinutes: number;
  destinationCalendarId: string | null;
  videoEnabled: boolean;
  description: string;
};

export function BookingLinkFields({
  form,
  slugPlaceholder,
  children,
}: {
  form: ReturnType<typeof useBookingLinkForm>;
  slugPlaceholder: string;
  children?: ReactNode;
}) {
  const { t } = useLingui();
  const { values, calendarOptions, videoLocationType, update } = form;
  const publicUrlPrefix =
    typeof window !== "undefined"
      ? `${window.location.origin.replace(/^https?:\/\//, "")}/book/`
      : "/book/";

  return (
    <div className="space-y-5 px-6 py-5">
      <Input
        type="text"
        name="title"
        label={t`What guests see`}
        placeholder={t`15 min intro`}
        registerProps={{
          value: values.title,
          onChange: (event: ChangeEvent<HTMLInputElement>) =>
            update({ title: event.target.value }),
        }}
      />

      <Input
        type="text"
        name="slug"
        label={t`Link URL`}
        leftText={publicUrlPrefix}
        placeholder={slugPlaceholder}
        registerProps={{
          value: values.slug,
          onChange: (event: ChangeEvent<HTMLInputElement>) =>
            update({ slug: normalizeBookingSlug(event.target.value) }),
        }}
      />

      <div>
        <Label name="duration" label={t`Duration`} />
        <div className="mt-1 grid grid-cols-4 gap-2">
          {DURATION_OPTIONS.map((option) => {
            const active = option === values.durationMinutes;
            return (
              <Button
                key={option}
                type="button"
                variant="outline"
                onClick={() => update({ durationMinutes: option })}
                className={cn(
                  "w-full",
                  active && "border-primary ring-1 ring-primary",
                )}
              >
                {t`${option} min`}
              </Button>
            );
          })}
        </div>
      </div>

      {children}
      <div>
        <Label name="destinationCalendarId" label={t`Add events to`} />
        <Select
          name="destinationCalendarId"
          value={values.destinationCalendarId ?? ""}
          onValueChange={(destinationCalendarId) =>
            update({ destinationCalendarId })
          }
        >
          <SelectTrigger className="mt-1">
            <SelectValue
              placeholder={
                form.defaultCalendar
                  ? `${t`Default`} · ${form.defaultCalendar.label}`
                  : t`Default`
              }
            />
          </SelectTrigger>
          <SelectContent>
            {calendarOptions.map((option) => (
              <SelectItem
                key={option.value}
                value={option.value}
                disabled={option.disabled}
              >
                {option.disabled
                  ? `${t`Disabled`} · ${option.label}`
                  : option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <VideoConferencingItem
        canAddVideo={Boolean(videoLocationType)}
        videoEnabled={values.videoEnabled}
        videoLabel={getVideoLocationLabel(videoLocationType)}
        onChange={(videoEnabled) => update({ videoEnabled })}
      />

      <Input
        type="text"
        autosizeTextarea
        rows={3}
        name="description"
        label={t`Description (optional)`}
        placeholder={t`Tell guests what to expect.`}
        registerProps={{
          value: values.description,
          onChange: (event: ChangeEvent<HTMLTextAreaElement>) =>
            update({ description: event.target.value }),
        }}
      />
    </div>
  );
}

export function useBookingLinkForm(
  data: BookingLinkCalendarData | undefined,
  initial: BookingLinkValues,
) {
  const { i18n } = useLingui();
  const [edits, setEdits] = useState<Partial<BookingLinkValues>>({});
  const draft = { ...initial, ...edits };
  const calendarOptions = getCalendarOptions(
    data,
    i18n,
    draft.destinationCalendarId,
  );
  const defaultCalendar = calendarOptions.find(
    (option) => option.value === data?.defaultDestinationCalendarId,
  );
  const selectedCalendar = draft.destinationCalendarId
    ? calendarOptions.find(
        (option) => option.value === draft.destinationCalendarId,
      )
    : defaultCalendar;
  return {
    edits,
    values: draft,
    calendarOptions,
    defaultCalendar,
    videoLocationType: getProviderVideoLocationType(selectedCalendar?.provider),
    update: (patch: Partial<BookingLinkValues>) =>
      setEdits((current) => ({ ...current, ...patch })),
  };
}
