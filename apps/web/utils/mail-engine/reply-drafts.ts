import {
  deferredCleanupAction,
  afterSentClearRetry,
  retrySentClear,
  afterUndoSave,
  confirmedClear,
  replyEditRetry,
  invalidateDiscardedSlot,
  keepDraftBackup,
  reconcileUndoSave,
  replySaveConflict,
  afterClearFailure,
  canResumeReplyWriter,
  ownsClearedReply,
} from "@/utils/mail-engine/compose-policy";
import isEqual from "lodash/isEqual";
import type {
  DraftContent,
  DraftSaveResult,
} from "@inboxzero/mail-core/drafts";
import type { MailClient } from "@inboxzero/mail-core/engine";
import type {
  EmailAttachmentMetadata,
  PreparedEmailDraft,
} from "@inboxzero/email-editor/core";
import type { EmailEditorPreservedBlock } from "@inboxzero/email-editor/web";
import { splitRecipientList } from "@/utils/email";
import { fetchWithAccount } from "@/utils/fetch";
import { getActiveMailClient } from "@/utils/mail-engine/active-client";
import type { SendEmailBody } from "@/utils/types/mail";
import { randomUuid } from "@/utils/uuid";

/**
 * A file already on the mailbox draft. Only the reference is stored locally;
 * the mailbox draft holds the bytes.
 */
export type ComposeAttachmentReference = EmailAttachmentMetadata & {
  draftAttachmentId: string;
};

export type ReplyDraftContent = {
  providerDraftId?: string;
  providerDraftCreationUnconfirmed?: boolean;
  /**
   * Mailbox messages this composer saved its draft as. The thread hides them
   * so the open composer is the only place the draft shows.
   */
  providerDraftMessageIds?: string[];
  composeMode?: ReplyDraftMode;
  requestId?: string;
  deliveryPath?: "scheduled" | "outbox";
  values: Omit<SendEmailBody, "attachments" | "messageHtml">;
  draft: PreparedEmailDraft;
  preservedBlocks: EmailEditorPreservedBlock[];
  attachments: ComposeAttachmentReference[];
  sendAt?: string;
  remindAt?: string;
};

export type StoredReplyDraft = {
  emailAccountId: string;
  threadId: string;
  messageId: string;
  revision: number;
  content: ReplyDraftContent | null;
  updatedAt: number;
};

export type ReplyDraftIdentity = Pick<
  StoredReplyDraft,
  "emailAccountId" | "threadId" | "messageId"
>;
export type ReplyDraftMode = "reply" | "forward";
type ReplyDraftScope = Pick<ReplyDraftIdentity, "emailAccountId" | "threadId">;
type UnsavedReplyDraft = {
  identity: ReplyDraftIdentity;
  content: ReplyDraftContent;
  updatedAt: number;
  recoveryRevision?: number | null;
  recoveryClearId?: string;
  writerId: string;
  editId: string;
};
type KeptReplyDraft = UnsavedReplyDraft & {
  /** The engine revision this edit was made on; null when it had none. */
  engineRevision: number | null;
};

type ClearAttempt = { clearId: string; revision: number | undefined };

export class SentDraftCleanupError extends Error {
  readonly recover: () => Promise<boolean>;

  constructor(recover: () => Promise<boolean>) {
    super("Could not discard this draft.");
    this.recover = recover;
  }
}

class DraftSaveError extends Error {}
class UnconfirmedClearError extends Error {}

const EMPTY_DRAFT: DraftContent = {
  to: [],
  cc: [],
  bcc: [],
  subject: "",
  editableHtml: "",
  quotedHtml: "",
};
const drafts = new Map<string, StoredReplyDraft>();
const draftWriters = new WeakMap<
  StoredReplyDraft,
  { writerId: string; inheritedEditId?: string }
>();
const failedSentClears = new WeakSet<StoredReplyDraft>();
// A queued edit or discard owns the empty revision before its write can run.
const claimedClears = new WeakSet<StoredReplyDraft>();
const pendingWrites = new Map<string, Promise<unknown>>();
const engineRevisions = new Map<string, number>();
// Gmail stores every draft save as a new message. Remembering which message a
// draft was first opened from keeps its composer and local draft across saves.
type DraftSession = { originalId: string; copies: Set<string> };
const draftSessions = new Map<string, Map<string, DraftSession>>();
const listeners = new Set<(scope: ReplyDraftScope) => void>();
// Drafts other tabs hold aren't loaded here, but their threads still show as
// drafts in this tab's list.
const otherTabDraftThreads = new Map<string, string>();
const PRESENCE_REQUEST = "reply-draft-presence-request";
const TAB_GONE = "reply-draft-tab-gone";
const TAB_ID = randomUuid();
const accountEpoch = new Map<string, number>();
let nextEpoch = 0;
let globalEpoch = 0;
// The engine runs in this page's worker, so a save still on its way there
// dies with the page. Leaving the page keeps those synchronously in
// localStorage, and the next load saves them.
const SENT_CLEAR_PREFIX = "inbox-zero:sent-clear:";
const UNSAVED_DRAFT_KEY_PREFIX = "inbox-zero:unsaved-reply-draft:";
const unsavedWrites = new Map<string, UnsavedReplyDraft>();
const leaveFlushers = new Set<() => void>();
const channel =
  typeof window !== "undefined" && typeof BroadcastChannel !== "undefined"
    ? new BroadcastChannel("inbox-zero-reply-drafts")
    : null;

function isReplyDraftSessionId(messageId: string) {
  return messageId.endsWith(":reply") || messageId.endsWith(":forward");
}

export function getReplyDraftSessionId(
  messageId: string,
  mode: ReplyDraftMode,
) {
  return `${messageId}:${mode}`;
}

export function rememberReplacedDraftMessage(
  emailAccountId: string,
  previousMessageId: string,
  nextMessageId: string,
) {
  let sessions = draftSessions.get(emailAccountId);
  if (!sessions) {
    sessions = new Map();
    draftSessions.set(emailAccountId, sessions);
  }
  const session = sessions.get(previousMessageId) ?? {
    originalId: previousMessageId,
    copies: new Set([previousMessageId]),
  };
  session.copies.add(nextMessageId);
  sessions.set(previousMessageId, session);
  sessions.set(nextMessageId, session);
}

export function getDraftSessionMessageId(
  emailAccountId: string,
  draftMessageId: string,
) {
  return (
    draftSessions.get(emailAccountId)?.get(draftMessageId)?.originalId ??
    draftMessageId
  );
}

/** Every mailbox message a draft has been saved as while it was open here. */
export function getDraftSessionMessageIds(
  emailAccountId: string,
  draftMessageId: string,
) {
  const session = draftSessions.get(emailAccountId)?.get(draftMessageId);
  return session ? [...session.copies] : [draftMessageId];
}

channel?.addEventListener("message", (event) => {
  const scope = event.data;
  // A tab that opens after others started replies asks them for their drafts.
  if (scope?.type === PRESENCE_REQUEST) {
    announceLocalDrafts();
    return;
  }
  // A closing or reloading tab takes its drafts with it; a reload comes back
  // under a new id and announces them again.
  if (scope?.type === TAB_GONE && typeof scope.tabId === "string") {
    for (const [key, thread] of otherTabDraftThreads) {
      if (!key.startsWith(`${scope.tabId}:`)) continue;
      otherTabDraftThreads.delete(key);
      const separator = thread.indexOf(":");
      const removed = {
        emailAccountId: thread.slice(0, separator),
        threadId: thread.slice(separator + 1),
      };
      for (const listener of listeners) listener(removed);
    }
    return;
  }
  if (
    typeof scope?.emailAccountId !== "string" ||
    typeof scope?.threadId !== "string"
  )
    return;
  if (typeof scope.messageId === "string" && typeof scope.tabId === "string") {
    // Two tabs can hold the same draft; one clearing it mustn't drop the other's.
    const key = `${scope.tabId}:${draftKey(scope)}`;
    if (scope.present === true)
      otherTabDraftThreads.set(
        key,
        `${scope.emailAccountId}:${scope.threadId}`,
      );
    else otherTabDraftThreads.delete(key);
  }
  for (const listener of listeners) listener(scope);
});
channel?.postMessage({ type: PRESENCE_REQUEST });
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", (event) => {
    keepUnsavedReplyDrafts();
    // A page kept in the back/forward cache still holds its drafts.
    if (!event.persisted)
      channel?.postMessage({ type: TAB_GONE, tabId: TAB_ID });
  });
  // Mobile browsers can discard a hidden page without a pagehide.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") keepUnsavedReplyDrafts();
  });
}

/**
 * Runs `flush` as the page is hidden or left, just before unsaved drafts are
 * kept for the next load, so the composer's last keystrokes are among them.
 */
export function flushReplyDraftBeforeLeaving(flush: () => void) {
  leaveFlushers.add(flush);
  return () => {
    leaveFlushers.delete(flush);
  };
}

function announceLocalDrafts() {
  for (const draft of drafts.values()) {
    if (draft.content) notifyReplyDraftChange(draft);
  }
}

export function subscribeToReplyDrafts(
  listener: (scope: ReplyDraftScope) => void,
) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * `accountId:threadId` keys of threads with an unsent reply draft in this tab
 * or another, whether or not a provider save has put it in the mailbox yet.
 * Joined with newlines so the value is stable between changes.
 */
export function getReplyDraftThreadKeys() {
  const keys = new Set(otherTabDraftThreads.values());
  for (const draft of drafts.values()) {
    if (draft.content) keys.add(`${draft.emailAccountId}:${draft.threadId}`);
  }
  return [...keys].sort().join("\n");
}

/**
 * Loads the reply drafts this device already holds, so the list marks their
 * threads before they're opened. Drafts already loaded here win.
 */
export async function hydrateReplyDrafts(emailAccountId: string) {
  const client = getActiveMailClient();
  if (!client) return;
  const epoch = currentEpoch(emailAccountId);
  await Promise.all(
    readKeptReplyDrafts()
      .filter((kept) => kept.identity.emailAccountId === emailAccountId)
      .map(recoverKeptReplyDraft),
  );
  const stored = await client.listDrafts(emailAccountId);
  // A read from a client replaced meanwhile must not win over the new one's.
  if (
    currentEpoch(emailAccountId) !== epoch ||
    getActiveMailClient() !== client
  )
    return;
  const cleanups: Promise<unknown>[] = [];
  for (const { key, draftRevision, content } of stored) {
    const state = parseReplyDraftState(content);
    const threadId =
      content.conversationId ?? state?.content.values.replyToEmail?.threadId;
    // Drafts from before replies and forwards had their own sessions are
    // migrated when their thread opens, not adopted here as a session.
    const messageId = state?.sessionMessageId ?? key.draftId;
    if (!state || !threadId || !isReplyDraftSessionId(messageId)) continue;
    const identity = { emailAccountId, threadId, messageId };
    const cleanup = retrySentDraftCleanup(
      client,
      identity,
      draftRevision,
      state.content.requestId,
    );
    if (cleanup) cleanups.push(cleanup);
    else restoreReplyDraft(identity, draftRevision, state);
  }
  await Promise.all(cleanups);
}

export async function getReplyDraft(identity: ReplyDraftIdentity) {
  const epoch = currentEpoch(identity.emailAccountId);
  await pendingWrites.get(draftKey(identity))?.catch(() => {});
  if (currentEpoch(identity.emailAccountId) !== epoch) return;
  const local = drafts.get(draftKey(identity));
  if (local) return local;
  const kept = readKeptReplyDrafts().find(
    (draft) => draftKey(draft.identity) === draftKey(identity),
  );
  if (kept) await recoverKeptReplyDraft(kept);
  if (currentEpoch(identity.emailAccountId) !== epoch) return;
  const recovered = drafts.get(draftKey(identity));
  if (recovered) return recovered;
  try {
    return await loadEngineReplyDraft(identity);
  } catch {
    return;
  }
}

export async function getReplyDraftForSession(
  identity: ReplyDraftIdentity,
  legacyIdentity?: ReplyDraftIdentity,
  mode?: ReplyDraftMode,
) {
  const current = await getReplyDraft(identity);
  if (current || !legacyIdentity || !mode) return current;
  const legacy = await getReplyDraft(legacyIdentity);
  if (!legacy?.content || getReplyDraftMode(legacy) !== mode) return;
  const legacyContent = legacy.content;
  const epoch = currentEpoch(identity.emailAccountId);
  return enqueueDraftWrite(identity, async () => {
    if (currentEpoch(identity.emailAccountId) !== epoch) return;
    const existing = drafts.get(draftKey(identity));
    if (existing) return existing;
    const migrated = {
      ...identity,
      content: { ...legacyContent, composeMode: mode },
      revision: 1,
      updatedAt: legacy.updatedAt,
    } satisfies StoredReplyDraft;
    drafts.set(draftKey(identity), migrated);
    const persisted = await persistEngineReplyDraft(
      identity,
      migrated.content,
      epoch,
    ).catch(() => false);
    if (currentEpoch(identity.emailAccountId) === epoch) {
      await enqueueDraftWrite(legacyIdentity, async () => {
        if (currentEpoch(identity.emailAccountId) !== epoch) return;
        const currentLegacy = drafts.get(draftKey(legacyIdentity));
        if (currentLegacy && currentLegacy.revision !== legacy.revision) return;
        drafts.set(draftKey(legacyIdentity), {
          ...legacy,
          content: null,
          revision: legacy.revision + 1,
          updatedAt: Date.now(),
        });
        if (persisted === "saved") {
          await clearEngineReplyDraft(
            legacyIdentity,
            legacyContent,
            epoch,
          ).catch(() => {});
        }
      });
    }
    if (currentEpoch(identity.emailAccountId) !== epoch) return;
    notifyReplyDraftChange(identity);
    notifyReplyDraftChange(legacyIdentity);
    return migrated;
  });
}

export function getReplyDraftMode(draft: StoredReplyDraft) {
  if (!draft.content) return;
  if (draft.content.composeMode) return draft.content.composeMode;
  return getComposeMode(draft.content.values.replyToEmail);
}

export async function updateReplyDraftProviderState(
  identity: ReplyDraftIdentity,
  requestId: string,
  draftId?: string,
) {
  const epoch = currentEpoch(identity.emailAccountId);
  return enqueueDraftWrite(identity, async () => {
    assertAccountEpoch(identity.emailAccountId, epoch);
    const current = drafts.get(draftKey(identity));
    if (!current?.content || current.content.requestId !== requestId) {
      throw new Error("This draft changed. Reopen the composer.");
    }
    if (current.content.providerDraftId) return current.content.providerDraftId;
    const nextContent = {
      ...current.content,
      providerDraftId: draftId,
      providerDraftCreationUnconfirmed: !draftId,
    };
    replaceProviderMetadata(current, nextContent);
    await persistEngineReplyDraft(identity, nextContent, epoch).catch(() => {});
    return draftId;
  });
}

/** The mailbox draft was deleted, so the next save starts a new one. */
export async function forgetReplyDraftProvider(
  identity: ReplyDraftIdentity,
  providerDraftId: string,
) {
  const epoch = currentEpoch(identity.emailAccountId);
  await enqueueDraftWrite(identity, async () => {
    if (currentEpoch(identity.emailAccountId) !== epoch) return;
    const current = drafts.get(draftKey(identity));
    if (current?.content?.providerDraftId !== providerDraftId) return;
    const {
      providerDraftId: _draftId,
      providerDraftCreationUnconfirmed: _unconfirmed,
      providerDraftMessageIds: _messageIds,
      ...content
    } = current.content;
    replaceProviderMetadata(current, content);
    await persistEngineReplyDraft(identity, content, epoch).catch(() => {});
  });
}

export async function rememberProviderDraftMessage(
  identity: ReplyDraftIdentity,
  requestId: string,
  messageId: string,
) {
  const epoch = currentEpoch(identity.emailAccountId);
  await enqueueDraftWrite(identity, async () => {
    assertAccountEpoch(identity.emailAccountId, epoch);
    const current = drafts.get(draftKey(identity));
    if (!current?.content || current.content.requestId !== requestId) return;
    const messageIds = current.content.providerDraftMessageIds ?? [];
    if (messageIds.includes(messageId)) return;
    const nextContent = {
      ...current.content,
      providerDraftMessageIds: [...messageIds, messageId].slice(-50),
    };
    replaceProviderMetadata(current, nextContent);
    await persistEngineReplyDraft(identity, nextContent, epoch).catch(() => {});
    if (currentEpoch(identity.emailAccountId) !== epoch) return;
    notifyReplyDraftChange(identity);
  });
}

export async function getReplyDrafts(
  emailAccountId: string,
  threadId: string,
  messageIds?: string[],
) {
  assertAccountEpoch(emailAccountId);
  const sessionIds = new Set(
    (messageIds ?? []).flatMap((messageId) => [
      getReplyDraftSessionId(messageId, "reply"),
      getReplyDraftSessionId(messageId, "forward"),
    ]),
  );
  await Promise.all(
    (messageIds ?? []).map(async (messageId) => {
      const legacyIdentity = { emailAccountId, threadId, messageId };
      for (const mode of ["reply", "forward"] as const) {
        await getReplyDraftForSession(
          {
            ...legacyIdentity,
            messageId: getReplyDraftSessionId(messageId, mode),
          },
          legacyIdentity,
          mode,
        );
      }
    }),
  );
  return [...drafts.values()].filter(
    (draft) =>
      draft.emailAccountId === emailAccountId &&
      draft.threadId === threadId &&
      draft.content !== null &&
      (!messageIds || sessionIds.has(draft.messageId)),
  );
}

type ReplyDraftWriterState = {
  status: "open" | "clearing" | "closed";
  revision:
    | number
    | {
        clearId: string;
        previous: StoredReplyDraft | undefined;
        engineRevision: number | undefined;
      };
  pending: Promise<unknown>;
};

export function createReplyDraftWriter(
  identity: ReplyDraftIdentity,
  initialRevision = 0,
) {
  let state: ReplyDraftWriterState = {
    status: "open",
    revision: initialRevision,
    pending: Promise.resolve(),
  };
  const epoch = currentEpoch(identity.emailAccountId);
  const writerId = randomUuid();
  const key = draftKey(identity);
  const write = (
    content: ReplyDraftContent | null,
    reason: "sent" | "discard" = "discard",
    pendingOperationId?: string,
  ) => {
    const current = drafts.get(key);
    if (
      current?.content === null &&
      current.revision === state.revision &&
      currentEpoch(identity.emailAccountId) === epoch
    )
      claimedClears.add(current);
    const updatedAt = Date.now();
    // Nothing is kept for an account cleared since this writer opened, such as
    // after sign-out; the write itself is refused below.
    const unsaved: UnsavedReplyDraft | undefined =
      content && currentEpoch(identity.emailAccountId) === epoch
        ? {
            identity: pickIdentity(identity),
            ...(typeof state.revision !== "number" &&
              !drafts.has(key) && {
                recoveryRevision: state.revision.engineRevision ?? null,
                recoveryClearId: state.revision.clearId,
              }),
            content,
            updatedAt,
            writerId,
            editId: randomUuid(),
          }
        : undefined;
    if (unsaved) unsavedWrites.set(key, unsaved);
    // Clear immediately even when an offline save blocks the write queue.
    const pendingDiscard = !content
      ? discardWriterBackup(identity, writerId)
      : undefined;
    const previousPending = state.pending;
    const operation = enqueueDraftWrite(identity, async () => {
      await previousPending.catch(() => {});
      assertAccountEpoch(identity.emailAccountId, epoch);
      const anchor = state.revision;
      if (typeof anchor !== "number" && !drafts.has(key)) {
        const client = getActiveMailClient();
        if (!client)
          throw new DraftSaveError("Could not save draft on this device.");
        const ownedRevision = await readOwnedClearRevision(
          client,
          identity,
          anchor.clearId,
        ).catch(() => undefined);
        if (client !== getActiveMailClient() || ownedRevision === undefined)
          throw new DraftSaveError("Could not save draft on this device.");
        assertAccountEpoch(identity.emailAccountId, epoch);
        engineRevisions.set(key, ownedRevision);
      }
      const previous = drafts.get(key);
      if (typeof anchor !== "number") {
        const owner = previous && draftWriters.get(previous);
        if (
          previous &&
          !canResumeReplyWriter(
            isEqual(previous.content, anchor.previous?.content),
            previous.revision === anchor.engineRevision,
            owner?.writerId,
            writerId,
          )
        )
          throw new DraftSaveError("Could not save draft on this device.");
        state = { ...state, revision: previous?.revision ?? 0 };
      }
      if ((previous?.revision ?? 0) !== state.revision) {
        throw new Error(
          "This draft has newer edits. Reopen the composer to load them.",
        );
      }
      // A reopened composer may discard without typing. Only inherit cleanup
      // rights after verifying that the revision it opened is still current.
      const discarded =
        !content && previous ? discardDraftBackup(previous) : undefined;
      const nextContent =
        content && withProviderReferences(content, previous?.content);
      // Flushing the same snapshot mustn't invalidate a composer that just
      // loaded it. Still try to persist it in case the last write failed.
      if (
        !nextContent ||
        !previous ||
        !isEqual(previous.content, nextContent)
      ) {
        const revision = (previous?.revision ?? 0) + 1;
        state = { ...state, revision };
        const next = {
          ...identity,
          content: nextContent,
          revision,
          updatedAt,
        };
        drafts.set(key, next);
      }
      if (unsaved) {
        const current = drafts.get(key);
        if (current) recordDraftWriter(current, previous, unsaved);
      }
      const cleared = !content ? drafts.get(key) : undefined;
      // The list marks the thread as a draft from this change, so it
      // mustn't wait on the local save.
      if (Boolean(previous?.content) !== Boolean(content)) {
        notifyReplyDraftChange(identity);
      }
      if (nextContent) {
        const result = await persistEngineReplyDraft(
          identity,
          nextContent,
          epoch,
        ).catch((error) => {
          if (error instanceof DraftSaveError) throw error;
          return "unavailable";
        });
        if (result === "conflict") {
          throw new DraftSaveError("Could not save draft on this device.");
        }
        if (result === "saved" && unsaved) forgetUnsavedReplyDraft(unsaved);
        return;
      }
      const attempt = {
        clearId: randomUuid(),
        revision: engineRevisions.get(key),
      };
      try {
        await clearEngineReplyDraft(
          identity,
          previous?.content,
          epoch,
          discarded,
          attempt,
        );
      } catch (error) {
        if (reason === "sent" && cleared && previous?.content) {
          failedSentClears.add(cleared);
          if (
            currentEpoch(identity.emailAccountId) === epoch &&
            attempt.revision !== undefined
          ) {
            try {
              localStorage.setItem(
                SENT_CLEAR_PREFIX + key,
                JSON.stringify({
                  ...attempt,
                  pendingOperationId,
                  requestId: previous.content.requestId,
                }),
              );
            } catch {}
          }
          throw new SentDraftCleanupError(
            recoveryForClearedDraft(
              cleared,
              previous.content,
              previous.updatedAt,
              attempt,
            ),
          );
        }
        const decision = afterClearFailure(
          drafts.get(key) === cleared,
          currentEpoch(identity.emailAccountId) === epoch,
          error instanceof UnconfirmedClearError,
          reason === "sent",
        );
        const pending = discarded ?? pendingDiscard;
        if (decision === "reload") {
          // Replay the pending edit only if the clear did not move the row.
          if (pending && !unsavedWrites.has(key)) {
            keepUnsavedReplyDraft(key, {
              ...pending,
              content: withProviderReferences(
                pending.content,
                previous?.content,
              ),
              recoveryRevision: engineRevisions.get(key) ?? null,
            });
          }
          state = {
            ...state,
            revision: {
              clearId: attempt.clearId,
              previous,
              engineRevision: engineRevisions.get(key),
            },
          };
          drafts.delete(key);
          engineRevisions.delete(key);
        }
        if (previous && cleared && decision === "restore") {
          const restored = { ...previous, revision: cleared.revision + 1 };
          drafts.set(key, restored);
          const owner = draftWriters.get(previous);
          if (owner) draftWriters.set(restored, owner);
          if (pending && !unsavedWrites.has(key)) {
            unsavedWrites.set(key, pending);
            keepUnsavedReplyDraft(key, pending);
          }
          state = { ...state, revision: restored.revision };
          notifyReplyDraftChange(identity);
        }
        throw new Error("Could not discard this draft.");
      }
      // Recovery checks ownership when Undo arrives. Omitting the callback
      // would let the composer reopen a different reply after a conflict.
      if (cleared && previous?.content) {
        return recoveryForClearedDraft(
          cleared,
          previous.content,
          previous.updatedAt,
        );
      }
    });
    // Only stale local writers and cleared accounts lose backup ownership.
    if (unsaved)
      operation.catch((error) => {
        if (!(error instanceof DraftSaveError))
          forgetUnsavedReplyDraft(unsaved);
      });
    state = { ...state, pending: operation };
    return operation;
  };
  return {
    save(content: ReplyDraftContent) {
      if (state.status !== "open") {
        return Promise.reject(
          new Error(
            "This draft is closed. Reopen the composer before editing.",
          ),
        );
      }
      return write(content);
    },
    clear(reason: "sent" | "discard" = "discard", pendingOperationId?: string) {
      state = {
        status: "clearing",
        revision: state.revision,
        pending: state.pending,
      };
      return write(null, reason, pendingOperationId).then(
        (recover) => {
          state = {
            status: "closed",
            revision: state.revision,
            pending: state.pending,
          };
          return recover;
        },
        async (error) => {
          if (
            typeof state.revision !== "number" &&
            !pendingWrites.has(key) &&
            currentEpoch(identity.emailAccountId) === epoch
          ) {
            await getReplyDraft(identity).catch(() => {});
          }
          state = {
            status: reason === "sent" ? "closed" : "open",
            revision: state.revision,
            pending: state.pending,
          };
          throw error;
        },
      );
    },
  };
}

/**
 * Once a draft reaches the mailbox the mailbox owns it, so deleting it there
 * must not leave the composer reopening this copy. Only a definite "gone"
 * discards it; an unreachable mailbox keeps what the user wrote.
 */
export async function dropReplyDraftDeletedFromMailbox(
  draft: StoredReplyDraft | undefined,
) {
  const providerDraftId = draft?.content?.providerDraftId;
  if (!draft || !providerDraftId) return draft;
  const client = getActiveMailClient();
  const key = draftKey(draft);
  const epoch = currentEpoch(draft.emailAccountId);
  const engineRevision = engineRevisions.get(key);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2000);
  try {
    const response = await fetchWithAccount({
      url: `/api/user/drafts/${encodeURIComponent(providerDraftId)}`,
      emailAccountId: draft.emailAccountId,
      init: { cache: "no-store", signal: controller.signal },
    });
    if (response.status !== 404) return draft;
    const body = (await response.json()) as { code?: string };
    if (body.code !== "DRAFT_NOT_FOUND") return draft;
  } catch {
    return draft;
  } finally {
    clearTimeout(timeout);
  }
  if (!client) {
    await pendingWrites.get(key)?.catch(() => {});
    if (drafts.get(key) !== draft) return getReplyDraft(draft);
    if (client !== getActiveMailClient()) return draft;
    if (currentEpoch(draft.emailAccountId) !== epoch) return draft;
    await createReplyDraftWriter(draft, draft.revision)
      .clear()
      .catch(() => {});
    return getReplyDraft(draft);
  }
  const outcome = await enqueueDraftWrite(draft, async () => {
    if (currentEpoch(draft.emailAccountId) !== epoch) return "stale" as const;
    if (drafts.get(key) !== draft) return "reload" as const;
    if (client !== getActiveMailClient()) return "stale" as const;
    if (engineRevision === undefined) return "stale" as const;
    try {
      // A fresh revision read here could authorize clearing another client's edits.
      const cleared = await client.saveDraft({
        key: { accountId: draft.emailAccountId, draftId: engineDraftId(draft) },
        expectedRevision: engineRevision,
        content: EMPTY_DRAFT,
      });
      if (currentEpoch(draft.emailAccountId) !== epoch) return "stale" as const;
      if (drafts.get(key) !== draft) return "reload" as const;
      if (cleared.status === "conflict") {
        drafts.delete(key);
        engineRevisions.delete(key);
        return "reload" as const;
      }
      if (cleared.status !== "saved") return "stale" as const;
      rememberEngineRevision(draft, cleared);
    } catch {
      return "stale" as const;
    }
    discardDraftBackup(draft);
    drafts.set(key, {
      ...draft,
      content: null,
      revision: draft.revision + 1,
      updatedAt: Date.now(),
    });
    notifyReplyDraftChange(draft);
    return "reload" as const;
  });
  if (outcome === "stale") return draft;
  // Hand back whatever the store holds now so the composer writes at its
  // revision instead of restarting from zero and rejecting its own saves.
  return getReplyDraft(draft);
}

export function clearLocalReplyDrafts(emailAccountId?: string) {
  if (!emailAccountId) {
    globalEpoch = ++nextEpoch;
    accountEpoch.clear();
    drafts.clear();
    otherTabDraftThreads.clear();
    engineRevisions.clear();
    draftSessions.clear();
    forgetUnsavedReplyDrafts();
    return;
  }
  accountEpoch.set(emailAccountId, ++nextEpoch);
  forgetUnsavedReplyDrafts(emailAccountId);
  for (const [key, draft] of drafts) {
    if (draft.emailAccountId !== emailAccountId) continue;
    drafts.delete(key);
    engineRevisions.delete(key);
  }
  draftSessions.delete(emailAccountId);
  for (const [key, thread] of otherTabDraftThreads) {
    if (thread.startsWith(`${emailAccountId}:`))
      otherTabDraftThreads.delete(key);
  }
}

function draftKey(identity: ReplyDraftIdentity) {
  return JSON.stringify([
    identity.emailAccountId,
    identity.threadId,
    identity.messageId,
  ]);
}

export async function restoreUnsentReplyDraft(input: {
  emailAccountId: string;
  threadId: string;
  messageId: string;
  operationId: string;
  client?: MailClient | null;
}) {
  const client = input.client ?? getActiveMailClient();
  if (!client) {
    throw new Error(
      "Mail is still starting. Try editing this reply again in a moment.",
    );
  }
  const stored = await client.readDraft({
    accountId: input.emailAccountId,
    draftId: input.operationId,
  });
  if (stored.status !== "found") {
    throw new Error(
      "This reply is no longer on this device. Refresh the thread and try again.",
    );
  }
  const identity: ReplyDraftIdentity = {
    emailAccountId: input.emailAccountId,
    threadId: input.threadId,
    messageId: getReplyDraftSessionId(input.messageId, "reply"),
  };
  const current = await getReplyDraft(identity);
  const reply: ReplyDraftContent = {
    composeMode: "reply",
    values: {
      ...(stored.content.from ? { from: stored.content.from } : {}),
      to: stored.content.to.join(", "),
      cc: stored.content.cc.join(", "),
      bcc: stored.content.bcc.join(", "),
      subject: stored.content.subject,
    },
    draft: {
      editableHtml: stored.content.editableHtml,
      mode: "original",
      quotedHtml: stored.content.quotedHtml,
      signatureHtml: "",
    },
    preservedBlocks: [],
    // The mailbox draft still holds the files; these only list them.
    attachments: sentAttachments(stored.content.clientState),
    ...(stored.content.providerDraftId
      ? { providerDraftId: stored.content.providerDraftId }
      : {}),
    ...(stored.content.providerDraftMessageIds
      ? { providerDraftMessageIds: stored.content.providerDraftMessageIds }
      : {}),
  };
  try {
    await createReplyDraftWriter(identity, current?.revision ?? 0).save(reply);
  } catch (error) {
    // Edit reply has already cancelled delivery. Allow the composer to open
    // the exact local edit even when another tab won the conditional write.
    const key = draftKey(identity);
    const pending = unsavedWrites.get(key);
    if (
      !(error instanceof DraftSaveError) ||
      pending?.content !== reply ||
      drafts.get(key)?.content?.values !== reply.values
    )
      throw error;
    keepUnsavedReplyDraft(key, pending);
  }
}

// A lost acknowledgement can leave Undo owning the marked empty revision.
async function readOwnedClearRevision(
  client: MailClient,
  identity: ReplyDraftIdentity,
  clearId: string,
) {
  const stored = await client.readDraft({
    accountId: identity.emailAccountId,
    draftId: engineDraftId(identity),
  });
  if (
    stored.status === "found" &&
    ownsClearedReply(
      isClearedReply(stored.content),
      stored.content.clientState === JSON.stringify({ clearId }),
    )
  )
    return stored.draftRevision;
}

// Keep an in-memory recovery option without leaving a resendable local draft.
// Unlike an edit, a late undo must never retry over another tab's revision.
function recoveryForClearedDraft(
  cleared: StoredReplyDraft,
  content: ReplyDraftContent,
  updatedAt: number,
  failedClear?: ClearAttempt,
) {
  const key = draftKey(cleared);
  const originalRevision =
    failedClear?.revision ?? engineRevisions.get(key) ?? null;
  return () =>
    enqueueDraftWrite(cleared, async () => {
      if (drafts.get(key) !== cleared || claimedClears.has(cleared))
        return false;
      const client = getActiveMailClient();
      let expectedRevision = originalRevision;
      const backup: UnsavedReplyDraft = {
        identity: pickIdentity(cleared),
        content,
        updatedAt,
        writerId: randomUuid(),
        editId: randomUuid(),
        recoveryRevision: expectedRevision,
        recoveryClearId: failedClear?.clearId,
      };
      if (unsavedWrites.has(key)) return false;
      draftWriters.set(cleared, { writerId: backup.writerId });
      unsavedWrites.set(key, backup);
      keepUnsavedReplyDraft(key, backup);
      if (failedClear) {
        const storageKey = SENT_CLEAR_PREFIX + key;
        try {
          const marker = localStorage.getItem(storageKey);
          if (marker && JSON.parse(marker).clearId === failedClear.clearId)
            localStorage.removeItem(storageKey);
        } catch {}
      }
      if (client) {
        const engineKey = {
          accountId: cleared.emailAccountId,
          draftId: engineDraftId(cleared),
        };
        const save = async () =>
          client.saveDraft({
            key: engineKey,
            expectedRevision,
            content: engineDraftContent(cleared, content, updatedAt, {
              recoveryId: backup.editId,
              writerId: backup.writerId,
            }),
          });
        const saveRecovery = async () => {
          const first = await save();
          if (first.status !== "conflict" || !failedClear) return first;
          const owned = await readOwnedClearRevision(
            client,
            cleared,
            failedClear.clearId,
          ).catch(() => null);
          if (owned === null) {
            // A known conflict is not permission to publish the old reply.
            // Let the next lookup reconcile the durable backup.
            if (drafts.get(key) === cleared && !claimedClears.has(cleared)) {
              drafts.delete(key);
              engineRevisions.delete(key);
            }
            return { status: "unverified" as const };
          }
          if (
            owned === undefined ||
            drafts.get(key) !== cleared ||
            claimedClears.has(cleared) ||
            client !== getActiveMailClient()
          )
            return first;
          expectedRevision = owned;
          backup.recoveryRevision = owned;
          return save();
        };
        const saved = await saveRecovery().catch(async (error) => {
          if (error instanceof DraftSaveError) return;
          // A lost response can hide a committed revision from the next discard.
          if (drafts.get(key) !== cleared || client !== getActiveMailClient())
            return;
          const stored = await client
            .readDraft(engineKey)
            .catch(() => undefined);
          if (stored?.status !== "found") return;
          const state = parseReplyDraftState(stored.content);
          const status = reconcileUndoSave(
            isEqual(
              stored.content,
              engineDraftContent(cleared, content, updatedAt, {
                recoveryId: state?.recoveryId,
                writerId: state?.writerId,
              }),
            ),
            state?.recoveryId === backup.editId,
            expectedRevision,
            stored.draftRevision,
          );
          if (status)
            return { status, draftRevision: stored.draftRevision } as const;
        });
        if (saved?.status === "unverified") return false;
        if (saved && saved.status !== "rejected") {
          if (unsavedWrites.get(key) === backup) unsavedWrites.delete(key);
          forgetKeptReplyDraft(cleared, backup.editId);
        }
        const decision = afterUndoSave(
          saved?.status,
          drafts.get(key) === cleared,
          client === getActiveMailClient(),
          claimedClears.has(cleared),
        );
        if (decision === "ignore") return false;
        if (saved?.status === "saved" || saved?.status === "matching")
          engineRevisions.set(key, saved.draftRevision);
        if (decision === "yield") return false;
      }
      const restored = {
        ...cleared,
        revision: cleared.revision + 1,
        content,
        updatedAt,
      };
      drafts.set(key, restored);
      draftWriters.set(restored, { writerId: backup.writerId });
      notifyReplyDraftChange(cleared);
      return true;
    });
}

function currentEpoch(emailAccountId: string) {
  return Math.max(globalEpoch, accountEpoch.get(emailAccountId) ?? 0);
}

function enqueueDraftWrite<T>(
  identity: ReplyDraftIdentity,
  run: () => Promise<T>,
): Promise<T> {
  const identityKey = draftKey(identity);
  const previous = pendingWrites.get(identityKey);
  const operation = (
    previous ? previous.catch(() => {}) : Promise.resolve()
  ).then(run);
  pendingWrites.set(identityKey, operation);
  operation.then(
    () => clearPendingWrite(identityKey, operation),
    () => clearPendingWrite(identityKey, operation),
  );
  return operation;
}

function assertAccountEpoch(emailAccountId: string, expected?: number) {
  const epoch = currentEpoch(emailAccountId);
  if (expected !== undefined && expected !== epoch) {
    throw new Error("This account's local draft storage was cleared.");
  }
}

function clearPendingWrite(identityKey: string, operation: Promise<unknown>) {
  if (pendingWrites.get(identityKey) === operation) {
    pendingWrites.delete(identityKey);
  }
}

function notifyReplyDraftChange(identity: ReplyDraftIdentity) {
  const scope = {
    emailAccountId: identity.emailAccountId,
    threadId: identity.threadId,
  };
  for (const listener of listeners) listener(scope);
  // Only the identity: callers may pass a whole stored draft, whose content
  // other tabs don't need.
  channel?.postMessage({
    ...scope,
    messageId: identity.messageId,
    tabId: TAB_ID,
    present: Boolean(drafts.get(draftKey(identity))?.content),
  });
}

function getComposeMode(
  replyToEmail: SendEmailBody["replyToEmail"],
): ReplyDraftMode {
  return replyToEmail?.headerMessageId ? "reply" : "forward";
}

async function clearEngineReplyDraft(
  identity: ReplyDraftIdentity,
  previous: ReplyDraftContent | null | undefined,
  epoch: number,
  discarded?: UnsavedReplyDraft,
  attempt?: ClearAttempt,
) {
  const client = getActiveMailClient();
  const expectedRevision = engineRevisions.get(draftKey(identity));
  if (currentEpoch(identity.emailAccountId) !== epoch) return;
  if (!client) {
    if (expectedRevision !== undefined) throw new UnconfirmedClearError();
    return;
  }
  const key = {
    accountId: identity.emailAccountId,
    draftId: engineDraftId(identity),
  };
  const empty = {
    ...EMPTY_DRAFT,
    clientState: JSON.stringify({
      clearId: attempt?.clearId ?? randomUuid(),
    }),
  };
  const clear = async (revision: number) => {
    if (attempt) attempt.revision = revision;
    try {
      return await client.saveDraft({
        key,
        expectedRevision: revision,
        content: empty,
      });
    } catch (error) {
      if (!stillActive()) throw new UnconfirmedClearError();
      const stored = await client.readDraft(key).catch(() => undefined);
      if (!stillActive() || stored?.status !== "found")
        throw new UnconfirmedClearError();
      if (stored.draftRevision === revision) throw error;
      if (
        !confirmedClear(
          isEqual(stored.content, empty),
          revision,
          stored.draftRevision,
        )
      ) {
        exposeSurvivingReply();
        throw new UnconfirmedClearError();
      }
      return { status: "saved" as const, draftRevision: stored.draftRevision };
    }
  };
  const stillActive = () =>
    currentEpoch(identity.emailAccountId) === epoch &&
    getActiveMailClient() === client;
  const localKey = draftKey(identity);
  const clearing = drafts.get(localKey);
  const exposeSurvivingReply = () => {
    // Let the next read load the survivor without opening another composer.
    if (
      invalidateDiscardedSlot(
        drafts.get(localKey) === clearing,
        clearing?.content === null,
      )
    ) {
      drafts.delete(localKey);
      engineRevisions.delete(localKey);
    }
  };
  let cleared =
    expectedRevision === undefined ? undefined : await clear(expectedRevision);
  if (!stillActive()) throw new UnconfirmedClearError();
  if (!cleared || cleared.status === "conflict") {
    if (!previous && !discarded) return;
    // Autosave can replace mailbox IDs without changing the reply. Retry
    // only against the exact revision whose compose content we compared.
    const stored = await client.readDraft(key).catch(() => {
      throw new UnconfirmedClearError();
    });
    if (!stillActive()) throw new UnconfirmedClearError();
    if (stored.status !== "found") return;
    if (!previous) {
      // Undo may have committed even though both its response and first
      // read failed. Only the exact write owned by this discard is safe.
      if (!discarded || discarded.recoveryRevision === undefined) return;
      const snapshot = engineDraftContent(
        identity,
        discarded.content,
        discarded.updatedAt,
        { recoveryId: discarded.editId, writerId: discarded.writerId },
      );
      if (
        reconcileUndoSave(
          isEqual(stored.content, snapshot),
          parseReplyDraftState(stored.content)?.recoveryId === discarded.editId,
          discarded.recoveryRevision,
          stored.draftRevision,
        ) !== "saved"
      )
        return exposeSurvivingReply();
    } else {
      const storedReply = comparableReplyDraft(stored.content);
      if (!storedReply) return;
      if (
        !isEqual(
          storedReply,
          comparableReplyDraft(
            engineDraftContent(identity, previous, undefined),
          ),
        )
      )
        return exposeSurvivingReply();
    }
    cleared = await clear(stored.draftRevision);
    if (!stillActive()) throw new UnconfirmedClearError();
    if (cleared.status === "conflict") return exposeSurvivingReply();
  }
  if (cleared.status !== "saved")
    throw new Error("Could not discard this draft.");
  engineRevisions.set(localKey, cleared.draftRevision);
}

function isClearedReply(stored: DraftContent) {
  const { clientState, ...fields } = stored;
  if (!isEqual(fields, EMPTY_DRAFT)) return false;
  if (!clientState) return true;
  try {
    const state = JSON.parse(clientState);
    return (
      typeof state?.clearId === "string" && Object.keys(state).length === 1
    );
  } catch {
    return false;
  }
}

function comparableReplyDraft(stored: DraftContent) {
  const state = parseReplyDraftState(stored);
  if (!state) return;
  const { clientState: _clientState, ...fields } = stored;
  const { sessionMessageId, content } = state;
  // Gmail can rotate message IDs on each save. Only ignore those aliases
  // when both snapshots identify the same confirmed draft and session.
  if (
    !content.requestId ||
    !content.providerDraftId ||
    content.providerDraftId !== stored.providerDraftId ||
    content.providerDraftCreationUnconfirmed
  )
    return { ...fields, sessionMessageId, content };

  const { providerDraftMessageIds: _storedIds, ...draft } = fields;
  const { providerDraftMessageIds: _messageIds, ...reply } = content;
  return { ...draft, sessionMessageId, content: reply };
}

async function persistEngineReplyDraft(
  identity: ReplyDraftIdentity,
  initialContent: ReplyDraftContent,
  epoch: number,
): Promise<"saved" | "conflict" | "unavailable"> {
  let content = initialContent;
  const client = getActiveMailClient();
  if (!client || currentEpoch(identity.emailAccountId) !== epoch)
    return "unavailable";
  const draftId = engineDraftId(identity);
  const current = drafts.get(draftKey(identity));
  const writerId = current && draftWriters.get(current)?.writerId;
  let expectedRevision = engineRevisions.get(draftKey(identity)) ?? null;
  for (let attempt = 0; ; attempt += 1) {
    if (
      currentEpoch(identity.emailAccountId) !== epoch ||
      getActiveMailClient() !== client
    )
      return "unavailable";
    const saved = await client.saveDraft({
      key: { accountId: identity.emailAccountId, draftId },
      expectedRevision,
      content: engineDraftContent(identity, content, current?.updatedAt, {
        writerId,
      }),
    });
    if (
      currentEpoch(identity.emailAccountId) !== epoch ||
      getActiveMailClient() !== client
    )
      return "unavailable";
    if (saved.status !== "conflict") {
      if (
        saved.status === "saved" &&
        content !== initialContent &&
        current &&
        drafts.get(draftKey(identity)) === current
      ) {
        replaceProviderMetadata(current, content);
      }
      rememberEngineRevision(identity, saved);
      return saved.status === "saved" ? "saved" : "unavailable";
    }
    const action = replySaveConflict(
      attempt,
      saved.currentDraftRevision === null,
    );
    if (!current || action === "refuse") return "conflict";
    if (action === "create") {
      expectedRevision = null;
      continue;
    }
    const stored = await client.readDraft({
      accountId: identity.emailAccountId,
      draftId,
    });
    if (stored.status === "missing") {
      expectedRevision = null;
      continue;
    }
    // A freshly opened composer may have no revision for a previously cleared row.
    if (expectedRevision !== null || !isClearedReply(stored.content)) {
      const retry = retryableReplyContent(
        stored.content,
        identity,
        content,
        current.updatedAt,
        writerId,
      );
      if (!retry) return "conflict";
      content = retry;
    }
    expectedRevision = stored.draftRevision;
  }
}

function retryableReplyContent(
  stored: DraftContent,
  identity: ReplyDraftIdentity,
  incoming: ReplyDraftContent,
  updatedAt: number,
  writerId?: string,
  source: "live" | "backup" = "live",
) {
  const state = parseReplyDraftState(stored);
  if (
    !state ||
    (state.sessionMessageId && state.sessionMessageId !== identity.messageId)
  )
    return;
  const sameWriter = !!writerId && writerId === state.writerId;
  const decision = replyEditRetry(
    state.updatedAt,
    updatedAt,
    sameWriter,
    source,
  );
  if (decision === "refuse") return;
  // This writer already applied mailbox additions and removals in queue order.
  return decision === "incoming"
    ? incoming
    : withProviderReferences(incoming, state.content);
}

async function loadEngineReplyDraft(
  identity: ReplyDraftIdentity,
  afterConflict = false,
): Promise<StoredReplyDraft | undefined> {
  const client = getActiveMailClient();
  if (!client) return;
  const epoch = currentEpoch(identity.emailAccountId);
  const stored = await client.readDraft({
    accountId: identity.emailAccountId,
    draftId: engineDraftId(identity),
  });
  if (stored.status !== "found") return;
  // The account may have been cleared, or a composer may have saved, while
  // the read was in flight.
  if (
    currentEpoch(identity.emailAccountId) !== epoch ||
    getActiveMailClient() !== client
  )
    return;
  const state = parseReplyDraftState(stored.content);
  if (!state) return;
  const cleanup =
    !afterConflict &&
    retrySentDraftCleanup(
      client,
      identity,
      stored.draftRevision,
      state.content.requestId,
    );
  if (cleanup) return cleanup;
  return restoreReplyDraft(identity, stored.draftRevision, state);
}

// A failed post-send clear survives a reload without storing a second copy of the email.
function retrySentDraftCleanup(
  client: MailClient,
  identity: ReplyDraftIdentity,
  revision: number,
  requestId?: string,
) {
  const storageKey = SENT_CLEAR_PREFIX + draftKey(identity);
  try {
    const marker = localStorage.getItem(storageKey);
    if (!marker) return;
    const sent = JSON.parse(marker);
    if (
      !retrySentClear(sent.requestId === requestId, sent.revision, revision)
    ) {
      if (sent.revision <= revision) localStorage.removeItem(storageKey);
      return;
    }
    const epoch = currentEpoch(identity.emailAccountId);
    const retry = async () => {
      if (sent.pendingOperationId) {
        const diagnostics = await client.getDiagnostics(
          identity.emailAccountId,
        );
        if (
          epoch !== currentEpoch(identity.emailAccountId) ||
          client !== getActiveMailClient() ||
          localStorage.getItem(storageKey) !== marker
        )
          return;
        const command = diagnostics.commands.find(
          (row) => row.operationId === sent.pendingOperationId,
        );
        const action = deferredCleanupAction(command?.status);
        if (action === "wait") return;
        if (action === "restore") {
          const key = draftKey(identity);
          const local = drafts.get(key);
          if (
            local &&
            failedSentClears.has(local) &&
            !claimedClears.has(local)
          ) {
            drafts.delete(key);
            engineRevisions.delete(key);
          }
          localStorage.removeItem(storageKey);
          return loadEngineReplyDraft(identity, true);
        }
      }
      const result = await client.saveDraft({
        key: {
          accountId: identity.emailAccountId,
          draftId: engineDraftId(identity),
        },
        expectedRevision: revision,
        content: {
          ...EMPTY_DRAFT,
          clientState: JSON.stringify({ clearId: sent.clearId }),
        },
      });
      if (
        epoch !== currentEpoch(identity.emailAccountId) ||
        client !== getActiveMailClient()
      )
        return;
      const action = afterSentClearRetry(result.status);
      if (action === "pending") return;
      const current = localStorage.getItem(storageKey);
      if (current && current !== marker) return;
      if (current === marker) localStorage.removeItem(storageKey);
      if (action === "reload") return loadEngineReplyDraft(identity, true);
    };
    return retry().catch(() => undefined);
  } catch {
    return;
  }
}

function restoreReplyDraft(
  identity: ReplyDraftIdentity,
  revision: number,
  state: NonNullable<ReturnType<typeof parseReplyDraftState>>,
) {
  const current = drafts.get(draftKey(identity));
  if (
    current &&
    (!failedSentClears.has(current) ||
      current.content !== null ||
      claimedClears.has(current) ||
      revision <= (engineRevisions.get(draftKey(identity)) ?? 0))
  )
    return current;
  engineRevisions.set(draftKey(identity), revision);
  const restored: StoredReplyDraft = {
    ...identity,
    content: state.content,
    revision: current ? Math.max(current.revision + 1, revision) : revision,
    updatedAt: state.updatedAt,
  };
  drafts.set(draftKey(identity), restored);
  notifyReplyDraftChange(identity);
  return restored;
}

/** Null for anything that isn't a reply draft: a cleared one or a send's. */
function parseReplyDraftState(stored: DraftContent) {
  if (!stored.clientState) return null;
  try {
    const {
      updatedAt,
      sessionMessageId,
      recoveryId,
      writerId,
      compactDraft,
      ...content
    } = JSON.parse(stored.clientState) as ReplyDraftContent & {
      updatedAt?: number;
      sessionMessageId?: string;
      recoveryId?: string;
      compactDraft?: Pick<PreparedEmailDraft, "signatureHtml" | "mode">;
      writerId?: string;
    };
    if (compactDraft) {
      content.draft = {
        ...compactDraft,
        editableHtml: stored.editableHtml,
        quotedHtml: stored.quotedHtml,
      };
      for (const block of content.preservedBlocks) {
        block.html ??=
          block.kind === "quote"
            ? stored.quotedHtml
            : compactDraft.signatureHtml;
      }
    }
    if (!content.draft || !content.values) return null;
    // Earlier compact snapshots kept the draft object without the HTML.
    content.draft.editableHtml ??= stored.editableHtml;
    content.draft.quotedHtml ??= stored.quotedHtml;
    return {
      content,
      ...(recoveryId ? { recoveryId } : {}),
      ...(writerId ? { writerId } : {}),
      sessionMessageId:
        typeof sessionMessageId === "string" ? sessionMessageId : undefined,
      // Older persisted drafts have no edit time; reading them isn't an edit.
      updatedAt: typeof updatedAt === "number" ? updatedAt : 0,
    };
  } catch {
    return null;
  }
}

function rememberEngineRevision(
  identity: ReplyDraftIdentity,
  result: DraftSaveResult,
) {
  if (result.status === "saved")
    engineRevisions.set(draftKey(identity), result.draftRevision);
}

function engineDraftId(identity: ReplyDraftIdentity) {
  return identity.messageId.slice(0, 128);
}

function sentAttachments(clientState: string | undefined) {
  if (!clientState) return [];
  try {
    const parsed = JSON.parse(clientState) as {
      attachments?: ComposeAttachmentReference[];
    };
    return Array.isArray(parsed.attachments) ? parsed.attachments : [];
  } catch {
    return [];
  }
}

function pickIdentity(identity: ReplyDraftIdentity): ReplyDraftIdentity {
  return {
    emailAccountId: identity.emailAccountId,
    threadId: identity.threadId,
    messageId: identity.messageId,
  };
}

function engineDraftContent(
  identity: ReplyDraftIdentity,
  content: ReplyDraftContent,
  updatedAt: number | undefined,
  owner?: { recoveryId?: string; writerId?: string },
): DraftContent {
  const state = {
    ...owner,
    ...content,
    updatedAt,
    // The engine key can truncate the session ID.
    sessionMessageId: identity.messageId,
  };
  let clientState = JSON.stringify(state);
  if (clientState.length > 1_000_000) {
    // HTML already has dedicated columns. Truncating JSON loses the entire reply.
    const { editableHtml: _body, quotedHtml: _quote, ...draft } = content.draft;
    const preservedBlocks = content.preservedBlocks.map((block) => {
      const html =
        block.kind === "quote" ? content.draft.quotedHtml : draft.signatureHtml;
      return block.html === html ? { ...block, html: undefined } : block;
    });
    // Readers that require a complete draft must not accept a partial body.
    clientState = JSON.stringify({
      ...state,
      draft: undefined,
      compactDraft: draft,
      preservedBlocks,
    });
  }
  if (
    clientState.length > 1_000_000 ||
    content.draft.editableHtml.length > 1_000_000 ||
    content.draft.quotedHtml.length > 1_000_000
  ) {
    throw new DraftSaveError("Could not save draft on this device.");
  }
  return {
    to: splitRecipientList(content.values.to).slice(0, 100),
    cc: splitRecipientList(content.values.cc ?? "").slice(0, 100),
    bcc: splitRecipientList(content.values.bcc ?? "").slice(0, 100),
    subject: content.values.subject,
    editableHtml: content.draft.editableHtml,
    quotedHtml: content.draft.quotedHtml,
    // Lets startup mark the thread as a draft before it's opened.
    conversationId: identity.threadId,
    clientState,
    ...(content.providerDraftId
      ? { providerDraftId: content.providerDraftId }
      : {}),
  };
}

function keepUnsavedReplyDrafts() {
  for (const flush of leaveFlushers) flush();
  for (const [key, unsaved] of unsavedWrites)
    keepUnsavedReplyDraft(key, unsaved);
}

function keepUnsavedReplyDraft(key: string, unsaved: UnsavedReplyDraft) {
  const storageKey = `${UNSAVED_DRAFT_KEY_PREFIX}${key}`;
  // Undo uses the original edit time so a late confirmation cannot
  // displace text typed in another tab while the send was pending.
  const existing = readKeptReplyDraft(storageKey);
  if (
    existing &&
    !keepDraftBackup(
      existing.updatedAt,
      unsaved.updatedAt,
      unsaved.recoveryRevision !== undefined,
      existing.editId === unsaved.editId,
    )
  )
    return;
  const kept: KeptReplyDraft = {
    ...unsaved,
    // The edit may not have reached the writer, which would add these.
    content: withProviderReferences(unsaved.content, drafts.get(key)?.content),
    engineRevision:
      unsaved.recoveryRevision !== undefined
        ? unsaved.recoveryRevision
        : (engineRevisions.get(key) ?? null),
  };
  try {
    localStorage.setItem(storageKey, JSON.stringify(kept));
  } catch {}
}

/**
 * Saves a draft kept from a previous page onto the engine revision it was
 * made on. If the engine has moved on, the kept edit still wins over an older
 * or equally recent one, such as this tab's earlier save that landed after
 * all, but never over a newer edit or a discard.
 */
async function recoverKeptReplyDraft(kept: KeptReplyDraft) {
  const { identity } = kept;
  const epoch = currentEpoch(identity.emailAccountId);
  await enqueueDraftWrite(identity, async () => {
    const client = getActiveMailClient();
    // A draft already open here is what the user is editing now; its next
    // save supersedes the kept copy.
    if (
      !client ||
      currentEpoch(identity.emailAccountId) !== epoch ||
      drafts.has(draftKey(identity))
    )
      return;
    const key = {
      accountId: identity.emailAccountId,
      draftId: engineDraftId(identity),
    };
    let expectedRevision = kept.engineRevision;
    let content = kept.content;
    let saved: DraftSaveResult;
    try {
      for (let attempt = 0; ; attempt += 1) {
        if (
          currentEpoch(identity.emailAccountId) !== epoch ||
          getActiveMailClient() !== client ||
          drafts.has(draftKey(identity))
        )
          return;
        saved = await client.saveDraft({
          key,
          expectedRevision,
          content: engineDraftContent(identity, content, kept.updatedAt, {
            writerId: kept.writerId,
          }),
        });
        if (saved.status !== "conflict") break;
        const action = replySaveConflict(
          attempt,
          saved.currentDraftRevision === null,
        );
        if (action === "refuse") return;
        if (action === "create") {
          expectedRevision = null;
          continue;
        }
        if (attempt > 0) break;
        if (kept.recoveryClearId) {
          const owned = await readOwnedClearRevision(
            client,
            identity,
            kept.recoveryClearId,
          );
          if (owned === undefined) break;
          expectedRevision = owned;
          continue;
        }
        if (kept.recoveryRevision !== undefined) break;
        if (
          currentEpoch(identity.emailAccountId) !== epoch ||
          getActiveMailClient() !== client ||
          drafts.has(draftKey(identity))
        )
          return;
        const current = await client.readDraft(key);
        if (current.status !== "found") {
          expectedRevision = null;
          continue;
        }
        const retry = retryableReplyContent(
          current.content,
          identity,
          content,
          kept.updatedAt,
          kept.writerId,
          "backup",
        );
        if (!retry) break;
        content = retry;
        expectedRevision = current.draftRevision;
      }
    } catch {
      return;
    }
    if (
      currentEpoch(identity.emailAccountId) !== epoch ||
      getActiveMailClient() !== client
    )
      return;
    // A rejected save leaves the copy for a later load to try again.
    if (saved.status !== "saved" && saved.status !== "conflict") return;
    if (unsavedWrites.get(draftKey(identity))?.editId === kept.editId)
      unsavedWrites.delete(draftKey(identity));
    forgetKeptReplyDraft(identity, kept.editId);
    if (saved.status !== "saved") return;
    const restored = restoreReplyDraft(identity, saved.draftRevision, {
      content,
      sessionMessageId: identity.messageId,
      updatedAt: kept.updatedAt,
    });
    if (kept.writerId && restored.content === content)
      draftWriters.set(restored, { writerId: kept.writerId });
  });
}

function readKeptReplyDrafts() {
  const kept: KeptReplyDraft[] = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(UNSAVED_DRAFT_KEY_PREFIX)) continue;
      const draft = readKeptReplyDraft(key);
      if (draft) kept.push(draft);
    }
  } catch {}
  return kept;
}

function readKeptReplyDraft(storageKey: string) {
  try {
    const parsed = JSON.parse(
      localStorage.getItem(storageKey) ?? "null",
    ) as KeptReplyDraft | null;
    if (
      typeof parsed?.identity?.emailAccountId === "string" &&
      typeof parsed.identity.threadId === "string" &&
      typeof parsed.identity.messageId === "string" &&
      typeof parsed.updatedAt === "number" &&
      typeof parsed.editId === "string" &&
      parsed.content?.draft &&
      parsed.content.values &&
      (parsed.engineRevision === null ||
        typeof parsed.engineRevision === "number")
    )
      return parsed;
  } catch {}
}

function replaceProviderMetadata(
  current: StoredReplyDraft,
  content: ReplyDraftContent,
) {
  const next = { ...current, content };
  drafts.set(draftKey(current), next);
  const owner = draftWriters.get(current);
  if (owner) draftWriters.set(next, owner);
}

// A reopened writer can take over before pagehide replaces the old backup.
// Inherit only that exact edit, and only discard it after revision validation.
function recordDraftWriter(
  current: StoredReplyDraft,
  previous: StoredReplyDraft | undefined,
  edit: UnsavedReplyDraft,
) {
  const owner = previous && draftWriters.get(previous);
  if (owner?.writerId === edit.writerId) {
    draftWriters.set(current, owner);
    return;
  }
  const kept =
    owner &&
    readKeptReplyDraft(`${UNSAVED_DRAFT_KEY_PREFIX}${draftKey(current)}`);
  const inheritedEditId =
    kept &&
    kept.writerId === owner?.writerId &&
    kept.updatedAt <= edit.updatedAt
      ? kept.editId
      : owner?.inheritedEditId;
  draftWriters.set(current, { writerId: edit.writerId, inheritedEditId });
}

function discardDraftBackup(draft: StoredReplyDraft) {
  const owner = draftWriters.get(draft);
  if (!owner) return;
  const discarded = discardWriterBackup(draft, owner.writerId);
  if (owner.inheritedEditId) forgetKeptReplyDraft(draft, owner.inheritedEditId);
  return discarded;
}

function discardWriterBackup(identity: ReplyDraftIdentity, writerId: string) {
  const key = draftKey(identity);
  const pending = unsavedWrites.get(key);
  if (pending?.writerId === writerId) unsavedWrites.delete(key);
  // Pagehide may have kept an earlier edit from this same composer.
  const kept = readKeptReplyDraft(`${UNSAVED_DRAFT_KEY_PREFIX}${key}`);
  if (kept?.writerId === writerId) forgetKeptReplyDraft(identity, kept.editId);
  return pending?.writerId === writerId ? pending : undefined;
}

function forgetUnsavedReplyDraft(unsaved: UnsavedReplyDraft) {
  const key = draftKey(unsaved.identity);
  if (unsavedWrites.get(key) === unsaved) unsavedWrites.delete(key);
  const kept = readKeptReplyDraft(`${UNSAVED_DRAFT_KEY_PREFIX}${key}`);
  // A later edit made in the same millisecond keeps its copy.
  if (
    kept &&
    (kept.editId === unsaved.editId || kept.updatedAt < unsaved.updatedAt)
  )
    forgetKeptReplyDraft(unsaved.identity, kept.editId);
}

function forgetKeptReplyDraft(identity: ReplyDraftIdentity, editId: string) {
  const storageKey = `${UNSAVED_DRAFT_KEY_PREFIX}${draftKey(identity)}`;
  if (readKeptReplyDraft(storageKey)?.editId !== editId) return;
  try {
    localStorage.removeItem(storageKey);
  } catch {}
}

function forgetUnsavedReplyDrafts(emailAccountId?: string) {
  for (const [key, unsaved] of unsavedWrites) {
    if (!emailAccountId || unsaved.identity.emailAccountId === emailAccountId)
      unsavedWrites.delete(key);
  }
  try {
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(SENT_CLEAR_PREFIX)) {
        if (
          !emailAccountId ||
          key.startsWith(
            `${SENT_CLEAR_PREFIX}[${JSON.stringify(emailAccountId)},`,
          )
        )
          localStorage.removeItem(key);
        continue;
      }
      if (!key?.startsWith(UNSAVED_DRAFT_KEY_PREFIX)) continue;
      const kept = readKeptReplyDraft(key);
      // Unreadable copies go too; there's nothing left to recover from them.
      if (
        !emailAccountId ||
        !kept ||
        kept.identity.emailAccountId === emailAccountId
      )
        localStorage.removeItem(key);
    }
  } catch {}
}

/**
 * A composer saves only what the user wrote; the mailbox draft it was saved
 * as carries over from the draft's previous content.
 */
function withProviderReferences(
  content: ReplyDraftContent,
  previous: ReplyDraftContent | null | undefined,
): ReplyDraftContent {
  let next = content;
  if (previous && previous.requestId === content.requestId) {
    next = {
      ...content,
      ...(previous.providerDraftId && {
        providerDraftId: previous.providerDraftId,
      }),
      ...(previous.providerDraftCreationUnconfirmed !== undefined && {
        providerDraftCreationUnconfirmed:
          previous.providerDraftCreationUnconfirmed,
      }),
    };
  }
  // The composer doesn't track the mailbox copies of its draft; they belong
  // to the mailbox draft, whichever composer session saves.
  const providerDraftId = next.providerDraftId ?? previous?.providerDraftId;
  if (
    providerDraftId &&
    previous?.providerDraftId === providerDraftId &&
    previous.providerDraftMessageIds
  )
    next = {
      ...next,
      providerDraftMessageIds: previous.providerDraftMessageIds,
    };
  return next;
}
