import { z } from "zod";

export const setThreadsMutedBody = z.object({
  threadIds: z.array(z.string().min(1).max(256)).min(1).max(500),
  muted: z.boolean(),
});
export type SetThreadsMutedBody = z.infer<typeof setThreadsMutedBody>;
