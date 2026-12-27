import { z } from "zod";

export const digestBody = z.object({
  emailAccountId: z.string(),
  // Jobs already queued before rollout have no schedule ID.
  scheduleId: z.string().optional(),
  actionId: z.string().optional(),
  message: z.object({
    id: z.string(),
    threadId: z.string(),
    from: z.string(),
    to: z.string().optional(),
    subject: z.string(),
    content: z.string(),
  }),
});

export type DigestBody = z.infer<typeof digestBody> & { scheduleId: string };
