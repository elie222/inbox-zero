"use client";

import type { I18n } from "@lingui/core";
import { plural, t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useCallback, useEffect, useRef } from "react";
import groupBy from "lodash/groupBy";
import { toast } from "sonner";
import { releaseLatestToastUndo, toastUndo } from "@/components/Toast";
import { getShortcutHint } from "@/lib/shortcuts/registry";
import { randomUuid } from "@/utils/uuid";
import {
  getListThreadEmailAccountId,
  getListThreadKey,
  getListThreadMessageIds,
  type ListThread,
} from "./types";
import { useOptionalMailClient } from "@inboxzero/mail-react/MailEngineProvider";
import {
  type MetadataChange,
  SOMEDAY_UNTIL_MS,
  type SnoozeMode,
} from "@inboxzero/mail-core/commands";
import { submitConversationChanges } from "@/utils/mail-engine/submit-conversations";
import { admissionRejectionCopy } from "@/utils/mail-engine/admission-notice";
import { formatDayAtTime } from "@/utils/date";
import {
  getMutedLabelAction,
  setThreadsMutedAction,
} from "@/utils/actions/mute";

/** Engine changes queued in order; an action is undoable when every step has a compensation. */
type UndoableAction = {
  steps: Array<{
    change: MetadataChange;
    compensation?: MetadataChange;
    /** Leaves out threads the change didn't alter, such as a label they already had. */
    compensates?: (target: ThreadActionTarget) => boolean;
  }>;
  done: (i18n: I18n, count: number) => string;
  /** Called with `failedCount === total` when nothing could be queued. */
  queueFailed: (i18n: I18n, failedCount: number, total: number) => string;
  /** Undo brings the threads back into view, so the reader can return to them. */
  removesFromView: boolean;
  /** Runs once the change is queued for these conversations. */
  onApplied?: (targets: ThreadActionTarget[]) => void;
  /** Runs once undo put these conversations back. */
  onUndone?: (targets: ThreadActionTarget[]) => void;
};

type ThreadSnapshot = {
  emailAccountId: string;
  key: string;
  /** Labels any of the thread's loaded messages carries. */
  labelIds: string[];
  messageIds: string[];
  mutationId: string;
  threadId: string;
};

export type ThreadActionTarget = Omit<ThreadSnapshot, "mutationId">;

type UndoStep = { compensation: MetadataChange; snapshots: ThreadSnapshot[] };

type UndoableBatch = {
  onUndone?: (targets: ThreadActionTarget[]) => void;
  removesFromView: boolean;
  steps: UndoStep[];
  targets: ThreadActionTarget[];
  undone: boolean;
};

export function useThreadActions({
  emailAccountId,
  onRestore,
  readerTarget,
  threads,
}: {
  emailAccountId: string;
  onRestore?: (targets: ThreadActionTarget[]) => void;
  readerTarget?: ThreadActionTarget;
  threads: ListThread[];
}) {
  const lastAction = useRef<UndoableBatch | null>(null);
  const pendingUndoable = useRef<Promise<unknown>>(Promise.resolve());
  const retainedEmailAccountId = useRef(emailAccountId);
  const listTargetsByKey = useRef(new Map<string, ThreadActionTarget>());
  const activeReaderTarget = useRef<ThreadActionTarget | undefined>(undefined);
  const client = useOptionalMailClient();
  const { i18n } = useLingui();
  useEffect(() => {
    if (retainedEmailAccountId.current !== emailAccountId) {
      retainedEmailAccountId.current = emailAccountId;
      listTargetsByKey.current.clear();
      lastAction.current = null;
    }
    activeReaderTarget.current = readerTarget?.messageIds.length
      ? readerTarget
      : undefined;
    for (const thread of threads) {
      const messageIds = [...new Set(getListThreadMessageIds(thread))];
      if (!messageIds.length) continue;
      const key = getListThreadKey(thread);
      listTargetsByKey.current.set(key, {
        emailAccountId: getListThreadEmailAccountId(thread, emailAccountId),
        key,
        labelIds: [
          ...new Set(
            thread.messages.flatMap((message) => message.labelIds ?? []),
          ),
        ],
        messageIds,
        threadId: thread.id,
      });
    }
  }, [emailAccountId, readerTarget, threads]);

  const resolveTargets = useCallback(
    (threadKeys: string[]) =>
      threadKeys
        .map((key) => {
          const listTarget = listTargetsByKey.current.get(key);
          if (listTarget) return listTarget;
          return activeReaderTarget.current?.key === key
            ? activeReaderTarget.current
            : undefined;
        })
        .filter((target): target is ThreadActionTarget => Boolean(target)),
    [],
  );

  const enqueueTargets = useCallback(
    async (
      targets: ReturnType<typeof resolveTargets>,
      change: MetadataChange,
    ) => {
      const snapshots: ThreadSnapshot[] = [];
      const rejectionCodes: string[] = [];
      if (!targets.length || !client) return { snapshots, rejectionCodes };
      for (const [accountId, accountTargets] of Object.entries(
        groupBy(targets, (target) => target.emailAccountId),
      )) {
        const result = await submitConversationChanges({
          accountId,
          change,
          client,
          conversationIds: accountTargets.map((target) => target.threadId),
        });
        rejectionCodes.push(...result.rejectionCodes);
        const commandIds = new Map(
          result.accepted.map((item) => [item.conversationId, item.commandId]),
        );
        for (const target of accountTargets) {
          const mutationId = commandIds.get(target.threadId);
          if (mutationId) snapshots.push({ ...target, mutationId });
        }
      }
      return { snapshots, rejectionCodes };
    },
    [client],
  );

  /** Returns the keys of threads whose steps could not be reversed. */
  const revertSteps = useCallback(
    async (
      steps: UndoStep[],
      // Cancelling drops a whole command, so a partial revert must not.
      { cancelPending }: { cancelPending: boolean },
    ) => {
      const failedKeys = new Set<string>();
      if (!client) {
        for (const step of steps) {
          for (const snapshot of step.snapshots) failedKeys.add(snapshot.key);
        }
        return failedKeys;
      }
      // Later steps were queued against the result of earlier ones, so they
      // are reversed first.
      for (const step of [...steps].reverse()) {
        const groups = Object.values(
          groupBy(step.snapshots, (snapshot) => snapshot.mutationId),
        );
        const results = await Promise.allSettled(
          groups.map(async (snapshots) => {
            const { emailAccountId, mutationId } = snapshots[0];
            if (cancelPending) {
              const cancelled = await client.cancelOperation({
                accountId: emailAccountId,
                operationId: mutationId,
              });
              if (cancelled.status === "cancelled") return;
            }
            const diagnostics = await client.getDiagnostics(emailAccountId);
            const admission = await client.submitConversations({
              accountId: emailAccountId,
              commandId: randomUuid(),
              conversations: snapshots.map((snapshot) => ({
                accountId: emailAccountId,
                conversationId: snapshot.threadId,
              })),
              change: step.compensation,
              observedRevision: diagnostics.revision,
            });
            if (admission.status === "rejected") {
              throw new Error(admission.code);
            }
          }),
        );
        results.forEach((result, index) => {
          if (result.status === "fulfilled") return;
          for (const snapshot of groups[index]) failedKeys.add(snapshot.key);
        });
      }
      return failedKeys;
    },
    [client],
  );

  const undoBatch = useCallback(
    async (batch: UndoableBatch) => {
      if (batch.undone || !client) return [];
      batch.undone = true;
      if (lastAction.current === batch) lastAction.current = null;

      const failedKeys = await revertSteps(batch.steps, {
        cancelPending: true,
      });
      const restored = batch.targets.filter(
        (target) => !failedKeys.has(target.key),
      );
      const total = batch.targets.length;
      const failedCount = total - restored.length;

      if (restored.length) {
        batch.onUndone?.(restored);
        toast.success(
          t(i18n)`${plural(restored.length, {
            one: "Restored",
            other: "Restored # conversations",
          })}`,
        );
        if (batch.removesFromView) onRestore?.(restored);
      }
      if (failedCount) {
        toast.error(
          failedCount === batch.targets.length
            ? t(i18n)`Couldn't restore`
            : t(i18n)`${plural(failedCount, {
                one: `Couldn't restore # of ${total}`,
                other: `Couldn't restore # of ${total}`,
              })}`,
        );
      }
      if (!restored.length) {
        batch.undone = false;
        lastAction.current = batch;
      }
      return restored.map((target) => target.key);
    },
    [client, i18n, onRestore, revertSteps],
  );

  const undo = useCallback(async () => {
    const batch = lastAction.current;
    return batch ? undoBatch(batch) : [];
  }, [undoBatch]);

  const admitUndoable = useCallback(
    async (
      action: UndoableAction,
      threadKeys: string[],
      /** Conversations outside the list, such as every one from a sender. */
      explicitTargets?: ThreadActionTarget[],
    ) => {
      let queued = explicitTargets ?? resolveTargets(threadKeys);
      const steps: UndoStep[] = [];
      const rejectionCodes: string[] = [];
      for (const step of action.steps) {
        if (!queued.length) break;
        const result = await enqueueTargets(queued, step.change).catch(() => ({
          snapshots: [] as ThreadSnapshot[],
          rejectionCodes: [] as string[],
        }));
        rejectionCodes.push(...result.rejectionCodes);
        if (step.compensation) {
          steps.push({
            compensation: step.compensation,
            snapshots: result.snapshots.filter(
              (snapshot) => step.compensates?.(snapshot) ?? true,
            ),
          });
        }
        const queuedKeys = new Set(result.snapshots.map(({ key }) => key));
        queued = queued.filter((target) => queuedKeys.has(target.key));
      }
      // A conversation changes fully or not at all: one that took only some
      // steps has them put back now.
      const queuedKeys = new Set(queued.map(({ key }) => key));
      const partial = steps
        .map((step) => ({
          ...step,
          snapshots: step.snapshots.filter(({ key }) => !queuedKeys.has(key)),
        }))
        .filter((step) => step.snapshots.length);
      if (partial.length) {
        const unreverted = await revertSteps(partial, { cancelPending: false });
        if (unreverted.size) {
          toast.error(
            t(i18n)`Couldn't fully reverse ${plural(unreverted.size, {
              one: "# conversation",
              other: "# conversations",
            })} that only partly changed. Check them and try again.`,
          );
        }
      }

      if (!queued.length) {
        if (threadKeys.length) {
          toast.error(
            enqueueFailureCopy(
              action.queueFailed(i18n, threadKeys.length, threadKeys.length),
              rejectionCodes,
            ),
          );
        }
        return [];
      }

      action.onApplied?.(queued);
      if (action.steps.every((step) => step.compensation)) {
        const batch: UndoableBatch = {
          onUndone: action.onUndone,
          removesFromView: action.removesFromView,
          steps: steps.map((step) => ({
            ...step,
            snapshots: step.snapshots.filter(({ key }) => queuedKeys.has(key)),
          })),
          targets: queued,
          undone: false,
        };
        lastAction.current = batch;
        toastUndo({
          message: action.done(i18n, queued.length),
          shortcut: getShortcutHint("undo"),
          onUndo: () => {
            undoBatch(batch);
          },
        });
      } else {
        // Undo must not reach past this action to the one before it.
        lastAction.current = null;
        releaseLatestToastUndo();
        toast.success(action.done(i18n, queued.length));
      }
      const failedCount = threadKeys.length - queued.length;
      if (failedCount) {
        toast.error(
          enqueueFailureCopy(
            action.queueFailed(i18n, failedCount, threadKeys.length),
            rejectionCodes,
          ),
        );
      }
      return queued.map((target) => target.key);
    },
    [enqueueTargets, i18n, resolveTargets, revertSteps, undoBatch],
  );

  const runUndoable = useCallback(
    (
      action: UndoableAction,
      threadKeys: string[],
      explicitTargets?: ThreadActionTarget[],
    ) => {
      // Queued one after another, so the Undo toast and `z` always belong to
      // the action that finished last, even when one is still being queued.
      const admission = pendingUndoable.current.then(() =>
        admitUndoable(action, threadKeys, explicitTargets),
      );
      pendingUndoable.current = admission.catch(() => undefined);
      return admission;
    },
    [admitUndoable],
  );

  // Undo pressed while the last action is still being queued has neither its
  // toast nor its batch to act on yet, so it would otherwise do nothing or
  // undo the action before it.
  const waitForPendingUndoable = useCallback(() => pendingUndoable.current, []);

  const setReadState = useCallback(
    async (threadKeys: string[], read: boolean, notifySuccess = true) => {
      const targets = resolveTargets(threadKeys);
      const { snapshots, rejectionCodes } = await enqueueTargets(targets, {
        kind: "set_read",
        read,
      });
      const failedCount = threadKeys.length - snapshots.length;
      if (snapshots.length && notifySuccess) {
        toast.success(
          read
            ? t(i18n)`${plural(snapshots.length, {
                one: "Marked as read",
                other: "Marked # conversations as read",
              })}`
            : t(i18n)`${plural(snapshots.length, {
                one: "Marked as unread",
                other: "Marked # conversations as unread",
              })}`,
        );
      }
      if (failedCount) {
        toast.error(
          enqueueFailureCopy(
            getReadQueueFailedCopy(i18n, {
              read,
              failedCount,
              total: threadKeys.length,
            }),
            rejectionCodes,
          ),
        );
      }
      return snapshots.map((snapshot) => snapshot.key);
    },
    [enqueueTargets, i18n, resolveTargets],
  );

  const setStarredState = useCallback(
    async (threadKeys: string[], starred: boolean) => {
      const { snapshots, rejectionCodes } = await enqueueTargets(
        resolveTargets(threadKeys),
        { kind: "set_starred", starred },
      );
      if (snapshots.length < threadKeys.length) {
        toast.error(
          enqueueFailureCopy(
            t(i18n)`Couldn’t update stars for all conversations`,
            rejectionCodes,
          ),
        );
      }
      return snapshots.map((snapshot) => snapshot.key);
    },
    [enqueueTargets, i18n, resolveTargets],
  );

  const snooze = useCallback(
    async (
      threadKeys: string[],
      snoozedUntil: Date | null,
      mode: SnoozeMode = "regardless",
    ) => {
      const targets = resolveTargets(threadKeys);
      const someday = mode === "someday" || !snoozedUntil;
      const { snapshots, rejectionCodes } = await enqueueTargets(targets, {
        kind: "snooze",
        untilMs: someday ? SOMEDAY_UNTIL_MS : snoozedUntil.getTime(),
        ...(someday
          ? { mode: "someday" as const }
          : mode !== "regardless" && { mode }),
      });
      const total = threadKeys.length;
      const failedCount = total - snapshots.length;
      if (snapshots.length) {
        if (someday) {
          toast.success(
            t(i18n)`${plural(snapshots.length, {
              one: "Moved to Someday",
              other: "Moved # conversations to Someday",
            })}`,
          );
        } else {
          const snoozedUntilLabel = formatDayAtTime(snoozedUntil, i18n);
          toast.success(
            mode === "if_no_reply"
              ? t(i18n)`${plural(snapshots.length, {
                  one: `Reminder set for ${snoozedUntilLabel} if no reply`,
                  other: "Reminders set for # conversations if no reply",
                })}`
              : t(i18n)`${plural(snapshots.length, {
                  one: `Reminder set for ${snoozedUntilLabel}`,
                  other: "Reminders set for # conversations",
                })}`,
          );
        }
      }
      if (failedCount) {
        toast.error(
          enqueueFailureCopy(
            failedCount === threadKeys.length
              ? t(i18n)`${plural(threadKeys.length, {
                  one: "Couldn't queue snoozing",
                  other: "Couldn't queue snoozing conversations",
                })}`
              : t(i18n)`${plural(failedCount, {
                  one: `Couldn't queue # of ${total} for snoozing`,
                  other: `Couldn't queue # of ${total} for snoozing`,
                })}`,
            rejectionCodes,
          ),
        );
      }
      return snapshots.map((snapshot) => snapshot.key);
    },
    [enqueueTargets, i18n, resolveTargets],
  );

  const markSpam = useCallback(
    async (threadKeys: string[]) => {
      const targets = resolveTargets(threadKeys);
      const { snapshots, rejectionCodes } = await enqueueTargets(targets, {
        kind: "set_spam",
        spam: true,
      });
      const total = threadKeys.length;
      const failedCount = total - snapshots.length;
      if (snapshots.length) {
        toast.success(
          t(i18n)`${plural(snapshots.length, {
            one: "Marked as spam",
            other: "Marked # conversations as spam",
          })}`,
        );
      }
      if (failedCount) {
        toast.error(
          enqueueFailureCopy(
            failedCount === threadKeys.length
              ? t(i18n)`Couldn't queue marking as spam`
              : t(i18n)`${plural(failedCount, {
                  one: `Couldn't queue # of ${total} as spam`,
                  other: `Couldn't queue # of ${total} as spam`,
                })}`,
            rejectionCodes,
          ),
        );
      }
      return snapshots.map((snapshot) => snapshot.key);
    },
    [enqueueTargets, i18n, resolveTargets],
  );

  const mutedLabelIds = useRef(new Map<string, string>());
  /** The account's Muted label, created on the server the first time. */
  const resolveMutedLabelId = useCallback(async (accountId: string) => {
    const cached = mutedLabelIds.current.get(accountId);
    if (cached) return cached;
    const result = await getMutedLabelAction(accountId).catch(() => null);
    const labelId = result?.data?.id;
    if (labelId) mutedLabelIds.current.set(accountId, labelId);
    return labelId ?? null;
  }, []);

  // The mailbox change goes through the engine (optimistic, undone with Z);
  // the record that files away later replies is written beside it.
  const recordMute = useCallback(
    (targets: ThreadActionTarget[], muted: boolean) => {
      for (const [accountId, accountTargets] of Object.entries(
        groupBy(targets, (target) => target.emailAccountId),
      )) {
        setThreadsMutedAction(accountId, {
          threadIds: accountTargets.map((target) => target.threadId),
          muted,
        })
          .then((result) => {
            if (result?.serverError || result?.validationErrors)
              throw new Error(result.serverError ?? "invalid");
          })
          .catch(() => {
            toast.error(
              muted
                ? t(
                    i18n,
                  )`Couldn't save the mute. New replies may still reach your inbox.`
                : t(
                    i18n,
                  )`Couldn't save the unmute. New replies may still skip your inbox.`,
            );
          });
      }
    },
    [i18n],
  );

  const runMuteChange = useCallback(
    async (
      threadKeys: string[],
      build: (labelId: string) => UndoableAction,
    ) => {
      const accountIds = [
        ...new Set(
          resolveTargets(threadKeys).map((target) => target.emailAccountId),
        ),
      ];
      // One label per account, and one engine change per action.
      if (accountIds.length !== 1) {
        if (accountIds.length > 1)
          toast.error(t(i18n)`Mute conversations from one account at a time`);
        return [];
      }
      const labelId = await resolveMutedLabelId(accountIds[0]);
      if (!labelId) {
        toast.error(t(i18n)`Couldn't reach the Muted label. Try again.`);
        return [];
      }
      return runUndoable(build(labelId), threadKeys);
    },
    [i18n, resolveMutedLabelId, resolveTargets, runUndoable],
  );

  return {
    mute: useCallback(
      (threadKeys: string[]) =>
        runMuteChange(threadKeys, (labelId) =>
          muteAction(labelId, muteRecordHooks(labelId, true, recordMute)),
        ),
      [recordMute, runMuteChange],
    ),
    unmute: useCallback(
      (
        threadKeys: string[],
        { removesFromView = false }: { removesFromView?: boolean } = {},
      ) =>
        runMuteChange(threadKeys, (labelId) =>
          unmuteAction(
            labelId,
            removesFromView,
            muteRecordHooks(labelId, false, recordMute),
          ),
        ),
      [recordMute, runMuteChange],
    ),
    archive: useCallback(
      (threadKeys: string[]) => runUndoable(ARCHIVE, threadKeys),
      [runUndoable],
    ),
    moveToInbox: useCallback(
      (threadKeys: string[]) => runUndoable(MOVE_TO_INBOX, threadKeys),
      [runUndoable],
    ),
    trash: useCallback(
      (threadKeys: string[]) => runUndoable(TRASH, threadKeys),
      [runUndoable],
    ),
    applyLabel: useCallback(
      (
        threadKeys: string[],
        labelId: string,
        {
          archive = false,
          mutedLabelId,
        }: {
          archive?: boolean;
          /** Adding the Muted label mutes, so the record follows. */
          mutedLabelId?: string | null;
        } = {},
      ) =>
        runUndoable(
          {
            ...labelAction(labelId, archive),
            ...(mutedLabelId &&
              labelId === mutedLabelId &&
              muteRecordHooks(mutedLabelId, true, recordMute)),
          },
          threadKeys,
        ),
      [recordMute, runUndoable],
    ),
    removeLabels: useCallback(
      (
        threadKeys: string[],
        labelIds: string[],
        {
          removesFromView = false,
          mutedLabelId,
        }: {
          removesFromView?: boolean;
          /** Taking the Muted label off unmutes, so the record follows. */
          mutedLabelId?: string | null;
        } = {},
      ) =>
        runUndoable(
          {
            ...removeLabelsAction(labelIds, removesFromView),
            ...(mutedLabelId &&
              labelIds.includes(mutedLabelId) &&
              muteRecordHooks(mutedLabelId, false, recordMute)),
          },
          threadKeys,
        ),
      [recordMute, runUndoable],
    ),
    /**
     * Superhuman's Move to Important / Move to Other for conversations:
     * Gmail's importance marker, which the Important split matches.
     * `onApplied` and `onUndone` keep the server's record of the move (which
     * sorts later mail in the conversation the same way) in step with it.
     */
    setImportance: useCallback(
      (
        threadKeys: string[],
        important: boolean,
        {
          removesFromView = false,
          onApplied,
          onUndone,
        }: {
          removesFromView?: boolean;
          onApplied?: UndoableAction["onApplied"];
          onUndone?: UndoableAction["onUndone"];
        } = {},
      ) =>
        runUndoable(
          {
            ...importanceAction(important, removesFromView),
            onApplied,
            onUndone,
          },
          threadKeys,
        ),
      [runUndoable],
    ),
    moveToFolder: useCallback(
      (threadKeys: string[], folderId: string) =>
        runUndoable(
          {
            // Undo would need each message's previous folder, which the
            // list doesn't carry.
            steps: [{ change: { kind: "move", folderId } }],
            done: movedCopy,
            queueFailed: movingQueueFailedCopy,
            removesFromView: true,
          },
          threadKeys,
        ),
      [runUndoable],
    ),
    markRead: useCallback(
      (threadKeys: string[]) => setReadState(threadKeys, true, false),
      [setReadState],
    ),
    /** Mark Done every given conversation, listed or not, with Undo. */
    archiveThreadTargets: useCallback(
      (targets: ThreadActionTarget[]) =>
        runUndoable(
          ARCHIVE,
          targets.map((target) => target.key),
          targets,
        ),
      [runUndoable],
    ),
    /** Trash every given conversation, listed or not, with Undo. */
    trashThreadTargets: useCallback(
      (targets: ThreadActionTarget[]) =>
        runUndoable(
          TRASH,
          targets.map((target) => target.key),
          targets,
        ),
      [runUndoable],
    ),
    markSpam,
    setReadState,
    setStarredState,
    snooze,
    undo,
    waitForPendingUndoable,
  };
}

const ARCHIVE: UndoableAction = {
  steps: [{ change: { kind: "archive" }, compensation: { kind: "unarchive" } }],
  done: (i18n, count) =>
    t(i18n)`${plural(count, {
      one: "Marked done",
      other: "Marked # conversations done",
    })}`,
  queueFailed: (i18n, failedCount, total) =>
    failedCount === total
      ? t(i18n)`Couldn't queue archiving`
      : t(i18n)`${plural(failedCount, {
          one: `Couldn't queue # of ${total} for archiving`,
          other: `Couldn't queue # of ${total} for archiving`,
        })}`,
  removesFromView: true,
};

const MOVE_TO_INBOX: UndoableAction = {
  steps: [{ change: { kind: "unarchive" }, compensation: { kind: "archive" } }],
  done: (i18n, count) =>
    t(i18n)`${plural(count, {
      one: "Marked not done",
      other: "Marked # conversations not done",
    })}`,
  queueFailed: (i18n, failedCount, total) =>
    failedCount === total
      ? t(i18n)`Couldn't queue moving to inbox`
      : t(i18n)`${plural(failedCount, {
          one: `Couldn't queue # of ${total} for moving to inbox`,
          other: `Couldn't queue # of ${total} for moving to inbox`,
        })}`,
  removesFromView: true,
};

const TRASH: UndoableAction = {
  steps: [
    {
      change: { kind: "trash" },
      compensation: { kind: "restore_from_trash" },
    },
  ],
  done: (i18n, count) =>
    t(i18n)`${plural(count, {
      one: "Deleted",
      other: "Deleted # conversations",
    })}`,
  queueFailed: (i18n, failedCount, total) =>
    failedCount === total
      ? t(i18n)`Couldn't queue deletion`
      : t(i18n)`${plural(failedCount, {
          one: `Couldn't queue # of ${total} for deletion`,
          other: `Couldn't queue # of ${total} for deletion`,
        })}`,
  removesFromView: true,
};

type MuteHooks = Pick<UndoableAction, "onApplied" | "onUndone">;

/**
 * Keeps the server's mute record in step with the Muted label. Undo touches
 * only the conversations whose label the action changed: undoing a mute of a
 * selection that held an already-muted conversation must leave that one
 * muted, and undoing an unmute must not mute one that never was.
 */
export function muteRecordHooks(
  labelId: string,
  muted: boolean,
  record: (targets: ThreadActionTarget[], muted: boolean) => void,
): MuteHooks {
  const changed = (targets: ThreadActionTarget[]) =>
    targets.filter((target) => target.labelIds.includes(labelId) !== muted);
  return {
    // Muting restarts the clock for every target; unmuting clears every one.
    onApplied: (targets) => record(targets, muted),
    onUndone: (targets) => {
      const undone = changed(targets);
      if (undone.length) record(undone, !muted);
    },
  };
}

/**
 * Superhuman's mute: the conversation gets the Muted label and is marked read
 * and done. Undo puts back only what the mute changed.
 */
export function muteAction(labelId: string, hooks: MuteHooks): UndoableAction {
  const label = (present: boolean): MetadataChange => ({
    kind: "set_membership",
    membership: "label",
    id: labelId,
    present,
  });
  return {
    steps: [
      {
        change: label(true),
        compensation: label(false),
        compensates: (target) => !target.labelIds.includes(labelId),
      },
      {
        change: { kind: "set_read", read: true },
        compensation: { kind: "set_read", read: false },
        compensates: (target) => target.labelIds.includes("UNREAD"),
      },
      {
        change: { kind: "archive" },
        compensation: { kind: "unarchive" },
        compensates: (target) => target.labelIds.includes("INBOX"),
      },
    ],
    done: (i18n, count) =>
      t(i18n)`${plural(count, {
        one: "Muted",
        other: "Muted # conversations",
      })}`,
    queueFailed: (i18n, failedCount, total) =>
      failedCount === total
        ? t(i18n)`Couldn't queue muting`
        : t(i18n)`${plural(failedCount, {
            one: `Couldn't queue # of ${total} for muting`,
            other: `Couldn't queue # of ${total} for muting`,
          })}`,
    removesFromView: true,
    ...hooks,
  };
}

/** Unmuting takes the label off; like Superhuman, it leaves the conversation where it is. */
export function unmuteAction(
  labelId: string,
  removesFromView: boolean,
  hooks: MuteHooks,
): UndoableAction {
  const label = (present: boolean): MetadataChange => ({
    kind: "set_membership",
    membership: "label",
    id: labelId,
    present,
  });
  return {
    steps: [
      {
        change: label(false),
        compensation: label(true),
        compensates: (target) => target.labelIds.includes(labelId),
      },
    ],
    done: (i18n, count) =>
      t(i18n)`${plural(count, {
        one: "Unmuted",
        other: "Unmuted # conversations",
      })}`,
    queueFailed: (i18n, failedCount, total) =>
      failedCount === total
        ? t(i18n)`Couldn't queue unmuting`
        : t(i18n)`${plural(failedCount, {
            one: `Couldn't queue # of ${total} for unmuting`,
            other: `Couldn't queue # of ${total} for unmuting`,
          })}`,
    removesFromView,
    ...hooks,
  };
}

function removeLabelsAction(
  labelIds: string[],
  removesFromView: boolean,
): UndoableAction {
  const label = (id: string, present: boolean): MetadataChange => ({
    kind: "set_membership",
    membership: "label",
    id,
    present,
  });
  return {
    steps: labelIds.map((id) => ({
      change: label(id, false),
      compensation: label(id, true),
      compensates: (target: ThreadActionTarget) => target.labelIds.includes(id),
    })),
    done: (i18n, count) =>
      t(i18n)`${plural(count, {
        one: "Label removed",
        other: "Labels removed from # conversations",
      })}`,
    queueFailed: (i18n, failedCount, total) =>
      failedCount === total
        ? t(i18n)`Couldn't queue removing labels`
        : t(i18n)`${plural(failedCount, {
            one: `Couldn't queue # of ${total} for removing labels`,
            other: `Couldn't queue # of ${total} for removing labels`,
          })}`,
    removesFromView,
  };
}

export const IMPORTANT_LABEL_ID = "IMPORTANT";

export function importanceAction(
  important: boolean,
  removesFromView: boolean,
): UndoableAction {
  const mark = (present: boolean): MetadataChange => ({
    kind: "set_membership",
    membership: "label",
    id: IMPORTANT_LABEL_ID,
    present,
  });
  return {
    steps: [
      {
        change: mark(important),
        compensation: mark(!important),
        // Only conversations the move changed go back on undo.
        compensates: (target) =>
          target.labelIds.includes(IMPORTANT_LABEL_ID) !== important,
      },
    ],
    done: (i18n, count) =>
      important
        ? t(i18n)`${plural(count, {
            one: "Moved to Important",
            other: "Moved # conversations to Important",
          })}`
        : t(i18n)`${plural(count, {
            one: "Moved to Other",
            other: "Moved # conversations to Other",
          })}`,
    queueFailed: (i18n, failedCount, total) =>
      failedCount === total
        ? t(i18n)`Couldn't queue the move`
        : t(i18n)`${plural(failedCount, {
            one: `Couldn't queue # of ${total} for the move`,
            other: `Couldn't queue # of ${total} for the move`,
          })}`,
    removesFromView,
  };
}

function labelAction(labelId: string, archive: boolean): UndoableAction {
  const label = (present: boolean): MetadataChange => ({
    kind: "set_membership",
    membership: "label",
    id: labelId,
    present,
  });
  const steps: UndoableAction["steps"] = [
    {
      change: label(true),
      compensation: label(false),
      compensates: (target) => !target.labelIds.includes(labelId),
    },
  ];
  if (!archive) {
    return {
      steps,
      done: (i18n, count) =>
        t(i18n)`${plural(count, {
          one: "Label applied",
          other: "Label applied to # conversations",
        })}`,
      queueFailed: (i18n, failedCount, total) =>
        failedCount === total
          ? t(i18n)`Couldn't queue labeling`
          : t(i18n)`${plural(failedCount, {
              one: `Couldn't queue # of ${total} for labeling`,
              other: `Couldn't queue # of ${total} for labeling`,
            })}`,
      removesFromView: false,
    };
  }
  return {
    steps: [
      ...steps,
      { change: { kind: "archive" }, compensation: { kind: "unarchive" } },
    ],
    done: movedCopy,
    queueFailed: movingQueueFailedCopy,
    removesFromView: true,
  };
}

function movedCopy(i18n: I18n, count: number) {
  return t(i18n)`${plural(count, {
    one: "Moved",
    other: "Moved # conversations",
  })}`;
}

function movingQueueFailedCopy(i18n: I18n, failedCount: number, total: number) {
  return failedCount === total
    ? t(i18n)`Couldn't queue moving`
    : t(i18n)`${plural(failedCount, {
        one: `Couldn't queue # of ${total} for moving`,
        other: `Couldn't queue # of ${total} for moving`,
      })}`;
}

function getReadQueueFailedCopy(
  i18n: I18n,
  {
    read,
    failedCount,
    total,
  }: { read: boolean; failedCount: number; total: number },
) {
  if (failedCount === total) {
    return read
      ? t(i18n)`Couldn't queue marking as read`
      : t(i18n)`Couldn't queue marking as unread`;
  }
  return read
    ? t(i18n)`${plural(failedCount, {
        one: `Couldn't queue # of ${total} as read`,
        other: `Couldn't queue # of ${total} as read`,
      })}`
    : t(i18n)`${plural(failedCount, {
        one: `Couldn't queue # of ${total} as unread`,
        other: `Couldn't queue # of ${total} as unread`,
      })}`;
}

function enqueueFailureCopy(generic: string, rejectionCodes: string[]) {
  return admissionRejectionCopy(rejectionCodes[0]) ?? generic;
}
