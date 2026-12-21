import { z } from "zod";
import { GET_ME_TO_ZERO_AGES } from "@/utils/bulk-actions/ages";
import { threadsQuery } from "@/utils/threads/validation";

/** What a mail-screen run can do, in the bulk job's own action names. */
export const mailboxRunActions = [
  "archive_threads",
  "trash_threads",
  "mark_read_threads",
  "mark_unread_threads",
] as const;
export type MailboxRunAction = (typeof mailboxRunActions)[number];

export const getMeToZeroAgeSchema = z.enum(GET_ME_TO_ZERO_AGES);

// A run's progress through its phases is saved with it: the conversations to
// keep are listed first, then the rest of the matching mail is changed.
const olderThanRunSchema = z.object({
  kind: z.literal("older_than"),
  age: getMeToZeroAgeSchema,
  cutoff: z.coerce.date(),
  includeStarred: z.boolean(),
  phase: z.enum(["keep_newer", "keep_starred", "apply"]),
  /** Something changed since the last pass started, so another pass runs. */
  passActed: z.boolean().default(false),
  /** Recorded for undo but not yet changed in the mailbox. */
  pendingMessageIds: z.array(z.string()).optional(),
});

// The list's own query, so the run matches exactly what the view shows.
const viewRunSchema = z.object({
  kind: z.literal("view"),
  query: threadsQuery,
  passActed: z.boolean().default(false),
  /** Recorded for undo but not yet changed in the mailbox. */
  pendingMessageIds: z.array(z.string()).optional(),
});

export const mailboxRunSchema = z.discriminatedUnion("kind", [
  olderThanRunSchema,
  viewRunSchema,
]);
export type MailboxRun = z.infer<typeof mailboxRunSchema>;
export type OlderThanRun = z.infer<typeof olderThanRunSchema>;
export type ViewRun = z.infer<typeof viewRunSchema>;

export const countGetMeToZeroBody = z.object({
  age: getMeToZeroAgeSchema,
  includeStarred: z.boolean().default(false),
});
export type CountGetMeToZeroBody = z.infer<typeof countGetMeToZeroBody>;

export const startGetMeToZeroBody = countGetMeToZeroBody;
export type StartGetMeToZeroBody = z.infer<typeof startGetMeToZeroBody>;

export const startViewBulkActionBody = z.object({
  action: z.enum(mailboxRunActions),
  query: threadsQuery,
  /** The view's name as the user sees it, for the Bulk Actions list. */
  viewName: z.string().trim().min(1).max(200),
});
export type StartViewBulkActionBody = z.infer<typeof startViewBulkActionBody>;

export const bulkRunIdBody = z.object({ runId: z.string().min(1) });
export type BulkRunIdBody = z.infer<typeof bulkRunIdBody>;
