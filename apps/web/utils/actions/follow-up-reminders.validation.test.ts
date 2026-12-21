import { describe, expect, it } from "vitest";
import {
  AUTO_REMINDERS_NEED_DAYS_ERROR,
  resolveAutoReminderSettings,
} from "./follow-up-reminders.validation";

describe("resolveAutoReminderSettings", () => {
  it("keeps days and mode that agree", () => {
    expect(
      resolveAutoReminderSettings({
        days: 2,
        requestedMode: "EXTERNAL",
        storedMode: "AI",
      }),
    ).toEqual({ days: 2, mode: "EXTERNAL" });
    expect(
      resolveAutoReminderSettings({
        days: null,
        requestedMode: "OFF",
        storedMode: "AI",
      }),
    ).toEqual({ days: null, mode: "OFF" });
  });

  it("starts the days at the default when Auto Reminders are turned on from Off", () => {
    expect(
      resolveAutoReminderSettings({
        days: null,
        requestedMode: "AI",
        storedMode: "OFF",
      }),
    ).toEqual({ days: 3, mode: "AI" });
  });

  it("turns Auto Reminders off when the days are cleared without naming a mode", () => {
    expect(
      resolveAutoReminderSettings({
        days: null,
        requestedMode: undefined,
        storedMode: "EXTERNAL",
      }),
    ).toEqual({ days: null, mode: "OFF" });
  });

  it("refuses cleared days with Auto Reminders that stay on", () => {
    expect(
      resolveAutoReminderSettings({
        days: null,
        requestedMode: "AI",
        storedMode: "AI",
      }),
    ).toEqual({ error: AUTO_REMINDERS_NEED_DAYS_ERROR });
  });

  it("keeps the stored mode when the request leaves it out", () => {
    expect(
      resolveAutoReminderSettings({
        days: 5,
        requestedMode: undefined,
        storedMode: "AI",
      }),
    ).toEqual({ days: 5, mode: "AI" });
  });
});
