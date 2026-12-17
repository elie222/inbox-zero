import { z } from "zod";

export const summarizeThreadBody = z.object({
  threadId: z.string().trim().min(1),
  /** The newest message the reader shows, so a stored summary can answer at once. */
  lastMessageId: z.string().trim().min(1).optional(),
});
