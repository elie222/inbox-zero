import { describe, expect, it } from "vitest";
import {
  getReminderAfterSendTimeChange,
  getSendLaterPresets,
  getSendLaterPickerKeyAction,
  parseDeliveryTimes,
  smartSendReasonMessage,
} from "./delivery-times";

describe("changing a scheduled send time", () => {
  it.each([
    "2026-09-07T10:00:00Z",
    "2026-09-08T10:00:00Z",
  ])("clears a reminder when the new send time %s reaches or passes it", (sendAt) => {
    expect(getReminderAfterSendTimeChange(sendAt, "2026-09-07T10:00:00Z")).toBe(
      "",
    );
  });

  it("keeps a reminder after the new send time", () => {
    expect(
      getReminderAfterSendTimeChange(
        "2026-09-06T10:00:00Z",
        "2026-09-07T10:00:00Z",
      ),
    ).toBe("2026-09-07T10:00:00Z");
  });

  it("keeps the reminder when switching back to send now", () => {
    expect(getReminderAfterSendTimeChange("", "2026-09-07T10:00:00Z")).toBe(
      "2026-09-07T10:00:00Z",
    );
  });
});

describe("persisted delivery times", () => {
  it.each([
    "not-a-date",
    "2026-02-30T10:00:00Z",
    "2025-02-29T10:00:00+02:00",
    "2026-99-99T10:00:00Z",
    " ",
  ])("rejects invalid send time %s instead of converting it to send now", (sendAt) => {
    expect(parseDeliveryTimes(sendAt, "")).toMatchObject({ valid: false });
  });

  it("rejects an invalid reminder without throwing or removing the schedule", () => {
    expect(parseDeliveryTimes("2026-09-07T10:00:00Z", "broken")).toMatchObject({
      valid: false,
    });
  });

  it("preserves explicitly unset times as null", () => {
    expect(parseDeliveryTimes("", "")).toEqual({
      valid: true,
      sendAt: null,
      remindAt: null,
    });
  });

  it("normalizes valid persisted dates for the server contract", () => {
    expect(
      parseDeliveryTimes(
        "2026-09-07T12:00:00+02:00",
        "2026-09-08T12:00:00+02:00",
      ),
    ).toEqual({
      valid: true,
      sendAt: "2026-09-07T10:00:00.000Z",
      remindAt: "2026-09-08T10:00:00.000Z",
    });
  });
});

describe("send later presets", () => {
  it("offers relative hourly options, 8am/1pm tomorrow, and next Monday 8am on a weekday", () => {
    // Tuesday, Sep 8, 2026 at 10:30 AM local time
    const now = new Date(2026, 8, 8, 10, 30, 0, 0);
    const presets = getSendLaterPresets(now);

    expect(
      presets.map((p) => ({
        id: p.id,
        label: p.label.message,
        date: p.date,
      })),
    ).toEqual([
      {
        id: "in-1-hour",
        label: "In 1 hour",
        date: new Date(2026, 8, 8, 11, 30, 0, 0),
      },
      {
        id: "in-3-hours",
        label: "In 3 hours",
        date: new Date(2026, 8, 8, 13, 30, 0, 0),
      },
      {
        id: "tomorrow-morning",
        label: "Tomorrow morning",
        date: new Date(2026, 8, 9, 8, 0, 0, 0),
      },
      {
        id: "tomorrow-afternoon",
        label: "Tomorrow afternoon",
        date: new Date(2026, 8, 9, 13, 0, 0, 0),
      },
      {
        id: "monday-morning",
        label: "Monday morning",
        date: new Date(2026, 8, 14, 8, 0, 0, 0),
      },
    ]);
  });

  it("omits duplicate Monday morning preset on Sunday when tomorrow morning is already Monday 8am", () => {
    // Sunday, Sep 13, 2026 at 10:00 AM local time
    const now = new Date(2026, 8, 13, 10, 0, 0, 0);
    const presets = getSendLaterPresets(now);

    expect(
      presets.map((p) => ({
        id: p.id,
        label: p.label.message,
        date: p.date,
      })),
    ).toEqual([
      {
        id: "in-1-hour",
        label: "In 1 hour",
        date: new Date(2026, 8, 13, 11, 0, 0, 0),
      },
      {
        id: "in-3-hours",
        label: "In 3 hours",
        date: new Date(2026, 8, 13, 13, 0, 0, 0),
      },
      {
        id: "tomorrow-morning",
        label: "Tomorrow morning",
        date: new Date(2026, 8, 14, 8, 0, 0, 0),
      },
      {
        id: "tomorrow-afternoon",
        label: "Tomorrow afternoon",
        date: new Date(2026, 8, 14, 13, 0, 0, 0),
      },
    ]);
  });

  it("schedules Monday morning a week ahead when today is Monday", () => {
    // Monday, Sep 7, 2026 at 10:00 AM local time
    const now = new Date(2026, 8, 7, 10, 0, 0, 0);
    const presets = getSendLaterPresets(now);

    expect(presets.find((p) => p.id === "monday-morning")?.date).toEqual(
      new Date(2026, 8, 14, 8, 0, 0, 0),
    );
  });
});

describe("Send later picker keys", () => {
  it.each([
    [{ key: "s" }, "smartSend"],
    [{ key: "S" }, "smartSend"],
    [{ key: "c" }, "toggleCancelOnReply"],
    [{ key: "x" }, null],
    [{ key: "s", metaKey: true }, null],
    [{ key: "c", ctrlKey: true }, null],
    [{ key: "c", altKey: true }, null],
  ])("%o -> %s", (event, expected) => {
    expect(getSendLaterPickerKeyAction(event)).toBe(expected);
  });
});

describe("Smart Send reason", () => {
  it("names the hour range and the evidence", () => {
    const reason = smartSendReasonMessage({
      source: "history",
      hour: 9,
      samples: 12,
      peakSamples: 5,
      recipientCount: 1,
    });
    expect(reason.values).toMatchObject({
      start: "09:00",
      end: "10:00",
      peakSamples: 5,
      samples: 12,
    });
    expect(reason.message).toContain("They usually reply");
  });

  it("speaks of several recipients", () => {
    expect(
      smartSendReasonMessage({
        source: "history",
        hour: 14,
        samples: 6,
        peakSamples: 4,
        recipientCount: 3,
      }).message,
    ).toContain("These recipients");
  });

  it("explains the default when history is thin", () => {
    expect(
      smartSendReasonMessage({
        source: "default",
        hour: 9,
        samples: 1,
        peakSamples: 0,
        recipientCount: 1,
      }).message,
    ).toContain("Too few replies");
  });
});
