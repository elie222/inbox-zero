import { createHash } from "node:crypto";
import chunk from "lodash/chunk";
import type {
  ExecutionResult,
  OperationExecutor,
} from "@inboxzero/mail-core/ports/operation-executor";
import {
  type PreparedOperation,
  type TargetOutcome,
  targetOutcomesSchema,
} from "@inboxzero/mail-core/operations";
import {
  type MetadataChange,
  SOMEDAY_UNTIL_MS,
} from "@inboxzero/mail-core/commands";
import type {
  BodyObservation,
  ProviderChange,
} from "@inboxzero/mail-core/sync";
import type { EmailProvider, SnoozeFolderIds } from "@/utils/email/types";
import { runWithBoundedConcurrency } from "@/utils/async";
import { SafeError } from "@/utils/error";
import {
  parsedMessageBodyObservation,
  parsedMessageMetadata,
  parsedMessagePatch,
} from "@/utils/mail-api/observations";
import { executeDurableEmailSend } from "@/utils/email/durable-email-send";
import { MAIL_MUTATION_RETRY_WINDOW_MS } from "@/utils/email/send-operation-policy";
import {
  cancelHeldEmail,
  findScheduledEmail,
  holdEmailForUndo,
  releaseHeldEmail,
} from "@/utils/scheduled-email/service";
import type { ScheduledEmail, SnoozedThread } from "@/generated/prisma/client";
import { createScopedLogger } from "@/utils/logger";
import {
  activatePreparedSnoozedThread,
  cancelSnoozedThreadByClientMutationId,
  claimSnoozePreparation,
  getPendingSnoozeRollbackMessageIds,
  getSnoozedThreadByClientMutationId,
  prepareSnoozedThread,
  releaseSnoozePreparation,
  snoozeArchiveRetryAfterMs,
  updateSnoozeArchiveWrite,
} from "@/utils/snooze/scheduler";
import { withSnoozeMutationLease } from "@/utils/snooze/mutation-lease";
import { hasPendingSnoozeRollbackInThread } from "@/utils/snooze/snooze";
import prisma from "@/utils/prisma";
import { EmailSendOperationStatus, SnoozeMode } from "@/generated/prisma/enums";
import { toSnoozeMode } from "@/utils/snooze/mode";
import {
  clearRemindersLeavingInbox,
  restoreRemindersReturningToInbox,
} from "@/utils/snooze/reminder-label";
import type { ParsedMessage } from "@/utils/types";
import { scheduleEmailBody } from "@/utils/actions/scheduled-email.validation";
import { markTrackedDraftDeleted } from "@/utils/ai/draft-cleanup";

const logger = createScopedLogger("mail-api/operations");
const HELD_SEND_POLL_MS = 2000;
const BLOCKED_HELD_SEND_RETRY_MS = 60_000;
const METADATA_OBSERVATION_BATCH_SIZE = 20;
const SNOOZE_RECOVERY_READ_CONCURRENCY = 4;
const SNOOZE_ARCHIVE_OBSERVATION_MS = 30 * 60 * 1000;
type SendIntent = Extract<PreparedOperation["intent"], { kind: "send" }>;
type PreparedMetadataOperation = PreparedOperation & {
  intent: Extract<PreparedOperation["intent"], { kind: "metadata" }>;
};
type SnoozeFolders = Pick<SnoozedThread, "archiveFolderId" | "inboxFolderId">;
type SnoozeRollbackReceipt = SnoozeFolders &
  Pick<
    SnoozedThread,
    | "id"
    | "restoreMessageIds"
    | "pendingRollbackMessageIds"
    | "rollbackDispatchedAt"
    | "rollbackArchiveObservedIds"
  >;
type SnoozeRecoveryObservation = {
  target: { messageId: string };
  message: ParsedMessage | null;
  startedAtMs: number;
};

export function createEmailProviderOperationExecutor(input: {
  provider: EmailProvider;
  accountId: string;
}): OperationExecutor {
  const { provider, accountId } = input;
  return {
    async execute({ operation }) {
      if (operation.intent.kind === "send") {
        return executeSend(provider, accountId, operation);
      }
      if (operation.intent.kind !== "metadata") {
        return { status: "rejected", code: "unsupported", targets: [] };
      }
      const metadataOperation = { ...operation, intent: operation.intent };
      if (operation.intent.change.kind === "snooze") {
        return executeSnooze(
          provider,
          accountId,
          metadataOperation,
          operation.intent.change,
        );
      }
      if (operation.intent.change.kind === "discard_draft") {
        return executeDiscardDraft(provider, accountId, metadataOperation);
      }
      try {
        await applyChange(
          provider,
          operation.intent.change,
          operation.intent.targets.map((target) => target.messageId),
        );
      } catch (error) {
        if (isAuthError(error)) {
          return {
            status: "not_dispatched",
            reason: "blocked_auth",
            retryAfterMs: null,
          };
        }
        // One bad message fails the whole bulk call; per-message retries
        // isolate it so the rest still apply.
        const { result, appliedMessageIds } = await executeMetadataPerTarget(
          provider,
          accountId,
          metadataOperation,
        );
        // Only messages that really left (or returned to) the inbox move the
        // Reminder mark; a failed target keeps the state it had.
        await syncReturnedReminders(
          provider,
          accountId,
          operation.intent.change,
          appliedMessageIds,
        );
        return result;
      }
      await syncReturnedReminders(
        provider,
        accountId,
        operation.intent.change,
        operation.intent.targets.map((target) => target.messageId),
      );
      return observeAppliedMetadata(provider, accountId, metadataOperation);
    },
    async inspect({ operation }) {
      if (operation.intent.kind === "send") {
        return inspectSend(provider, accountId, operation);
      }
      if (operation.intent.kind !== "metadata") {
        return { status: "uncertain", receiptId: operation.key.operationId };
      }
      if (operation.intent.change.kind === "snooze") {
        // An archived message can still be waiting for its wake-up to be scheduled.
        return executeSnooze(
          provider,
          accountId,
          { ...operation, intent: operation.intent },
          operation.intent.change,
        );
      }
      // Discarding is idempotent: a draft that is already gone settles as
      // applied. Its version is read just before deleting, so draft_changed
      // only covers an edit in that short window.
      if (operation.intent.change.kind === "discard_draft") {
        return executeDiscardDraft(provider, accountId, {
          ...operation,
          intent: operation.intent,
        });
      }
      return inspectMetadataOperation(provider, accountId, {
        ...operation,
        intent: operation.intent,
      });
    },
  };
}

/**
 * Archiving or trashing a conversation a reminder returned ends its "Reminder"
 * mark; undoing that (unarchive, restore from trash) soon after puts it back.
 * Costs one indexed query when none of the messages carry a mark.
 */
async function syncReturnedReminders(
  provider: EmailProvider,
  accountId: string,
  change: PreparedMetadataOperation["intent"]["change"],
  messageIds: string[],
) {
  if (!messageIds.length) return;
  if (change.kind === "archive" || change.kind === "trash") {
    await clearRemindersLeavingInbox({
      provider,
      emailAccountId: accountId,
      messageIds,
      logger,
    });
  } else if (
    change.kind === "unarchive" ||
    change.kind === "restore_from_trash"
  ) {
    await restoreRemindersReturningToInbox({
      provider,
      emailAccountId: accountId,
      messageIds,
      logger,
    });
  }
}

async function executeMetadataPerTarget(
  provider: EmailProvider,
  accountId: string,
  operation: PreparedMetadataOperation,
): Promise<{ result: ExecutionResult; appliedMessageIds: string[] }> {
  const targets: TargetOutcome[] = [];
  const observations: ProviderChange[] = [];
  for (const target of operation.intent.targets) {
    try {
      await applyChange(provider, operation.intent.change, [target.messageId]);
      try {
        const message = await provider.getMessage(target.messageId);
        const patch = parsedMessagePatch(accountId, provider.name, message);
        if (patch) observations.push(patch);
        if (!metadataChangeSatisfied(message, operation.intent.change)) {
          targets.push({
            key: target,
            outcome: "uncertain",
            code: "not_applied",
          });
          continue;
        }
      } catch {
        // Mutation applied; catch-up can fill the observation.
      }
      targets.push({ key: target, outcome: "applied", code: null });
    } catch (error) {
      if (isAuthError(error) && targets.length === 0) {
        return {
          result: {
            status: "not_dispatched",
            reason: "blocked_auth",
            retryAfterMs: null,
          },
          appliedMessageIds: [],
        };
      }
      targets.push(failedTargetOutcome(target, error));
    }
  }
  return {
    result: await metadataResult(accountId, operation, targets, observations),
    appliedMessageIds: targets.flatMap((target) =>
      target.outcome === "applied" ? [target.key.messageId] : [],
    ),
  };
}

async function executeDiscardDraft(
  provider: EmailProvider,
  accountId: string,
  operation: PreparedMetadataOperation,
): Promise<ExecutionResult> {
  const { change, targets } = operation.intent;
  const draftId = change.kind === "discard_draft" ? change.draftId : undefined;
  try {
    const references = draftId
      ? [await draftReferenceById(provider, draftId)]
      : await Promise.all(
          targets.map((target) =>
            provider.getDraftReferenceForMessage(target.messageId),
          ),
        );
    const drafts = new Map(
      references.flatMap((reference) =>
        reference ? [[reference.id, reference] as const] : [],
      ),
    );
    for (const draft of drafts.values()) {
      const deleted = await provider.deleteDraft(draft.id, draft.version);
      // A refused delete is only an edit if the draft is still there; one
      // that was sent or deleted elsewhere meanwhile is gone either way.
      if (!deleted && (await draftReferenceById(provider, draft.id))) {
        return {
          status: "rejected",
          code: "draft_changed",
          targets: targets.map((key) => ({
            key,
            outcome: "rejected" as const,
            code: "draft_changed",
          })),
        };
      }
      await markTrackedDraftDeleted({
        draftId: draft.id,
        emailAccountId: accountId,
        logger,
      }).catch((error) => {
        logger.error("Failed to update tracking after deleting draft", {
          error,
        });
      });
    }
  } catch (error) {
    if (isAuthError(error)) {
      return {
        status: "not_dispatched",
        reason: "blocked_auth",
        retryAfterMs: null,
      };
    }
    return metadataResult(
      accountId,
      operation,
      targets.map((target) => failedTargetOutcome(target, error)),
      [],
    );
  }
  // A draft that was already sent elsewhere is observed as the sent message.
  const observations = await Promise.all(
    targets.map((target) =>
      observeMessageAfterDiscard(provider, accountId, target),
    ),
  );
  return metadataResult(
    accountId,
    operation,
    targets.map((key) => ({ key, outcome: "applied" as const, code: null })),
    observations,
  );
}

async function draftReferenceById(provider: EmailProvider, draftId: string) {
  const message = await provider.getDraft(draftId);
  return message ? provider.getDraftReferenceForMessage(message.id) : null;
}

async function observeMessageAfterDiscard(
  provider: EmailProvider,
  accountId: string,
  target: TargetOutcome["key"],
): Promise<ProviderChange> {
  try {
    const message = await provider.getMessage(target.messageId);
    return (
      parsedMessagePatch(accountId, provider.name, message) ??
      discardedDraftObservation(target)
    );
  } catch {
    return discardedDraftObservation(target);
  }
}

function discardedDraftObservation(
  target: TargetOutcome["key"],
): ProviderChange {
  return { kind: "message_deleted", key: target, evidence: "discard_draft" };
}

async function observeAppliedMetadata(
  provider: EmailProvider,
  accountId: string,
  operation: PreparedMetadataOperation,
): Promise<ExecutionResult> {
  const targets: TargetOutcome[] = [];
  const observations: ProviderChange[] = [];
  for (const batch of chunk(
    operation.intent.targets,
    METADATA_OBSERVATION_BATCH_SIZE,
  )) {
    const messages = await readMessagesForObservation(
      provider,
      batch.map((target) => target.messageId),
    );
    const messagesById = new Map(
      messages.map((message) => [message.id, message]),
    );
    for (const target of batch) {
      const message = messagesById.get(target.messageId);
      if (message) {
        const patch = parsedMessagePatch(accountId, provider.name, message);
        if (patch) observations.push(patch);
        if (!metadataChangeSatisfied(message, operation.intent.change)) {
          targets.push({
            key: target,
            outcome: "uncertain",
            code: "not_applied",
          });
          continue;
        }
      }
      targets.push({ key: target, outcome: "applied", code: null });
    }
  }
  return metadataResult(accountId, operation, targets, observations);
}

// One failed read rejects a whole provider batch, so retry individually to
// keep the other messages observable. Unreadable messages stay unobserved;
// the mutation already applied and catch-up can fill them in.
async function readMessagesForObservation(
  provider: EmailProvider,
  messageIds: string[],
) {
  try {
    return await provider.getMessagesBatch(messageIds);
  } catch (error) {
    logger.warn("Batched read failed after applying mail operation", {
      error,
    });
    const messages = await Promise.all(
      messageIds.map((messageId) =>
        provider.getMessage(messageId).catch(() => null),
      ),
    );
    return messages.filter((message) => message !== null);
  }
}

async function inspectMetadataOperation(
  provider: EmailProvider,
  accountId: string,
  operation: PreparedMetadataOperation,
) {
  const targets: TargetOutcome[] = [];
  const observations: ProviderChange[] = [];
  for (const target of operation.intent.targets) {
    try {
      const message = await provider.getMessage(target.messageId);
      const patch = parsedMessagePatch(accountId, provider.name, message);
      if (patch) observations.push(patch);
      const satisfied = metadataChangeSatisfied(
        message,
        operation.intent.change,
      );
      targets.push({
        key: target,
        outcome: satisfied ? "applied" : "uncertain",
        code: satisfied ? null : "not_applied",
      });
    } catch (error) {
      targets.push(failedTargetOutcome(target, error));
    }
  }
  return metadataResult(accountId, operation, targets, observations);
}

async function metadataResult(
  accountId: string,
  operation: PreparedMetadataOperation,
  targets: TargetOutcome[],
  observations: ProviderChange[],
) {
  const applied = targets.some((target) => target.outcome === "applied");
  const rejected = targets.every((target) => target.outcome === "rejected");
  if (rejected && !applied) {
    return {
      status: "rejected" as const,
      code: targets[0]?.code ?? "provider_error",
      targets,
    };
  }
  if (!applied) {
    return {
      status: "uncertain" as const,
      receiptId: operation.key.operationId,
    };
  }
  if (operation.intent.change.kind === "archive") {
    const messageIds = targets
      .filter((target) => target.outcome === "applied")
      .map((target) => target.key.messageId);
    try {
      await prisma.emailMessage.updateMany({
        where: {
          emailAccountId: accountId,
          messageId: { in: messageIds },
        },
        data: { inbox: false },
      });
    } catch (error) {
      // A stats write failure must not retry an already applied provider move.
      logger.error("Failed to update archived EmailMessage records", {
        emailAccountId: accountId,
        error,
      });
    }
  }
  return {
    status: "confirmed" as const,
    receiptId: operation.key.operationId,
    observations,
    targets,
  };
}

function failedTargetOutcome(
  target: TargetOutcome["key"],
  error: unknown,
): TargetOutcome {
  const notFound = /not.?found|404/i.test(errorMessage(error));
  return {
    key: target,
    outcome: notFound ? "rejected" : "uncertain",
    code: notFound ? "not_found" : "provider_error",
  };
}

function isAuthError(error: unknown) {
  return /auth|unauthorized|401/i.test(errorMessage(error));
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "provider_error";
}

async function applyChange(
  provider: EmailProvider,
  change: {
    kind: string;
    read?: boolean;
    starred?: boolean;
    spam?: boolean;
    folderId?: string;
    membership?: "label" | "category";
    id?: string;
    present?: boolean;
  },
  messageIds: string[],
) {
  switch (change.kind) {
    case "archive":
      await provider.archiveMessages(messageIds);
      return;
    case "unarchive":
      await provider.unarchiveMessages(messageIds);
      return;
    case "set_read":
      await provider.markMessagesReadState(messageIds, Boolean(change.read));
      return;
    case "set_starred":
      await provider.markMessagesStarredState(
        messageIds,
        Boolean(change.starred),
      );
      return;
    case "trash":
      await provider.trashMessages(messageIds);
      return;
    case "restore_from_trash":
      await provider.untrashMessages(messageIds);
      return;
    case "set_spam": {
      for (const messageId of messageIds) {
        const message = await provider.getMessage(messageId);
        if (change.spam) {
          await provider.markSpam(message.threadId);
        } else {
          await provider.markNotSpam(message.threadId);
        }
      }
      return;
    }
    case "move": {
      if (!change.folderId) return;
      const movedThreadIds = new Set<string>();
      for (const messageId of messageIds) {
        const message = await provider.getMessage(messageId);
        if (movedThreadIds.has(message.threadId)) continue;
        movedThreadIds.add(message.threadId);
        await provider.moveThreadToFolder(
          message.threadId,
          message.headers.to || "",
          change.folderId,
        );
      }
      return;
    }
    case "set_membership": {
      if (!change.id) return;
      for (const messageId of messageIds) {
        const message = await provider.getMessage(messageId);
        if (change.present) {
          await provider.labelMessage({
            messageId,
            labelId: change.id,
            labelName: null,
          });
        } else {
          await provider.removeThreadLabel(message.threadId, change.id);
        }
      }
      return;
    }
    case "snooze": {
      await provider.archiveMessages(messageIds);
      return;
    }
    default:
      throw new Error(`unsupported:${change.kind}`);
  }
}

type SnoozeChange = Extract<MetadataChange, { kind: "snooze" }>;

async function executeSnooze(
  provider: EmailProvider,
  accountId: string,
  operation: PreparedMetadataOperation,
  change: SnoozeChange,
) {
  const result = await withSnoozeMutationLease(accountId, () =>
    executeSnoozeWithLease(provider, accountId, operation, change),
  );
  return result ?? snoozeUnavailable();
}

async function executeSnoozeWithLease(
  provider: EmailProvider,
  accountId: string,
  operation: PreparedMetadataOperation,
  change: SnoozeChange,
) {
  // An older desktop app's engine drops the mode; its Someday still arrives
  // with Someday's far-future time, so that alone marks it.
  const mode =
    change.mode === undefined && change.untilMs >= SOMEDAY_UNTIL_MS
      ? SnoozeMode.SOMEDAY
      : toSnoozeMode(change.mode);
  // Someday snoozes have no wake-up; their far-future local time never expires.
  const untilMs =
    mode === SnoozeMode.SOMEDAY ? Number.POSITIVE_INFINITY : change.untilMs;
  const scheduledFor =
    mode === SnoozeMode.SOMEDAY ? null : new Date(change.untilMs);
  const firstTarget = operation.intent.targets[0];
  if (
    !firstTarget ||
    (scheduledFor && !Number.isFinite(scheduledFor.getTime()))
  ) {
    return {
      status: "rejected" as const,
      code: "snooze_failed",
      targets: [],
    };
  }
  const clientMutationPayloadHash = createHash("sha256")
    .update(
      JSON.stringify({
        untilMs: change.untilMs,
        // Older receipts were hashed without a mode, so regardless leaves it out.
        ...(mode !== SnoozeMode.REGARDLESS && { mode }),
        messageIds: operation.intent.targets
          .map(({ messageId }) => messageId)
          .sort(),
      }),
    )
    .digest("hex");
  const mutation = {
    clientMutationId: operation.key.operationId,
    clientMutationPayloadHash,
    emailAccountId: accountId,
    scheduledFor,
    mode,
  };
  const invalidConversation = {
    status: "rejected" as const,
    code: "snooze_failed",
    targets: [],
  };
  const missingTarget = {
    status: "rejected" as const,
    code: "not_found",
    targets: [],
  };
  const requestedIds = new Set(
    operation.intent.targets.map(({ messageId }) => messageId),
  );
  const messageIds = [...requestedIds];

  let threadId: string;
  let byId: Map<string, ParsedMessage>;
  try {
    const messages =
      messageIds.length === 1
        ? [await provider.getMessage(firstTarget.messageId)]
        : await provider.getMessagesBatch(messageIds);
    byId = new Map(messages.map((message) => [message.id, message]));
    const omitted = operation.intent.targets.filter(
      ({ messageId }) => !byId.has(messageId),
    );
    if (omitted.length) {
      const reads = await readSnoozeRecoveryTargets(provider, omitted);
      if (reads.status === "unavailable") {
        return reconcileSnooze(
          provider,
          operation,
          mutation,
          snoozeProviderUnavailable(reads.error),
        );
      }
      for (const { message } of reads.messages)
        if (message) byId.set(message.id, message);
    }
    const first = byId.get(firstTarget.messageId);
    if (!first || messageIds.some((id) => !byId.has(id))) {
      return reconcileSnooze(provider, operation, mutation, missingTarget);
    }
    threadId = first.threadId;
    // The scheduler tracks one conversation per snooze, including older receipts
    // that predate target fingerprints.
    if (
      !threadId ||
      messageIds.some((id) => byId.get(id)?.threadId !== threadId)
    ) {
      return reconcileSnooze(
        provider,
        operation,
        mutation,
        invalidConversation,
      );
    }
  } catch (error) {
    const failure =
      failedTargetOutcome(firstTarget, error).code === "not_found"
        ? missingTarget
        : snoozeProviderUnavailable(error);
    return reconcileSnooze(provider, operation, mutation, failure);
  }
  const snoozeMutation = { ...mutation, threadId };
  const prepared = await prepareSnoozedThread(snoozeMutation).catch((error) => {
    if (error instanceof SafeError && error.statusCode === 409) return null;
    throw error;
  });
  if (!prepared) {
    return reconcileSnooze(provider, operation, mutation, invalidConversation);
  }
  if (prepared.created && untilMs <= Date.now()) {
    await cancelPreparedSnooze(accountId, operation.key.operationId);
    return {
      status: "rejected" as const,
      code: "snooze_expired",
      targets: [],
    };
  }
  if (prepared.snoozedThread.status === "CANCELLED") {
    return resumeCancelledSnooze(provider, prepared.snoozedThread);
  }
  if (prepared.snoozedThread.status !== "PREPARING") {
    return confirmedSnooze(operation, prepared.snoozedThread);
  }
  if (untilMs <= Date.now()) {
    return reconcileSnooze(
      provider,
      operation,
      mutation,
      { status: "rejected", code: "snooze_expired", targets: [] },
      prepared.snoozedThread,
    );
  }

  const receipt = prepared.snoozedThread;
  if (
    receipt.pendingArchiveMessageId ||
    receipt.pendingRollbackMessageIds?.length
  ) {
    return reconcileSnooze(
      provider,
      operation,
      mutation,
      snoozeUnavailable(),
      receipt,
    );
  }
  const competingRollback = await snoozeRollbackConflict(
    provider,
    accountId,
    threadId,
    operation,
  );
  if (competingRollback) return competingRollback;
  let folders: SnoozeFolderIds | undefined;
  if (receipt.archiveFolderId && receipt.inboxFolderId) {
    folders = {
      archiveFolderId: receipt.archiveFolderId,
      inboxFolderId: receipt.inboxFolderId,
    };
  } else if (provider.getSnoozeFolderIds) {
    try {
      const resolved = await provider.getSnoozeFolderIds();
      if (!resolved) return snoozeUnavailable();
      folders = resolved;
    } catch (error) {
      return snoozeProviderUnavailable(error);
    }
  }
  const locations = new Map(
    [...byId].map(([id, message]) => [
      id,
      snoozeMessageLocation(message, folders),
    ]),
  );
  if (messageIds.some((id) => locations.get(id) === "unknown"))
    return snoozeUnavailable();
  const claim = await claimSnoozePreparation(receipt, {
    clientMutationPayloadHash,
    folders,
  });
  if (!claim) return snoozePreparationUnavailable(receipt);

  let archiveUncertain = false;
  let activated: SnoozedThread | undefined;
  let expired = false;
  const restoreIds = new Set(receipt.restoreMessageIds);
  try {
    const targets: TargetOutcome[] = [];
    const observations: ProviderChange[] = [];
    for (const target of operation.intent.targets) {
      const { messageId } = target;
      const location = locations.get(messageId);
      if (location === "other") {
        targets.push({ key: target, outcome: "rejected", code: "not_applied" });
        continue;
      }
      let archivedMessage = byId.get(messageId);
      if (location === "inbox") {
        if (untilMs <= Date.now()) {
          expired = true;
          break;
        }
        const writeRestoreIds = new Set(restoreIds).add(messageId);
        if (
          !(await updateSnoozeArchiveWrite({
            id: receipt.id,
            claim,
            previousMessageId: null,
            messageId,
            restoreMessageIds: [...writeRestoreIds],
          }))
        )
          return snoozeUnavailable();
        archiveUncertain = true;
        let notFound = false;
        expired = untilMs <= Date.now();
        if (!expired) {
          try {
            await provider.archiveMessages([messageId]);
          } catch (error) {
            notFound = failedTargetOutcome(target, error).code === "not_found";
            // A transport failure can arrive before the provider commits the write.
            if (!notFound)
              return isAuthError(error)
                ? snoozeProviderUnavailable(error)
                : snoozePreparationUnavailable({ archiveClaimedAt: claim });
          }
        }
        if (
          !(await updateSnoozeArchiveWrite({
            id: receipt.id,
            claim,
            previousMessageId: messageId,
            messageId: null,
            ...((expired || notFound) && {
              restoreMessageIds: [...restoreIds],
            }),
          }))
        )
          return snoozeUnavailable();
        archiveUncertain = false;
        if (expired) break;
        if (notFound) {
          targets.push({ key: target, outcome: "rejected", code: "not_found" });
          continue;
        }
        restoreIds.add(messageId);
        // Catch-up can fill the observation if this read fails after the write.
        archivedMessage = await provider
          .getMessage(messageId)
          .catch(() => undefined);
        if (untilMs <= Date.now()) {
          expired = true;
          break;
        }
        if (
          archivedMessage &&
          snoozeMessageLocation(archivedMessage, folders) !== "archive"
        )
          return snoozeUnavailable();
      }
      if (archivedMessage) {
        const patch = parsedMessagePatch(
          accountId,
          provider.name,
          archivedMessage,
        );
        if (patch) observations.push(patch);
      }
      targets.push({
        key: target,
        outcome: "applied" as const,
        code: null,
      });
    }
    if (!expired && untilMs > Date.now()) {
      if (!targets.some(({ outcome }) => outcome === "applied")) {
        await cancelPreparedSnooze(
          accountId,
          operation.key.operationId,
          undefined,
          claim,
        );
        return { status: "rejected" as const, code: "snooze_failed", targets };
      }
      const activation = await activatePreparedSnoozedThread(
        snoozeMutation,
        claim,
        targets,
      );
      if (!activation) return snoozeUnavailable();
      activated = activation;
      if (activated.status !== "CANCELLED") {
        return {
          status: "confirmed" as const,
          receiptId: operation.key.operationId,
          observations,
          targets,
        };
      }
    }
  } finally {
    if (!archiveUncertain) await releaseSnoozePreparation(receipt.id, claim);
  }
  if (!activated)
    return reconcileSnooze(provider, operation, mutation, {
      status: "rejected",
      code: "snooze_expired",
      targets: [],
    });
  return resumeCancelledSnooze(provider, {
    ...activated,
    archiveClaimedAt: null,
  });
}

async function executeSend(
  provider: EmailProvider,
  accountId: string,
  operation: PreparedOperation,
) {
  if (operation.intent.kind !== "send") {
    return { status: "rejected" as const, code: "unsupported", targets: [] };
  }
  if (operation.intent.sendAtMs !== undefined) {
    return driveHeldSend(provider, accountId, operation);
  }
  const outcome = await executeDurableEmailSend({
    logger,
    emailAccountId: accountId,
    getEmailProvider: async () => provider,
    provider: provider.name,
    input: {
      mutationId: sendMutationId(operation.key.operationId),
      queuedAt: operation.intent.queuedAtMs,
      ...sendRequest(operation.intent),
    },
  });
  return mapSendOutcome(
    operation.key.operationId,
    outcome,
    await observeSentMessage(provider, accountId, sentMessageIdFrom(outcome)),
  );
}

async function inspectSend(
  provider: EmailProvider,
  accountId: string,
  operation: PreparedOperation,
) {
  if (
    operation.intent.kind === "send" &&
    operation.intent.sendAtMs !== undefined
  ) {
    return driveHeldSend(provider, accountId, operation);
  }
  return inspectSendOperation(provider, accountId, operation);
}

/**
 * Sends the server holds for their undo window. Execute and inspect both land
 * here: the first call holds the email, and any call after its window sends
 * it, so a client that stays around doesn't wait on the cron.
 */
async function driveHeldSend(
  provider: EmailProvider,
  accountId: string,
  operation: PreparedOperation,
): Promise<ExecutionResult> {
  const { intent } = operation;
  if (intent.kind !== "send" || intent.sendAtMs === undefined) {
    return { status: "rejected", code: "unsupported", targets: [] };
  }
  const mutationId = sendMutationId(operation.key.operationId);
  let row = await findScheduledEmail(accountId, mutationId);
  if (!row) {
    const held = await holdEngineSend(accountId, mutationId, {
      ...intent,
      sendAtMs: intent.sendAtMs,
    });
    if (held.status === "rejected") return held;
    row = held.row;
  }
  if (!row.heldForUndo) {
    return { status: "rejected", code: "invalid", targets: [] };
  }
  const current = await releaseHeldEmail(row, logger);
  return heldSendResult(provider, accountId, operation, current);
}

async function holdEngineSend(
  accountId: string,
  mutationId: string,
  intent: SendIntent & { sendAtMs: number },
): Promise<
  | { status: "held"; row: ScheduledEmail }
  | Extract<ExecutionResult, { status: "rejected" }>
> {
  if (intent.queuedAtMs < Date.now() - MAIL_MUTATION_RETRY_WINDOW_MS) {
    return {
      status: "rejected",
      code: "Queued email is too old to send safely",
      targets: [],
    };
  }
  // A send with files goes out from the mailbox draft that holds them, so the
  // hold keeps only that draft's id.
  const input = scheduleEmailBody.safeParse({
    clientMutationId: mutationId,
    ...sendRequest(intent),
    sendAt: null,
    remindAt: null,
  });
  if (!input.success) {
    return { status: "rejected", code: "invalid", targets: [] };
  }
  const row = await holdEmailForUndo({
    emailAccountId: accountId,
    input: input.data,
    sendAt: new Date(intent.sendAtMs),
    logger,
  });
  return { status: "held", row };
}

async function heldSendResult(
  provider: EmailProvider,
  accountId: string,
  operation: PreparedOperation,
  row: ScheduledEmail,
): Promise<ExecutionResult> {
  const receiptId = sendMutationId(operation.key.operationId);
  switch (row.status) {
    case "PENDING":
    case "PROCESSING":
      return {
        status: "accepted",
        receiptId,
        retryAfterMs: Math.max(
          row.sendAt.getTime() - Date.now(),
          HELD_SEND_POLL_MS,
        ),
      };
    case "SENT":
      return inspectSendOperation(provider, accountId, operation);
    case "CANCELLED":
      return { status: "rejected", code: "cancelled", targets: [] };
    case "FAILED":
      return {
        status: "rejected",
        code: row.error ?? "send_failed",
        targets: [],
      };
    case "UNCERTAIN":
      return { status: "uncertain", receiptId };
    case "BLOCKED_AUTH":
      return {
        status: "not_dispatched",
        reason: "blocked_auth",
        retryAfterMs: BLOCKED_HELD_SEND_RETRY_MS,
      };
  }
}

export async function cancelHeldEngineSend(
  accountId: string,
  operationId: string,
) {
  return cancelHeldEmail(accountId, sendMutationId(operationId));
}

async function inspectSendOperation(
  provider: EmailProvider,
  accountId: string,
  operation: PreparedOperation,
) {
  const mutationId = sendMutationId(operation.key.operationId);
  const found = await prisma.emailSendOperation.findUnique({
    where: {
      emailAccountId_clientMutationId: {
        emailAccountId: accountId,
        clientMutationId: mutationId,
      },
    },
  });
  if (!found) {
    return { status: "uncertain" as const, receiptId: mutationId };
  }
  if (found.status === EmailSendOperationStatus.SENT) {
    return {
      status: "confirmed" as const,
      receiptId: mutationId,
      ...(await observeSentMessage(
        provider,
        accountId,
        sentMessageIdFromResult(found.result),
      )),
      targets: [],
    };
  }
  if (found.status === EmailSendOperationStatus.UNCERTAIN) {
    return { status: "uncertain" as const, receiptId: mutationId };
  }
  return { status: "uncertain" as const, receiptId: mutationId };
}

function mapSendOutcome(
  operationId: string,
  outcome: Awaited<ReturnType<typeof executeDurableEmailSend>>,
  sent: Awaited<ReturnType<typeof observeSentMessage>>,
) {
  const receiptId = sendMutationId(operationId);
  if (outcome.status === "applied" || outcome.status === "already_applied") {
    return {
      status: "confirmed" as const,
      receiptId,
      ...sent,
      targets: [],
    };
  }
  if (outcome.status === "rejected") {
    return {
      status: "rejected" as const,
      code: outcome.error,
      targets: [],
    };
  }
  if (outcome.status === "blocked_auth") {
    return {
      status: "not_dispatched" as const,
      reason: "blocked_auth" as const,
      retryAfterMs: null,
    };
  }
  if (outcome.status === "retry") {
    return {
      status: "not_dispatched" as const,
      reason: "unavailable" as const,
      retryAfterMs: 1000,
    };
  }
  return { status: "uncertain" as const, receiptId };
}

function sendRequest(intent: SendIntent) {
  return {
    threadId: intent.replyToMessageId ? intent.replyToConversationId : null,
    messageIds: intent.replyToMessageId
      ? [intent.replyToMessageId]
      : [intent.frozenDraftId],
    email: {
      ...(intent.from ? { from: intent.from } : {}),
      to: intent.to.join(", "),
      cc: intent.cc.join(", ") || undefined,
      bcc: intent.bcc.join(", ") || undefined,
      subject: intent.subject,
      messageHtml: `${intent.html}${intent.quotedHtml}`,
      replyToEmail:
        intent.replyToMessageId && intent.replyToConversationId
          ? {
              threadId: intent.replyToConversationId,
              messageId: intent.replyToMessageId,
            }
          : undefined,
      ...(intent.providerDraftId
        ? { providerDraftId: intent.providerDraftId }
        : {}),
      ...(intent.replacesDraftOfSession
        ? { replacesDraftOfSession: intent.replacesDraftOfSession }
        : {}),
    },
  };
}

function sendMutationId(operationId: string) {
  const compact = operationId.toLowerCase().replace(/-/g, "");
  if (compact.length === 32 && [...compact].every(isHexChar)) {
    return `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20, 32)}`;
  }
  const hex = createHash("sha1")
    .update(`mail-engine-send:${operationId}`)
    .digest("hex")
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function isHexChar(value: string) {
  return (value >= "0" && value <= "9") || (value >= "a" && value <= "f");
}

function metadataChangeSatisfied(
  message: ParsedMessage,
  change: MetadataChange,
): boolean {
  const metadata = parsedMessageMetadata(message);
  switch (change.kind) {
    case "archive":
      return !metadata.roles.includes("inbox");
    case "unarchive":
      return metadata.roles.includes("inbox");
    case "set_read":
      return metadata.read === change.read;
    case "set_starred":
      return metadata.starred === change.starred;
    case "trash":
      return metadata.roles.includes("trash");
    case "restore_from_trash":
      return !metadata.roles.includes("trash");
    case "set_spam":
      return change.spam
        ? metadata.roles.includes("spam")
        : !metadata.roles.includes("spam");
    case "move":
      return metadata.folderId === change.folderId;
    case "set_membership": {
      const ids =
        change.membership === "category"
          ? [...metadata.categoryIds, ...metadata.labelIds]
          : metadata.labelIds;
      return change.present
        ? ids.includes(change.id)
        : !ids.includes(change.id);
    }
    case "snooze":
      return !metadata.roles.includes("inbox");
    // A message that can still be read has not been discarded.
    case "discard_draft":
      return false;
  }
}

function confirmedSnooze(
  operation: PreparedMetadataOperation,
  receipt: Pick<SnoozedThread, "targetOutcomes">,
) {
  const saved = targetOutcomesSchema.safeParse(receipt.targetOutcomes);
  return {
    status: "confirmed" as const,
    receiptId: operation.key.operationId,
    observations: [],
    targets: saved.success
      ? saved.data
      : operation.intent.targets.map((target) => ({
          key: target,
          outcome: "applied" as const,
          code: null,
        })),
  };
}

async function reconcileSnooze(
  provider: EmailProvider,
  operation: PreparedMetadataOperation,
  mutation: Omit<Parameters<typeof prepareSnoozedThread>[0], "threadId">,
  failure: ExecutionResult,
  verifiedReceipt?: SnoozedThread,
) {
  const { emailAccountId, clientMutationId } = mutation;
  const existing =
    verifiedReceipt ??
    (await getSnoozedThreadByClientMutationId({
      clientMutationId,
      emailAccountId,
    }));
  if (
    !existing ||
    (!verifiedReceipt &&
      existing.clientMutationPayloadHash !== mutation.clientMutationPayloadHash)
  ) {
    return failure;
  }
  if (
    existing.status === "PENDING" ||
    existing.status === "EXECUTING" ||
    existing.status === "COMPLETED"
  ) {
    return confirmedSnooze(operation, existing);
  }
  if (existing.status === "CANCELLED") {
    return resumeCancelledSnooze(provider, existing);
  }
  if (existing.status !== "PREPARING") return failure;

  const wakeTime = mutation.scheduledFor?.getTime() ?? Number.POSITIVE_INFINITY;
  const claim = await claimSnoozePreparation(existing);
  if (!claim) return snoozePreparationUnavailable(existing);
  try {
    if (!existing.archiveStarted) {
      // A hashless receipt may have archived mail before dispatch was tracked.
      if (
        existing.clientMutationPayloadHash !== null &&
        (wakeTime <= Date.now() || failure.status === "rejected")
      ) {
        await cancelPreparedSnooze(
          emailAccountId,
          clientMutationId,
          undefined,
          claim,
        );
      }
      return failure;
    }

    const targets: TargetOutcome[] = [];
    const archivedMessages: ParsedMessage[] = [];
    const rollbackMessages: ParsedMessage[] = [];
    const recoveringRollback = Boolean(
      existing.pendingRollbackMessageIds?.length,
    );
    let conversationChanged = false;
    let stillInInbox = false;
    const reads = await readSnoozeRecoveryTargets(
      provider,
      operation.intent.targets,
    );
    if (reads.status === "unavailable") {
      if (
        existing.pendingArchiveMessageId ||
        recoveringRollback ||
        wakeTime <= Date.now()
      )
        await restoreObservedSnoozeArchives(
          provider,
          existing,
          reads.messages,
          claim,
        );
      return snoozeProviderUnavailable(reads.error);
    }
    const archiveObservation = snoozeArchiveObservation(
      existing,
      reads.messages,
    );
    if (
      hasPartialSnoozeRollback(existing) ||
      archiveObservation === "waiting"
    ) {
      await restoreObservedSnoozeArchives(
        provider,
        existing,
        reads.messages,
        claim,
      );
      return snoozeUnavailable(30_000);
    }
    const restoreMessageIds =
      archiveObservation === "unobserved"
        ? existing.restoreMessageIds.filter(
            (id) => id !== existing.pendingArchiveMessageId,
          )
        : existing.restoreMessageIds;
    if (existing.pendingArchiveMessageId) {
      if (
        !(await updateSnoozeArchiveWrite({
          id: existing.id,
          claim,
          previousMessageId: existing.pendingArchiveMessageId,
          messageId: null,
          ...(archiveObservation === "unobserved" && { restoreMessageIds }),
        }))
      )
        return snoozeUnavailable();
    }
    const restoreIds = new Set(restoreMessageIds);
    for (const { target, message } of reads.messages) {
      if (!message) {
        targets.push({ key: target, outcome: "rejected", code: "not_found" });
        continue;
      }
      if (restoreIds.has(message.id)) rollbackMessages.push(message);
      const sameThread = message.threadId === existing.threadId;
      conversationChanged ||= !sameThread;
      const location = snoozeMessageLocation(message, existing);
      if (location === "unknown") return snoozeUnavailable();
      stillInInbox ||= location === "inbox";
      const archived = location === "archive";
      if (archived) archivedMessages.push(message);
      const applied = sameThread && archived;
      targets.push({
        key: target,
        outcome: applied ? "applied" : "rejected",
        code: applied ? null : "not_applied",
      });
    }

    if (
      !recoveringRollback &&
      stillInInbox &&
      wakeTime > Date.now() &&
      !conversationChanged
    ) {
      return snoozeUnavailable();
    }
    if (
      !recoveringRollback &&
      !archivedMessages.length &&
      wakeTime > Date.now() &&
      !conversationChanged &&
      failure.status === "not_dispatched"
    ) {
      return failure;
    }

    const stillSnoozed = await getOtherSnoozedThreads(existing, [
      ...archivedMessages,
      ...rollbackMessages,
    ]);
    const canActivate =
      archivedMessages.length > 0 &&
      !recoveringRollback &&
      !conversationChanged &&
      stillSnoozed.size === 0;
    const competingRollback =
      canActivate &&
      wakeTime > Date.now() &&
      (await snoozeRollbackConflict(
        provider,
        emailAccountId,
        existing.threadId,
        operation,
      ));
    const expired = wakeTime <= Date.now();
    if (canActivate && !expired) {
      if (competingRollback) return competingRollback;
      const activated = await activatePreparedSnoozedThread(
        { ...mutation, threadId: existing.threadId },
        claim,
        targets,
      );
      if (activated && activated.status !== "CANCELLED") {
        return {
          status: "confirmed" as const,
          receiptId: operation.key.operationId,
          observations: archivedMessages.flatMap((message) => {
            const patch = parsedMessagePatch(
              emailAccountId,
              provider.name,
              message,
            );
            return patch ? [patch] : [];
          }),
          targets,
        };
      }
      return snoozeUnavailable();
    }

    if (
      !(await restoreSnoozeTargets(
        provider,
        archiveObservation === "unobserved"
          ? reads.messages.filter(
              ({ target }) =>
                target.messageId !== existing.pendingArchiveMessageId,
            )
          : reads.messages,
        stillSnoozed,
        { ...existing, restoreMessageIds },
      ))
    ) {
      return snoozeUnavailable();
    }
    await cancelPreparedSnooze(
      emailAccountId,
      clientMutationId,
      restoreMessageIds,
      claim,
    );
    return {
      status: "rejected" as const,
      code: expired ? "snooze_expired" : "snooze_failed",
      targets: [],
    };
  } finally {
    await releaseSnoozePreparation(existing.id, claim);
  }
}

async function resumeCancelledSnooze(
  provider: EmailProvider,
  receipt: Pick<
    SnoozedThread,
    | "id"
    | "emailAccountId"
    | "restoreMessageIds"
    | "archiveClaimedAt"
    | "pendingArchiveMessageId"
    | "pendingArchiveDispatchedAt"
    | "pendingRollbackMessageIds"
    | "rollbackDispatchedAt"
    | "rollbackArchiveObservedIds"
    | keyof SnoozeFolders
  >,
) {
  if (snoozeArchiveRetryAfterMs(receipt.archiveClaimedAt))
    return snoozePreparationUnavailable(receipt);
  if (receipt.restoreMessageIds.length) {
    const targets = [...new Set(receipt.restoreMessageIds)].map(
      (messageId) => ({
        accountId: receipt.emailAccountId,
        messageId,
      }),
    );
    const reads = await readSnoozeRecoveryTargets(provider, targets);
    if (reads.status === "unavailable") {
      await restoreObservedSnoozeArchives(
        provider,
        receipt,
        reads.messages,
        receipt.archiveClaimedAt ?? null,
      );
      return snoozeProviderUnavailable(reads.error);
    }
    const archiveObservation =
      receipt.pendingArchiveMessageId &&
      receipt.pendingRollbackMessageIds?.includes(
        receipt.pendingArchiveMessageId,
      )
        ? "settled"
        : snoozeArchiveObservation(receipt, reads.messages);
    if (hasPartialSnoozeRollback(receipt) || archiveObservation === "waiting") {
      await restoreObservedSnoozeArchives(
        provider,
        receipt,
        reads.messages,
        receipt.archiveClaimedAt ?? null,
      );
      return snoozeUnavailable(30_000);
    }
    const rollbackMessages = reads.messages.flatMap(({ message }) =>
      message ? [message] : [],
    );
    const stillSnoozed = await getOtherSnoozedThreads(
      receipt,
      rollbackMessages,
    );
    if (
      !(await restoreSnoozeTargets(
        provider,
        archiveObservation === "unobserved"
          ? reads.messages.filter(
              ({ target }) =>
                target.messageId !== receipt.pendingArchiveMessageId,
            )
          : reads.messages,
        stillSnoozed,
        receipt,
      ))
    )
      return snoozeUnavailable();
    const cleared = await prisma.snoozedThread.updateMany({
      where: {
        id: receipt.id,
        status: "CANCELLED",
        archiveClaimedAt: receipt.archiveClaimedAt ?? null,
        pendingArchiveMessageId: receipt.pendingArchiveMessageId ?? null,
        restoreMessageIds: { equals: receipt.restoreMessageIds },
      },
      data: {
        restoreMessageIds: [],
        pendingRollbackMessageIds: [],
        rollbackDispatchedAt: null,
        rollbackArchiveObservedIds: [],
        archiveClaimedAt: null,
        pendingArchiveMessageId: null,
        pendingArchiveDispatchedAt: null,
      },
    });
    if (!cleared.count) return snoozeUnavailable();
  }
  return { status: "rejected" as const, code: "snooze_cancelled", targets: [] };
}

async function readSnoozeRecoveryTargets(
  provider: EmailProvider,
  targets: TargetOutcome["key"][],
) {
  const results = await runWithBoundedConcurrency({
    items: targets,
    concurrency: SNOOZE_RECOVERY_READ_CONCURRENCY,
    async run(target) {
      const startedAtMs = Date.now();
      try {
        return {
          message: await provider.getMessage(target.messageId),
          startedAtMs,
        };
      } catch (error) {
        if (failedTargetOutcome(target, error).code !== "not_found")
          throw error;
        return { message: null, startedAtMs };
      }
    },
  });
  const messages = results.flatMap(({ item: target, result }) =>
    result.status === "fulfilled" ? [{ target, ...result.value }] : [],
  );
  const unavailable = results.find(
    ({ result }) => result.status === "rejected",
  );
  return unavailable?.result.status === "rejected"
    ? {
        status: "unavailable" as const,
        error: unavailable.result.reason,
        messages,
      }
    : { status: "read" as const, messages };
}

function snoozeArchiveObservation(
  receipt: SnoozeFolders &
    Pick<
      SnoozedThread,
      | "pendingArchiveMessageId"
      | "pendingArchiveDispatchedAt"
      | "archiveClaimedAt"
    >,
  reads: SnoozeRecoveryObservation[],
) {
  if (!receipt.pendingArchiveMessageId) return "settled";
  const read = reads.find(
    ({ target }) => target.messageId === receipt.pendingArchiveMessageId,
  );
  // A missing read cannot tell us whether the provider dropped the archive.
  if (!read?.message) return "waiting";
  const location = snoozeMessageLocation(read.message, receipt);
  if (location === "archive") return "settled";
  const dispatchedAt =
    receipt.pendingArchiveDispatchedAt ?? receipt.archiveClaimedAt;
  // The observation window gives a readable message time to reflect the write.
  if (
    location === "unknown" ||
    (dispatchedAt &&
      dispatchedAt.getTime() + SNOOZE_ARCHIVE_OBSERVATION_MS > read.startedAtMs)
  )
    return "waiting";
  return "unobserved";
}

function hasPartialSnoozeRollback(
  receipt: Pick<
    SnoozedThread,
    "restoreMessageIds" | "pendingRollbackMessageIds"
  >,
) {
  const pendingIds = new Set(receipt.pendingRollbackMessageIds);
  return (
    pendingIds.size > 0 &&
    receipt.restoreMessageIds.some((id) => !pendingIds.has(id))
  );
}

async function restoreObservedSnoozeArchives(
  provider: EmailProvider,
  receipt: SnoozeRollbackReceipt &
    Pick<SnoozedThread, "emailAccountId" | "pendingArchiveMessageId">,
  reads: SnoozeRecoveryObservation[],
  archiveClaimedAt: Date | null,
) {
  // A single unacknowledged archive must not hold up rollback of earlier writes.
  const originalInbox = new Set(receipt.restoreMessageIds);
  const pendingIds = new Set(receipt.pendingRollbackMessageIds);
  const observed = reads.flatMap(({ message, startedAtMs }) => {
    if (!message || !originalInbox.has(message.id)) return [];
    const location = snoozeMessageLocation(message, receipt);
    return location === "unknown" ? [] : [{ message, location, startedAtMs }];
  });
  const rollbackStillInFlight = (startedAtMs: number) =>
    snoozeArchiveRetryAfterMs(
      receipt.rollbackDispatchedAt ?? null,
      new Date(startedAtMs),
    ) > 0;
  const observedArchive = new Set(receipt.rollbackArchiveObservedIds);
  const settledInInbox = new Set(
    observed
      .filter(
        ({ message, location, startedAtMs }) =>
          location === "inbox" &&
          (observedArchive.has(message.id) ||
            !rollbackStillInFlight(startedAtMs)),
      )
      .map(({ message }) => message.id),
  );
  const independentlyRestorable = observed
    .filter(({ message, location, startedAtMs }) => {
      if (location !== "archive") return false;
      if (!pendingIds.has(message.id))
        return (
          pendingIds.size > 0 || message.id !== receipt.pendingArchiveMessageId
        );
      return !rollbackStillInFlight(startedAtMs);
    })
    .map(({ message }) => message);
  if ([...pendingIds].some((id) => !settledInInbox.has(id))) {
    const stillSnoozed = await getOtherSnoozedThreads(
      receipt,
      independentlyRestorable,
    );
    const toRestore = independentlyRestorable.filter(
      ({ threadId }) => !stillSnoozed.has(threadId),
    );
    if (toRestore.length) {
      const restoredIds = new Set(toRestore.map(({ id }) => id));
      const remainingPendingIds = [...pendingIds].filter(
        (id) => !restoredIds.has(id),
      );
      const dispatch = await dispatchSnoozeRollback(
        provider,
        receipt,
        toRestore,
        remainingPendingIds,
      );
      if (dispatch)
        await settlePartialSnoozeRollback(
          receipt,
          archiveClaimedAt,
          restoredIds,
          remainingPendingIds,
          dispatch,
        );
      return;
    }
  }
  const candidates = pendingIds.size
    ? pendingIds
    : new Set(independentlyRestorable.map(({ id }) => id));
  if (!candidates.size) return;
  const settledReads = reads.filter(({ target }) =>
    candidates.has(target.messageId),
  );
  const messages = settledReads.flatMap(({ message }) =>
    message ? [message] : [],
  );
  const stillSnoozed = await getOtherSnoozedThreads(receipt, messages);
  if (
    !(await restoreSnoozeTargets(provider, settledReads, stillSnoozed, receipt))
  )
    return;
  await settlePartialSnoozeRollback(receipt, archiveClaimedAt, candidates, []);
}

async function settlePartialSnoozeRollback(
  receipt: SnoozeRollbackReceipt &
    Pick<SnoozedThread, "pendingArchiveMessageId">,
  archiveClaimedAt: Date | null,
  restoredIds: Set<string>,
  remainingPendingIds: string[],
  dispatch?: {
    pendingRollbackMessageIds: string[];
    rollbackDispatchedAt: Date;
  },
) {
  await prisma.snoozedThread.updateMany({
    where: {
      id: receipt.id,
      archiveClaimedAt,
      pendingArchiveMessageId: receipt.pendingArchiveMessageId,
      restoreMessageIds: { equals: receipt.restoreMessageIds },
      ...(dispatch && {
        pendingRollbackMessageIds: {
          equals: dispatch.pendingRollbackMessageIds,
        },
        rollbackDispatchedAt: dispatch.rollbackDispatchedAt,
      }),
    },
    data: {
      restoreMessageIds: receipt.restoreMessageIds.filter(
        (id) => !restoredIds.has(id),
      ),
      pendingRollbackMessageIds: remainingPendingIds,
      rollbackDispatchedAt: remainingPendingIds.length
        ? receipt.rollbackDispatchedAt
        : null,
      rollbackArchiveObservedIds: (
        receipt.rollbackArchiveObservedIds ?? []
      ).filter((id) => remainingPendingIds.includes(id)),
      ...(receipt.pendingArchiveMessageId &&
        restoredIds.has(receipt.pendingArchiveMessageId) && {
          pendingArchiveMessageId: null,
          pendingArchiveDispatchedAt: null,
        }),
    },
  });
}

async function getOtherSnoozedThreads(
  receipt: Pick<SnoozedThread, "id" | "emailAccountId">,
  messages: ParsedMessage[],
) {
  if (!messages.length) return new Set<string>();
  const snoozes = await prisma.snoozedThread.findMany({
    where: {
      emailAccountId: receipt.emailAccountId,
      id: { not: receipt.id },
      threadId: {
        in: [...new Set(messages.map((message) => message.threadId))],
      },
      status: { in: ["PENDING", "EXECUTING"] },
    },
    select: { threadId: true },
  });
  return new Set(snoozes.map((snooze) => snooze.threadId));
}

async function snoozeRollbackConflict(
  provider: EmailProvider,
  accountId: string,
  threadId: string,
  operation: PreparedMetadataOperation,
) {
  try {
    const pending = await getPendingSnoozeRollbackMessageIds(
      accountId,
      operation.key.operationId,
    );
    const blocked =
      operation.intent.targets.some(({ messageId }) =>
        pending.has(messageId),
      ) ||
      (await hasPendingSnoozeRollbackInThread(provider, threadId, pending));
    return blocked ? snoozeUnavailable(30_000) : null;
  } catch (error) {
    return snoozeProviderUnavailable(error);
  }
}

async function restoreSnoozeTargets(
  provider: EmailProvider,
  reads: SnoozeRecoveryObservation[],
  stillSnoozed: Set<string>,
  receipt: SnoozeRollbackReceipt,
) {
  const pendingIds = receipt.pendingRollbackMessageIds ?? [];
  const retryingRollback = pendingIds.length > 0;
  const byId = new Map(reads.map((read) => [read.target.messageId, read]));
  const readPrecedesCutoff = (id: string) =>
    snoozeArchiveRetryAfterMs(
      receipt.rollbackDispatchedAt ?? null,
      new Date(byId.get(id)?.startedAtMs ?? Date.now()),
    ) > 0;
  if (pendingIds.some(readPrecedesCutoff)) {
    const observedArchive = new Set(receipt.rollbackArchiveObservedIds);
    let settled = true;
    for (const id of pendingIds) {
      const message = byId.get(id)?.message;
      const location = message
        ? snoozeMessageLocation(message, receipt)
        : "unknown";
      if (location === "archive") observedArchive.add(id);
      // An Inbox read alone cannot settle a restore that started with a stale Inbox read.
      if (
        location !== "inbox" ||
        (readPrecedesCutoff(id) && !observedArchive.has(id))
      )
        settled = false;
    }
    if (
      !settled &&
      observedArchive.size > receipt.rollbackArchiveObservedIds.length
    ) {
      await prisma.snoozedThread.updateMany({
        where: {
          id: receipt.id,
          pendingRollbackMessageIds: {
            equals: receipt.pendingRollbackMessageIds,
          },
        },
        data: { rollbackArchiveObservedIds: [...observedArchive] },
      });
    }
    return settled;
  }
  const restoreIds = new Set(
    retryingRollback ? pendingIds : receipt.restoreMessageIds,
  );
  if (pendingIds.some((id) => !byId.has(id))) return false;
  const targets = reads.flatMap(({ message }) =>
    message && restoreIds.has(message.id) ? [message] : [],
  );
  if (
    targets.some(
      (message) => snoozeMessageLocation(message, receipt) === "unknown",
    )
  )
    return false;
  // The first restore can compensate for a stale Inbox read. After the retry
  // window, a fresh Inbox read is enough to proceed and only Archive needs a write.
  const toRestore = targets.filter((message) => {
    if (stillSnoozed.has(message.threadId)) return false;
    const location = snoozeMessageLocation(message, receipt);
    return retryingRollback ? location === "archive" : location !== "other";
  });
  if (toRestore.length === 0) return true;
  return Boolean(await dispatchSnoozeRollback(provider, receipt, toRestore));
}

async function dispatchSnoozeRollback(
  provider: EmailProvider,
  receipt: SnoozeRollbackReceipt,
  toRestore: ParsedMessage[],
  retainPendingIds: string[] = [],
) {
  const messageIds = toRestore.map(({ id }) => id);
  const pendingRollbackMessageIds = [...retainPendingIds, ...messageIds];
  const rollbackDispatchedAt = new Date();
  const marked = await prisma.snoozedThread.updateMany({
    where: {
      id: receipt.id,
      status: { in: ["PREPARING", "CANCELLED"] },
      restoreMessageIds: { equals: receipt.restoreMessageIds },
      pendingRollbackMessageIds: {
        equals: receipt.pendingRollbackMessageIds ?? [],
      },
      rollbackDispatchedAt: receipt.rollbackDispatchedAt ?? null,
    },
    data: {
      pendingRollbackMessageIds,
      rollbackDispatchedAt,
      rollbackArchiveObservedIds: [
        ...(receipt.rollbackArchiveObservedIds ?? []).filter((id) =>
          retainPendingIds.includes(id),
        ),
        ...toRestore
          .filter(
            (message) => snoozeMessageLocation(message, receipt) === "archive",
          )
          .map(({ id }) => id),
      ],
    },
  });
  if (!marked.count) return null;
  try {
    await provider.unarchiveMessages(messageIds);
    return { pendingRollbackMessageIds, rollbackDispatchedAt };
  } catch {
    return null;
  }
}

function snoozeMessageLocation(
  message: ParsedMessage,
  folders?: SnoozeFolders,
) {
  if (message.parentFolderType !== undefined) {
    if (message.parentFolderType === "unknown") {
      // The provider can report a message's folder ID even when its system folder lookup fails.
      if (
        !message.parentFolderId ||
        !folders?.archiveFolderId ||
        !folders.inboxFolderId
      )
        return "unknown";
      if (message.parentFolderId === folders.archiveFolderId) return "archive";
      return message.parentFolderId === folders.inboxFolderId
        ? "inbox"
        : "other";
    }
    if (message.parentFolderType === "INBOX") return "inbox";
    return message.parentFolderType === "ARCHIVE" ? "archive" : "other";
  }
  const { roles } = parsedMessageMetadata(message);
  if (
    roles.includes("trash") ||
    roles.includes("spam") ||
    roles.includes("draft")
  )
    return "other";
  return roles.includes("inbox") ? "inbox" : "archive";
}

function snoozePreparationUnavailable(
  receipt: Pick<SnoozedThread, "archiveClaimedAt">,
) {
  return snoozeUnavailable(
    snoozeArchiveRetryAfterMs(receipt.archiveClaimedAt) || 1000,
  );
}

function snoozeUnavailable(retryAfterMs = 1000) {
  return {
    status: "not_dispatched" as const,
    reason: "unavailable" as const,
    retryAfterMs,
  };
}

function snoozeProviderUnavailable(error: unknown) {
  if (isAuthError(error)) {
    return {
      status: "not_dispatched" as const,
      reason: "blocked_auth" as const,
      retryAfterMs: null,
    };
  }
  return snoozeUnavailable();
}

async function cancelPreparedSnooze(
  accountId: string,
  operationId: string,
  restoredMessageIds?: string[],
  archiveClaimedAt?: Date,
) {
  try {
    await cancelSnoozedThreadByClientMutationId({
      clientMutationId: operationId,
      emailAccountId: accountId,
      ...(restoredMessageIds && { restoredMessageIds }),
      ...(archiveClaimedAt && { archiveClaimedAt }),
    });
  } catch {
    // The prepare row is optional once we are already rejecting.
  }
}

// The body rides along so the sent message replaces the device's outgoing
// copy fully rendered, rather than as a header waiting on its body.
async function observeSentMessage(
  provider: EmailProvider,
  accountId: string,
  messageId: string | null,
): Promise<{ observations: ProviderChange[]; bodies: BodyObservation[] }> {
  if (!messageId) return { observations: [], bodies: [] };
  try {
    const message = await provider.getMessage(messageId);
    const patch = parsedMessagePatch(accountId, provider.name, message);
    if (!patch) return { observations: [], bodies: [] };
    const body = parsedMessageBodyObservation(accountId, message);
    return { observations: [patch], bodies: body ? [body] : [] };
  } catch {
    return { observations: [], bodies: [] };
  }
}

function sentMessageIdFrom(
  outcome: Awaited<ReturnType<typeof executeDurableEmailSend>>,
) {
  if (outcome.status !== "applied" && outcome.status !== "already_applied") {
    return null;
  }
  return sentMessageIdFromResult(
    "result" in outcome ? outcome.result : undefined,
  );
}

function sentMessageIdFromResult(result: unknown) {
  if (!result || typeof result !== "object" || !("messageId" in result)) {
    return null;
  }
  return typeof result.messageId === "string" ? result.messageId : null;
}
