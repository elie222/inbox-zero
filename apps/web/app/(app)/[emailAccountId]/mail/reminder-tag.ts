import type { EmailMessageCellLabel } from "@/components/EmailMessageCellLabels";
import type { EmailLabels } from "@/providers/email-label-types";
import { GmailLabel } from "@/utils/gmail/label";
import { REMINDER_LABEL } from "@/utils/label";

/**
 * The "Reminder" tag of a conversation a reminder returned: shown while the
 * conversation carries the app's own Reminder label and is in the inbox. The
 * label lives under the app's namespace, so it never appears among the row's
 * ordinary chips, and a user's own label that happens to be called
 * "Reminder" stays an ordinary chip.
 */
export function getReturnedReminderLabel(
  messages: { labelIds?: string[] }[],
  userLabels: EmailLabels,
): EmailMessageCellLabel | null {
  const label = Object.values(userLabels).find(
    (candidate) => candidate.name === REMINDER_LABEL,
  );
  if (!label) return null;
  const carriesLabel = messages.some((message) =>
    message.labelIds?.some(
      (labelId) => labelId === label.id || labelId === label.name,
    ),
  );
  if (!carriesLabel) return null;
  const inInbox = messages.some((message) =>
    message.labelIds?.includes(GmailLabel.INBOX),
  );
  if (!inInbox) return null;
  return { id: label.id, name: label.name, color: label.color };
}

/** Dated reminders first; Someday ones, which have no date, under their own heading. */
export function groupReminders<T extends { scheduledFor: string | null }>(
  rows: T[],
) {
  return {
    dated: rows.filter((row) => row.scheduledFor),
    someday: rows.filter((row) => !row.scheduledFor),
  };
}
