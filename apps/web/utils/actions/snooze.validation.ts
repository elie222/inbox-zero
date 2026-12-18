import { z } from "zod";
import { SNOOZE_MODE_NAMES } from "@/utils/snooze/mode";

const MIN_SNOOZE_DELAY_MS = 60_000;

export const snoozeThreadsBody = z
  .object({
    threadIds: z.array(z.string().min(1).max(512)).min(1).max(100),
    snoozedUntil: z.coerce
      .date()
      .refine((date) => date.getTime() >= Date.now() + MIN_SNOOZE_DELAY_MS, {
        message: "Snooze time must be at least one minute in the future",
      })
      .optional(),
    /** Absent means regardless. Someday takes no time. */
    mode: z.enum(SNOOZE_MODE_NAMES).optional(),
  })
  .refine((body) => body.mode === "someday" || body.snoozedUntil, {
    message: "A snooze time is required unless the mode is someday",
    path: ["snoozedUntil"],
  });
