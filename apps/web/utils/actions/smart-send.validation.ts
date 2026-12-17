import { z } from "zod";

export const smartSendBody = z.object({
  /** To, Cc and Bcc headers or bare addresses; the user's own is ignored. */
  recipients: z.array(z.string().trim().min(1).max(2000)).min(1).max(30),
  /** IANA time zone for working hours, such as Europe/Berlin. */
  timeZone: z.string().trim().min(1).max(100).optional(),
});
export type SmartSendBody = z.infer<typeof smartSendBody>;
