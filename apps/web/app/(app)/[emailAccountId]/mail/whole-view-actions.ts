import type { MailboxRunAction } from "@/utils/bulk-actions/validation";

/** List actions as the mail screen offers them. */
export type ListActionKind =
  | "done"
  | "trash"
  | "mark_read"
  | "mark_unread"
  | "other";

const WHOLE_VIEW_RUNS: Partial<Record<ListActionKind, MailboxRunAction>> = {
  done: "archive_threads",
  trash: "trash_threads",
  mark_read: "mark_read_threads",
  mark_unread: "mark_unread_threads",
};

export type ListActionPlan =
  | { type: "loaded" }
  | { type: "whole_view"; action: MailboxRunAction }
  | { type: "refuse" };

/**
 * Where a list action runs. With Superhuman's Select all (every conversation
 * in the view, loaded or not), Done, Trash and Mark read or unread run on the
 * server for the whole view. Anything else is refused rather than applied to
 * whichever rows happen to be loaded, which would change only part of what
 * the selection says.
 */
export function planListAction(
  kind: ListActionKind,
  {
    isAllInView,
    canRunOnWholeView,
  }: { isAllInView: boolean; canRunOnWholeView: boolean },
): ListActionPlan {
  if (!isAllInView) return { type: "loaded" };
  const action = WHOLE_VIEW_RUNS[kind];
  return action && canRunOnWholeView
    ? { type: "whole_view", action }
    : { type: "refuse" };
}
