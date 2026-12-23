import { z } from "zod";
import { metadataChangeSchema } from "./commands";
import {
  accountSessionSchema,
  messageKeySchema,
  operationKeySchema,
} from "./identities";

export const operationStatusSchema = z.enum([
  "preparing",
  "queued",
  "executing",
  "verifying",
  "retry_wait",
  "blocked_auth",
  "uncertain",
  "needs_attention",
  "succeeded",
  "failed",
  "cancelled",
  "superseded",
]);
export type OperationStatus = z.infer<typeof operationStatusSchema>;

export const operationStateSchema = z.object({
  key: operationKeySchema,
  status: operationStatusSchema,
  authority: z.enum(["backend", "client"]),
  attempts: z.number().int().nonnegative(),
  nextAttemptAtMs: z.number().int().nullable(),
  error: z
    .object({
      code: z.string(),
      retryable: z.boolean(),
    })
    .nullable(),
  /** Where a succeeded send's copy landed, once the mailbox has stored it. */
  sentMessage: z
    .object({ messageId: z.string(), conversationId: z.string() })
    .nullable()
    .optional(),
});
export type OperationState = z.infer<typeof operationStateSchema>;

export const preparedOperationSchema = z.object({
  key: operationKeySchema,
  session: accountSessionSchema,
  authority: z.enum(["backend", "client"]),
  payloadHash: z.string().min(1),
  intent: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("metadata"),
      targets: z.array(messageKeySchema).min(1),
      change: metadataChangeSchema,
    }),
    z.object({
      kind: z.literal("send"),
      frozenDraftId: z.string().min(1),
      frozenDraftRevision: z.number().int().nonnegative(),
      from: z.string().max(4096).optional(),
      to: z.array(z.string().max(4096)).max(100),
      cc: z.array(z.string().max(4096)).max(100),
      bcc: z.array(z.string().max(4096)).max(100),
      subject: z.string().max(16_384),
      html: z.string().max(1_000_000),
      quotedHtml: z.string().max(1_000_000),
      providerDraftId: z.string().min(1).max(256).optional(),
      replacesDraftOfSession: z.string().min(1).max(128).optional(),
      replyToMessageId: z.string().max(256).nullable(),
      replyToConversationId: z.string().max(256).nullable(),
      queuedAtMs: z.number().int().nonnegative(),
      /**
       * When the server should deliver it. Setting it hands the send to the
       * server right away, so the undo period survives the client going away.
       */
      sendAtMs: z.number().int().nonnegative().optional(),
    }),
  ]),
});
export type PreparedOperation = z.infer<typeof preparedOperationSchema>;

export const targetOutcomeSchema = z.object({
  key: messageKeySchema,
  outcome: z.enum(["applied", "rejected", "uncertain"]),
  code: z.string().nullable(),
});
export const targetOutcomesSchema = z.array(targetOutcomeSchema);
export type TargetOutcome = z.infer<typeof targetOutcomeSchema>;

export const EXECUTABLE_OPERATION_STATUSES = [
  "queued",
  "executing",
  "verifying",
  "retry_wait",
  "blocked_auth",
  "uncertain",
] as const;

export const PENDING_EFFECT_STATUSES = [
  "queued",
  "executing",
  "verifying",
  "retry_wait",
  "blocked_auth",
  "uncertain",
  "needs_attention",
] as const;

export const HELD_SEND_CANCEL_TIMEOUT_MS = 25_000;

/** Undo/throttle delays stay below this; connectivity holds are much longer. */
export const DEFERRED_DISPATCH_MIN_HOLD_MS = 60 * 60 * 1000;
export const OFFLINE_DISPATCH_HOLD_MS = 365 * 24 * 60 * 60 * 1000;

export function isPendingEffectStatus(status: OperationStatus): boolean {
  return (PENDING_EFFECT_STATUSES as readonly string[]).includes(status);
}
