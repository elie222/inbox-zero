import type { ConversationSummary } from "@inboxzero/mail-core/queries";
import type { CombinedListThread } from "@/utils/threads/load-combined";
import type { ThreadListItem } from "@/utils/threads/load";

export type ListThread = (ThreadListItem | CombinedListThread) & {
  /** Older snapshots report a draft on the thread without identifying its message. */
  hasDraft?: boolean;
  /** Null for older summaries without preview metadata. Full threads use their own messages. */
  previewMessage?: ConversationSummary["previewMessage"] | null;
};
export type ListMessage = ListThread["messages"][number];

/** One rule execution for a message in a thread, with its matched reason. */
export type ThreadPlan = NonNullable<ListThread["plans"]>[number];

/** Split view is the two-column list + reader; list view gives the list the full width. */
export type MailLayoutMode = "list" | "split";

export type ThreadSelection = {
  emailAccountId: string;
  threadId: string;
};

export function isCombinedListThread(
  thread: ListThread,
): thread is CombinedListThread {
  return "account" in thread;
}

export function getListThreadKey(thread: ListThread) {
  return isCombinedListThread(thread)
    ? `${thread.account.id}:${thread.id}`
    : thread.id;
}

export function getListThreadMessageIds(thread: {
  messageIds?: string[];
  messages: Array<{ id: string }>;
}) {
  return thread.messageIds?.length
    ? thread.messageIds
    : thread.messages.map((message) => message.id);
}

export function getListThreadEmailAccountId(
  thread: ListThread,
  currentEmailAccountId: string,
) {
  return isCombinedListThread(thread)
    ? thread.account.id
    : currentEmailAccountId;
}

export function getListThreadSelection(
  thread: ListThread,
  currentEmailAccountId: string,
): ThreadSelection {
  return {
    emailAccountId: getListThreadEmailAccountId(thread, currentEmailAccountId),
    threadId: thread.id,
  };
}

export function getThreadSelectionKey(selection: ThreadSelection | null) {
  return selection ? `${selection.emailAccountId}:${selection.threadId}` : null;
}
