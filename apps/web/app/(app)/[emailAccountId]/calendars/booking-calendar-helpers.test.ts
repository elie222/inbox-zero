import { describe, expect, it } from "vitest";
import { setupI18n } from "@lingui/core";
import {
  getCalendarOptions,
  type BookingLinkCalendarData,
} from "./booking-calendar-helpers";

const i18n = setupI18n({ locale: "en", messages: { en: {} } });

describe("booking calendar helpers", () => {
  it("only offers enabled calendars as booking destinations", () => {
    const data = calendarData({
      calendars: [
        { id: "disabled-calendar-id", isEnabled: false, primary: true },
        { id: "enabled-calendar-id", isEnabled: true, primary: false },
      ],
    });

    expect(getCalendarOptions(data, i18n)).toEqual([
      {
        provider: "google",
        label: "Enabled calendar",
        value: "enabled-calendar-id",
      },
    ]);
  });

  it("does not fall back to disabled calendars", () => {
    const data = calendarData({
      calendars: [
        { id: "disabled-calendar-id", isEnabled: false, primary: true },
      ],
    });

    expect(getCalendarOptions(data, i18n)).toEqual([]);
  });
});

function calendarData({
  calendars,
}: {
  calendars: Array<{ id: string; isEnabled: boolean; primary: boolean }>;
}): BookingLinkCalendarData {
  return {
    defaultDestinationCalendarId: null,
    calendarConnections: [
      {
        email: "user@example.com",
        provider: "google",
        calendars: calendars.map((calendar) => ({
          ...calendar,
          name: calendar.isEnabled ? "Enabled calendar" : "Disabled calendar",
        })),
      },
    ],
  };
}
