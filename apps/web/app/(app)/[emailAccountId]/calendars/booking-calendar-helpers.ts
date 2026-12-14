import type { I18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import countBy from "lodash/countBy";
import upperFirst from "lodash/upperFirst";
import { BookingLinkLocationType } from "@/generated/prisma/enums";

export type BookingLinkCalendarData = {
  defaultDestinationCalendarId: string | null;
  calendarConnections: Array<{
    email: string;
    provider: string;
    calendars: Array<{
      id: string;
      isEnabled: boolean;
      name: string;
      primary: boolean;
    }>;
  }>;
};

export const DURATION_OPTIONS = [15, 30, 45, 60];

export function getVideoLocationLabel(
  locationType: BookingLinkLocationType | null,
) {
  if (locationType === BookingLinkLocationType.GOOGLE_MEET) {
    return "Google Meet";
  }
  if (locationType === BookingLinkLocationType.MICROSOFT_TEAMS) {
    return "Microsoft Teams";
  }
  return null;
}

export function getCalendarOptions(
  data: BookingLinkCalendarData | undefined,
  i18n: I18n,
  selectedId?: string | null,
) {
  if (!data) return [];
  const emailCounts = countBy(data.calendarConnections, ({ email }) =>
    email.toLowerCase(),
  );
  return data.calendarConnections.flatMap(({ calendars, email, provider }) =>
    calendars
      .filter((calendar) => calendar.isEnabled || calendar.id === selectedId)
      .map((calendar) => {
        const name = calendar.primary
          ? t(i18n)`${calendar.name} (Primary)`
          : calendar.name;
        const label =
          data.calendarConnections.length > 1 && calendar.name !== email
            ? `${email} · ${name}`
            : name;
        return {
          value: calendar.id,
          disabled: !calendar.isEnabled,
          provider,
          label:
            emailCounts[email.toLowerCase()] > 1
              ? `${upperFirst(provider)} · ${label}`
              : label,
        };
      }),
  );
}
