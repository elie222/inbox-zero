import type { I18n } from "@lingui/core";
import { GmailLabel } from "@/utils/gmail/label";
import { formatDateGroupLabel } from "@/utils/date";
import { getThreadTimestamp } from "@/utils/threads/sort";

export const THREAD_PREFETCH_REMAINING = 8;
export const THREAD_SCROLL_PADDING_PX = 8;
export const THREAD_LOAD_MORE_ROOT_MARGIN = "400px 0px";

export function getActiveThreadIndex({
  threadIds,
  focusedIndex,
  openThreadId,
}: {
  threadIds: string[];
  focusedIndex: number;
  openThreadId: string | null;
}): number {
  const clampedFocusedIndex = Math.min(
    Math.max(0, focusedIndex),
    Math.max(0, threadIds.length - 1),
  );
  if (!openThreadId) return clampedFocusedIndex;

  const openThreadIndex = threadIds.indexOf(openThreadId);
  return openThreadIndex;
}

export function getSearchFocus({
  previous,
  view,
  focusedIndex,
  orderedIds,
}: {
  previous?: { view: string | null; key?: string; index: number };
  view: string | null;
  focusedIndex: number;
  orderedIds: string[];
}) {
  let nextIndex = focusedIndex;
  if (
    view &&
    previous?.view === view &&
    previous.index === focusedIndex &&
    previous.key
  ) {
    if (!orderedIds.length) return previous;
    const retainedIndex = orderedIds.indexOf(previous.key);
    // A retained row that is gone from a shorter result set would otherwise
    // leave the cursor past the end, where appended rows later land on an
    // unrelated thread.
    nextIndex =
      retainedIndex >= 0
        ? retainedIndex
        : Math.min(nextIndex, orderedIds.length - 1);
  }
  return { view, key: orderedIds[nextIndex], index: nextIndex };
}

export function resolveThreadActionTargets<T extends { key: string }>({
  focusedKey,
  listTargets,
  openTarget,
  selectedKeys,
}: {
  focusedKey: string | undefined;
  listTargets: T[];
  openTarget: T | undefined;
  selectedKeys: string[];
}): T[] {
  const targetsByKey = new Map(
    listTargets.map((target) => [target.key, target]),
  );

  if (selectedKeys.length) {
    return selectedKeys.flatMap((key) => {
      const target = targetsByKey.get(key);
      return target ? [target] : [];
    });
  }
  if (openTarget) return [targetsByKey.get(openTarget.key) ?? openTarget];
  const focusedTarget = focusedKey ? targetsByKey.get(focusedKey) : undefined;
  return focusedTarget ? [focusedTarget] : [];
}

/**
 * The threads a list command acts on, and whether they are the ticked
 * selection. Explicit `only` threads (a reminder set from a date inside the
 * open conversation) are acted on alone, and the selection is left as it is.
 */
export function planThreadCommand({
  actionTargetKeys,
  hasSelection,
  only,
}: {
  actionTargetKeys: string[];
  hasSelection: boolean;
  only?: readonly string[];
}): { ids: string[]; usesSelection: boolean } {
  if (only) return { ids: [...only], usesSelection: false };
  return { ids: actionTargetKeys, usesSelection: hasSelection };
}

export function getNextThreadAfterRemoval({
  threadIds,
  currentThreadId,
  currentThreadIndex,
  removedThreadIds,
}: {
  threadIds: string[];
  currentThreadId: string;
  currentThreadIndex: number;
  removedThreadIds: string[];
}): { id: string; index: number } | null {
  const currentIndex = threadIds.indexOf(currentThreadId);

  const removed = new Set(removedThreadIds);
  let nextThreadId: string | undefined;
  const nextIndex =
    currentIndex >= 0 ? currentIndex + 1 : Math.max(0, currentThreadIndex);
  for (let index = nextIndex; index < threadIds.length; index++) {
    const threadId = threadIds[index];
    if (threadId && !removed.has(threadId)) {
      nextThreadId = threadId;
      break;
    }
  }
  if (!nextThreadId) {
    const previousIndex =
      currentIndex >= 0
        ? currentIndex - 1
        : Math.min(currentThreadIndex - 1, threadIds.length - 1);
    for (let index = previousIndex; index >= 0; index--) {
      const threadId = threadIds[index];
      if (threadId && !removed.has(threadId)) {
        nextThreadId = threadId;
        break;
      }
    }
  }
  if (!nextThreadId) return null;

  const remainingThreadIds = threadIds.filter(
    (threadId) => !removed.has(threadId),
  );
  return {
    id: nextThreadId,
    index: remainingThreadIds.indexOf(nextThreadId),
  };
}

/**
 * The nearest conversation above the current one that survives a removal,
 * with its index in the list once the removed ones are gone. Null when none
 * is above, so the caller keeps whatever the removal already opened.
 *
 * The current conversation is found by its id; one no longer in the list
 * falls back to the last focused index, as in getNextThreadAfterRemoval.
 */
export function getPreviousThreadAfterRemoval({
  threadIds,
  currentThreadId,
  currentThreadIndex,
  removedThreadIds,
}: {
  threadIds: string[];
  currentThreadId?: string | null;
  currentThreadIndex: number;
  removedThreadIds: string[];
}): { id: string; index: number } | null {
  const removed = new Set(removedThreadIds);
  const listedIndex = currentThreadId ? threadIds.indexOf(currentThreadId) : -1;
  const startIndex =
    listedIndex >= 0
      ? listedIndex
      : Math.min(Math.max(0, currentThreadIndex), threadIds.length);
  for (let index = startIndex - 1; index >= 0; index--) {
    const threadId = threadIds[index];
    if (threadId === undefined || removed.has(threadId)) continue;
    return {
      id: threadId,
      index: threadIds.slice(0, index).filter((id) => !removed.has(id)).length,
    };
  }
  return null;
}

/** The open conversation's key when the action removes it, otherwise null. */
export function getRemovedOpenThreadKey({
  openThreadKey,
  removedThreadIds,
}: {
  openThreadKey: string | null | undefined;
  removedThreadIds: string[];
}): string | null {
  return openThreadKey && removedThreadIds.includes(openThreadKey)
    ? openThreadKey
    : null;
}

/**
 * Whether the user went somewhere else while an action on the list was
 * pending, for an action that did not advance the reader itself. Opening,
 * closing or switching the reader counts. With no reader open the open key
 * stays empty whatever the user does, so a move of the row cursor (J/K, a
 * click, extending the selection) counts as well. Only moves the user made
 * are counted: the list re-anchoring its cursor as rows leave is not one.
 * Going to another mailbox, label or search counts too, since the rows the
 * action captured belong to the list the user left.
 */
export function didUserMoveOnDuringAction({
  openThreadKeyBefore,
  openThreadKeyAfter,
  focusMovesBefore,
  focusMovesAfter,
  listViewBefore,
  listViewAfter,
}: {
  openThreadKeyBefore: string | null;
  openThreadKeyAfter: string | null;
  focusMovesBefore: number;
  focusMovesAfter: number;
  listViewBefore: string;
  listViewAfter: string;
}): boolean {
  if (listViewAfter !== listViewBefore) return true;
  if (openThreadKeyAfter !== openThreadKeyBefore) return true;
  return openThreadKeyBefore === null && focusMovesAfter !== focusMovesBefore;
}

/**
 * Whether "Remove label, previous" goes on to the previous conversation once
 * the removal has settled. It stays put when nothing was removed, when the
 * open conversation's removal failed, or when the user went somewhere else
 * while the removal was pending.
 */
export function shouldMoveToPreviousAfterRemoval({
  queuedThreadKeys,
  removedOpenThreadKey,
  userMovedOn,
}: {
  queuedThreadKeys: string[];
  removedOpenThreadKey: string | null;
  userMovedOn: boolean;
}): boolean {
  if (userMovedOn || queuedThreadKeys.length === 0) return false;
  return (
    !removedOpenThreadKey || queuedThreadKeys.includes(removedOpenThreadKey)
  );
}

export function shouldPrefetchMoreThreads({
  hasMore,
  isLoadingMore,
  focusedIndex,
  threadCount,
  remainingThreshold = THREAD_PREFETCH_REMAINING,
}: {
  hasMore: boolean;
  isLoadingMore: boolean;
  focusedIndex: number;
  threadCount: number;
  remainingThreshold?: number;
}): boolean {
  if (!hasMore || isLoadingMore || threadCount === 0) return false;
  return focusedIndex >= threadCount - remainingThreshold;
}

export function scrollElementIntoContainer(
  container: HTMLElement,
  element: HTMLElement,
  padding = THREAD_SCROLL_PADDING_PX,
): void {
  const containerRect = container.getBoundingClientRect();
  const elementRect = element.getBoundingClientRect();

  const topOverflow = containerRect.top + padding - elementRect.top;
  const bottomOverflow = elementRect.bottom - (containerRect.bottom - padding);

  if (topOverflow > 0) {
    container.scrollTop -= topOverflow;
  } else if (bottomOverflow > 0) {
    container.scrollTop += bottomOverflow;
  }
}

/**
 * Splits a date-ordered list into consecutive runs that share a date heading,
 * keeping each thread's position in the flat list so selection and focus stay
 * index-addressed. Runs are dated with the same timestamp the list is sorted
 * by, so a heading can never disagree with where its rows sit; undated threads
 * get no heading rather than a fabricated one.
 */
export function groupThreadsByDate<
  T extends { messages: Array<{ internalDate?: string | null }> },
>(threads: T[], i18n: I18n, now?: Date) {
  const groups: {
    label: string | null;
    startIndex: number;
    threads: T[];
  }[] = [];

  threads.forEach((thread, index) => {
    const timestamp = getThreadTimestamp(thread);
    const label = timestamp
      ? formatDateGroupLabel(new Date(timestamp), i18n, now)
      : null;

    const openGroup = groups.at(-1);
    if (openGroup?.label === label) openGroup.threads.push(thread);
    else groups.push({ label, startIndex: index, threads: [thread] });
  });

  return groups;
}

export function getComposeTargetMessageId(
  messages: { id: string; labelIds?: string[] }[],
) {
  return (
    messages.findLast(
      (message) => !message.labelIds?.includes(GmailLabel.DRAFT),
    ) ?? messages.at(-1)
  )?.id;
}
