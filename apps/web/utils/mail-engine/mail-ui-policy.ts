// Pure, deterministic UI state-machine decisions for the mail list and reader.
// Kept independent of React, browser, and Node globals so scripts/mail-models/
// can exhaustively verify them with TLA-ts.

export function canDisplayInbox(input: {
  hasAccounts: boolean;
  hasSettings: boolean;
  searchSettled: boolean;
  hasRows: boolean;
  isLoading: boolean;
}) {
  // An empty local result can render its syncing state before history finishes.
  return (
    input.hasAccounts &&
    input.hasSettings &&
    input.searchSettled &&
    (input.hasRows || !input.isLoading)
  );
}

export type OptimisticArchivePhase =
  | "visible"
  | "hiding"
  | "hiding_dropped"
  | "awaiting_snapshot";

export type OptimisticArchiveEvent =
  | { type: "submit" }
  | { type: "admitted"; stillInSource: boolean }
  | { type: "rejected" }
  | { type: "source_updated"; inSource: boolean }
  | { type: "restored" }
  | { type: "scope_changed" };

/**
 * Tracks a single thread's optimistic-archive overlay across IPC admission and
 * pushed mailbox snapshots. Once admitted, the row stays hidden until the
 * source list actually drops it (or an explicit undo restores it), preventing
 * a brief flash-back when the IPC reply resolves ahead of the pushed snapshot.
 * If the source already dropped the row during `"hiding"`, that observation is
 * remembered in `"hiding_dropped"` so new mail returning the thread before
 * admission settles is never hidden.
 */
export function nextOptimisticArchivePhase(
  phase: OptimisticArchivePhase,
  event: OptimisticArchiveEvent,
): OptimisticArchivePhase {
  switch (event.type) {
    case "submit":
      return "hiding";
    case "admitted":
      if (phase === "hiding_dropped") return "visible";
      if (phase !== "hiding") return phase;
      return event.stillInSource ? "awaiting_snapshot" : "visible";
    case "rejected":
      return phase === "hiding" || phase === "hiding_dropped"
        ? "visible"
        : phase;
    case "source_updated":
      if (phase === "hiding" && !event.inSource) return "hiding_dropped";
      if (phase === "awaiting_snapshot" && !event.inSource) return "visible";
      return phase;
    case "restored":
    case "scope_changed":
      return "visible";
  }
}

export const DEFAULT_MAX_READER_ROLLBACK_DELAY_MS = 400;

/**
 * Decides whether a failed removal of the previously open thread should snap
 * the reader back to it. Once the user has moved on, the advanced thread has
 * settled on screen, or enough time has elapsed that they are already reading
 * the next thread, rolling back would yank an archived thread back in their
 * face; surface the failure via toast and list instead.
 */
export function shouldRollbackReaderAfterFailedRemoval(input: {
  removedOpenKey: string | null;
  queuedOpenThread: boolean;
  stayedWhereAdvanced: boolean;
  advancedThreadSettled: boolean;
  elapsedMs: number;
  maxRollbackDelayMs?: number;
}): boolean {
  if (!input.removedOpenKey || input.queuedOpenThread) return false;
  if (!input.stayedWhereAdvanced) return false;
  if (input.advancedThreadSettled) return false;
  const maxDelayMs =
    input.maxRollbackDelayMs ?? DEFAULT_MAX_READER_ROLLBACK_DELAY_MS;
  return input.elapsedMs <= maxDelayMs;
}

/**
 * Keeps list focus attached to the same thread key across list insertions and
 * removals, only falling back to a clamped index when the focused thread itself
 * disappears. A momentarily empty list preserves the previous focus so a
 * refresh or search debounce does not reset the cursor to row 0.
 */
export function reconcileFocusedIndex(input: {
  previousKey: string | undefined;
  focusedIndex: number;
  orderedIds: readonly string[];
}): { key: string | undefined; index: number } {
  if (input.orderedIds.length === 0) {
    return { key: input.previousKey, index: input.focusedIndex };
  }
  if (input.previousKey) {
    const retainedIndex = input.orderedIds.indexOf(input.previousKey);
    if (retainedIndex >= 0) {
      return { key: input.previousKey, index: retainedIndex };
    }
  }
  const clamped = Math.min(
    Math.max(0, input.focusedIndex),
    input.orderedIds.length - 1,
  );
  return { key: input.orderedIds[clamped], index: clamped };
}

/**
 * Reconciles key-based selection anchors when the visible list changes.
 * Unrelated insertions or removals preserve existing anchors and selections;
 * only keys that actually left the list are dropped.
 */
export function reconcileSelectionAnchors(input: {
  orderedIds: readonly string[];
  selectedIds: readonly string[];
  anchorKey: string | null;
  baseSelection: readonly string[] | null;
  lastToggledKey: string | null;
}): {
  selectedIds: string[];
  anchorKey: string | null;
  baseSelection: string[] | null;
  lastToggledKey: string | null;
} {
  const visible = new Set(input.orderedIds);
  const selectedIds = input.selectedIds.filter((id) => visible.has(id));
  const anchorKey =
    input.anchorKey && visible.has(input.anchorKey) ? input.anchorKey : null;
  const baseSelection =
    anchorKey && input.baseSelection
      ? input.baseSelection.filter((id) => visible.has(id))
      : null;
  const lastToggledKey =
    input.lastToggledKey && visible.has(input.lastToggledKey)
      ? input.lastToggledKey
      : null;
  return { selectedIds, anchorKey, baseSelection, lastToggledKey };
}
