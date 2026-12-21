import { z } from "zod";
import {
  accountIdSchema,
  conversationKeySchema,
  localRevisionSchema,
  messageKeySchema,
  operationKeySchema,
} from "./identities";

/**
 * When a snoozed conversation returns: `regardless` at its time, `if_no_reply`
 * at its time unless someone else replied first, `someday` never by itself.
 */
export const snoozeModeSchema = z.enum([
  "regardless",
  "if_no_reply",
  "someday",
]);
export type SnoozeMode = z.infer<typeof snoozeModeSchema>;

/**
 * `someday` snoozes have no date. Locally they keep this far-future time so
 * the conversation stays out of the inbox and in the snoozed mailbox.
 */
export const SOMEDAY_UNTIL_MS = Date.UTC(9999, 11, 31);

export const metadataChangeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("archive") }),
  z.object({ kind: z.literal("unarchive") }),
  z.object({ kind: z.literal("set_read"), read: z.boolean() }),
  z.object({ kind: z.literal("set_starred"), starred: z.boolean() }),
  z.object({ kind: z.literal("trash") }),
  z.object({ kind: z.literal("restore_from_trash") }),
  z.object({ kind: z.literal("set_spam"), spam: z.boolean() }),
  z.object({ kind: z.literal("move"), folderId: z.string().min(1).max(256) }),
  z.object({
    kind: z.literal("set_membership"),
    membership: z.enum(["label", "category"]),
    id: z.string().min(1).max(256),
    present: z.boolean(),
  }),
  z.object({
    kind: z.literal("snooze"),
    untilMs: z.number().int().nonnegative(),
    /** Absent means `regardless`, the behaviour before modes existed. */
    mode: snoozeModeSchema.optional(),
  }),
  z.object({
    kind: z.literal("discard_draft"),
    /** The provider draft; its message id can change on every save. */
    draftId: z.string().min(1).max(256).optional(),
  }),
]);
export type MetadataChange = z.infer<typeof metadataChangeSchema>;

export const submitMetadataCommandSchema = z.object({
  accountId: accountIdSchema,
  commandId: z.string().min(1).max(128),
  targets: z.array(messageKeySchema).min(1).max(10_000),
  change: metadataChangeSchema,
});
export type SubmitMetadataCommand = z.infer<typeof submitMetadataCommandSchema>;

export const submitConversationCommandSchema = z.object({
  accountId: accountIdSchema,
  commandId: z.string().min(1).max(128),
  conversations: z.array(conversationKeySchema).min(1).max(500),
  change: metadataChangeSchema,
  observedRevision: localRevisionSchema,
});
export type SubmitConversationCommand = z.infer<
  typeof submitConversationCommandSchema
>;

export const admissionSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.enum(["queued", "preparing", "already_recorded"]),
    operation: operationKeySchema,
    revision: localRevisionSchema,
  }),
  z.object({
    status: z.literal("rejected"),
    code: z.enum([
      "invalid",
      "unsupported",
      "storage_unavailable",
      "stale_selection",
      "queue_full",
    ]),
  }),
]);
export type Admission = z.infer<typeof admissionSchema>;

export const mailCommandSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("metadata"),
    command: submitMetadataCommandSchema,
  }),
  z.object({
    kind: z.literal("conversations"),
    command: submitConversationCommandSchema,
  }),
]);
export type MailCommand = z.infer<typeof mailCommandSchema>;
