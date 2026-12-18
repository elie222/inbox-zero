import { z } from "zod";

export const DEFAULT_FOLLOW_UP_DAYS = 3;

/** Superhuman's Auto Reminders: off, AI-judged, or all external recipients. */
export const followUpReminderModeSchema = z.enum(["OFF", "AI", "EXTERNAL"]);
export type FollowUpReminderModeInput = z.infer<
  typeof followUpReminderModeSchema
>;

export const AUTO_REMINDERS_NEED_DAYS_ERROR =
  "Auto Reminders need a number of days for awaiting replies. Enter the days, or set Auto Reminders to Off.";

/**
 * Auto Reminders count days from followUpAwaitingReplyDays, so the two are
 * saved together:
 * - turning Auto Reminders on (from Off) without days starts them at the
 *   default;
 * - clearing the days without naming a mode switches the reminder off, Auto
 *   Reminders included;
 * - clearing the days while asking for Auto Reminders that are already on is
 *   a contradiction, reported as `error`.
 */
export function resolveAutoReminderSettings({
  days,
  requestedMode,
  storedMode,
}: {
  days: number | null;
  /** Left out when the request does not touch the mode. */
  requestedMode: FollowUpReminderModeInput | undefined;
  storedMode: FollowUpReminderModeInput;
}):
  | { days: number | null; mode: FollowUpReminderModeInput; error?: never }
  | { error: string } {
  const mode = requestedMode ?? storedMode;
  if (mode === "OFF" || days !== null) return { days, mode };
  if (requestedMode === undefined) return { days: null, mode: "OFF" };
  if (storedMode === "OFF") return { days: DEFAULT_FOLLOW_UP_DAYS, mode };
  return { error: AUTO_REMINDERS_NEED_DAYS_ERROR };
}

export const toggleFollowUpRemindersBody = z.object({
  enabled: z.boolean(),
});
export type ToggleFollowUpRemindersBody = z.infer<
  typeof toggleFollowUpRemindersBody
>;

const daysSchema = z.number().min(0.0001).max(90).nullable();

export const saveFollowUpSettingsBody = z.object({
  followUpAwaitingReplyDays: daysSchema,
  followUpNeedsReplyDays: daysSchema,
  followUpAutoDraftEnabled: z.boolean(),
  /** Left out keeps the stored mode. */
  followUpReminderMode: followUpReminderModeSchema.optional(),
});
export type SaveFollowUpSettingsBody = z.infer<typeof saveFollowUpSettingsBody>;

export const saveFollowUpSettingsFormBody = z.object({
  followUpAwaitingReplyDays: z.string(),
  followUpNeedsReplyDays: z.string(),
  followUpAutoDraftEnabled: z.boolean(),
  followUpReminderMode: followUpReminderModeSchema,
});
export type SaveFollowUpSettingsFormInput = z.infer<
  typeof saveFollowUpSettingsFormBody
>;
