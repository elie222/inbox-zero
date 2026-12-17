import { z } from "zod";

export const moveToSplitBody = z
  .object({
    target: z.enum(["important", "other"]),
    scope: z.enum(["thread", "sender", "domain"]),
    threadId: z.string().trim().min(1).optional(),
    sender: z.string().trim().min(1).max(320).optional(),
  })
  .refine((body) => body.threadId || (body.scope !== "thread" && body.sender), {
    message: "Give a conversation, or a sender for a sender or domain move.",
  });
export type MoveToSplitBody = z.infer<typeof moveToSplitBody>;

export const threadSplitOverridesBody = z.object({
  overrides: z
    .array(
      z.object({
        threadId: z.string().trim().min(1),
        /** True for Important, false for Other, null to clear. */
        important: z.boolean().nullable(),
      }),
    )
    .min(1)
    .max(500),
});
export type ThreadSplitOverridesBody = z.infer<typeof threadSplitOverridesBody>;
