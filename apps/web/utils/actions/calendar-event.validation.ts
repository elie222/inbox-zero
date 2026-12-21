import { z } from "zod";

export const draftCalendarEventBody = z.object({
  messageIds: z.array(z.string().trim().min(1)).min(1).max(20),
});
export type DraftCalendarEventBody = z.infer<typeof draftCalendarEventBody>;

/** Meeting lengths the Share Availability picker offers, in minutes. */
export const SHARE_AVAILABILITY_DURATIONS = [15, 30, 45, 60, 90] as const;

export const shareAvailabilityBody = z.object({
  durationMinutes: z.number().int().min(15).max(240).default(30),
  /** The browser's IANA time zone, used when the account has none set. */
  timeZone: z.string().trim().min(1).max(64).optional(),
});
export type ShareAvailabilityBody = z.input<typeof shareAvailabilityBody>;
