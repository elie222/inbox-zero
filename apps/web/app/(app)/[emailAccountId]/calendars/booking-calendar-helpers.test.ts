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
        disabled: false,
        value: "enabled-calendar-id",
      },
    ]);
  });

  it.each([
    "Work",
    "user@example.com",
  ])("distinguishes matching %s calendars across providers", (name) => {
    const data = {
      defaultDestinationCalendarId: null,
      calendarConnections: ["google", "microsoft"].map((provider) => ({
        provider,
        email: "user@example.com",
        calendars: [
          { id: `${provider}-id`, isEnabled: true, primary: true, name },
        ],
      })),
    };
    const options = getCalendarOptions(data, i18n);
    expect(options[0].label).toMatch(/^Google · user@example\.com/);
    expect(options[1].label).toMatch(/^Microsoft · user@example\.com/);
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
