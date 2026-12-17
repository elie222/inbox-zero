import { describe, expect, it } from "vitest";
import { REMINDER_LABEL } from "@/utils/label";
import { getReturnedReminderLabel, groupReminders } from "./reminder-tag";

const reminder = { id: "label-reminder", name: REMINDER_LABEL };
const ownReminder = { id: "label-own", name: "Reminder" };
const userLabels = {
  [reminder.id]: reminder,
  [ownReminder.id]: ownReminder,
};

describe("getReturnedReminderLabel", () => {
  it("tags a returned reminder while it is in the inbox", () => {
    expect(
      getReturnedReminderLabel(
        [{ labelIds: ["INBOX"] }, { labelIds: ["label-reminder"] }],
        userLabels,
      ),
    ).toEqual({ id: reminder.id, name: REMINDER_LABEL, color: undefined });
  });

  it("matches a label carried by name, as some providers report it", () => {
    expect(
      getReturnedReminderLabel(
        [{ labelIds: ["INBOX", REMINDER_LABEL] }],
        userLabels,
      ),
    ).not.toBeNull();
  });

  it("drops the tag once the conversation is archived", () => {
    expect(
      getReturnedReminderLabel([{ labelIds: ["label-reminder"] }], userLabels),
    ).toBeNull();
  });

  it("never treats the user's own label called Reminder as the tag", () => {
    expect(
      getReturnedReminderLabel(
        [{ labelIds: ["INBOX", "label-own"] }],
        userLabels,
      ),
    ).toBeNull();
  });

  it("returns nothing when the account has no Reminder label yet", () => {
    expect(
      getReturnedReminderLabel([{ labelIds: ["INBOX", "label-own"] }], {
        [ownReminder.id]: ownReminder,
      }),
    ).toBeNull();
  });
});

describe("groupReminders", () => {
  it("lists Someday reminders, which have no date, apart from dated ones", () => {
    const dated = { id: "a", scheduledFor: "2026-08-16T09:00:00.000Z" };
    const someday = { id: "b", scheduledFor: null };
    expect(groupReminders([dated, someday])).toEqual({
      dated: [dated],
      someday: [someday],
    });
  });
});
