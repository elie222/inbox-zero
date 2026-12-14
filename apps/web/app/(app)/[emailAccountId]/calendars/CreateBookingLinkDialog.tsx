"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@/components/ui/button";
import {
  BookingLinkDialog,
  BookingLinkDialogFooter,
} from "./BookingLinkDialog";
import { normalizeBookingSlug } from "@/utils/booking/slug";
import {
  getDefaultDestinationCalendarId,
  type BookingLinkCalendarData,
} from "./booking-calendar-helpers";
import {
  BookingLinkFields,
  type BookingLinkValues,
  useBookingLinkForm,
} from "./BookingLinkFields";

export function CreateBookingLinkDialog({
  data,
  defaultTitle,
  defaultSlug,
  onClose,
  onCreate,
  isCreating,
}: {
  data: BookingLinkCalendarData | undefined;
  defaultTitle: string;
  defaultSlug: string;
  onClose: () => void;
  onCreate: (values: BookingLinkValues) => Promise<void>;
  isCreating: boolean;
}) {
  const { t } = useLingui();
  const form = useBookingLinkForm(data, {
    title: defaultTitle,
    slug: defaultSlug,
    durationMinutes: 30,
    destinationCalendarId: getDefaultDestinationCalendarId(data),
    videoEnabled: true,
    description: "",
  });
  const { values } = form;
  const normalizedSlug = normalizeBookingSlug(values.slug);
  const handleCreate = () =>
    onCreate({
      ...values,
      title: values.title.trim(),
      slug: normalizedSlug,
      videoEnabled: Boolean(form.videoLocationType) && values.videoEnabled,
    });

  return (
    <BookingLinkDialog title={t`Create booking link`} onClose={onClose}>
      {form.calendarOptions.length > 0 ? (
        <>
          <BookingLinkFields form={form} slugPlaceholder={t`your-name`} />
          <BookingLinkDialogFooter>
            <Button variant="outline" onClick={onClose}>
              <Trans>Cancel</Trans>
            </Button>
            <Button
              onClick={handleCreate}
              loading={isCreating}
              disabled={!values.title.trim() || normalizedSlug.length < 3}
            >
              <Trans>Create</Trans>
            </Button>
          </BookingLinkDialogFooter>
        </>
      ) : (
        <>
          <div className="px-6 py-5">
            <p className="text-sm text-muted-foreground">
              <Trans>Connect your calendar to create a booking link.</Trans>
            </p>
          </div>

          <BookingLinkDialogFooter>
            <Button variant="outline" onClick={onClose}>
              <Trans>Close</Trans>
            </Button>
          </BookingLinkDialogFooter>
        </>
      )}
    </BookingLinkDialog>
  );
}
