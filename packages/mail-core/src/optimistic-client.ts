import type { MetadataChange } from "./commands";
import { applyMetadataChange } from "./effective-state";
import type { MailClient } from "./engine";
import type { ConversationKey } from "./identities";
import type { ConversationView } from "./ports/mail-store";
import type {
  ConversationSummary,
  MailboxView,
  QueryHandle,
  QuerySnapshot,
} from "./queries";

type PendingChange = {
  seq: number;
  slot: string;
  conversations: Set<string>;
  change: MetadataChange;
};

type OverlayHandleState =
  | { status: "open"; subscribed: Set<() => void> }
  | { status: "closed" };

/**
 * Admitting a change means a round trip to the engine, a durable write, and a
 * refresh of every open query, so open views would otherwise trail a keypress
 * by that whole trip. This layers each submitted change over the views until
 * the engine answers; by then its own snapshots carry the change.
 */
export function withOptimisticChanges(client: MailClient): MailClient {
  const pending = new Set<PendingChange>();
  const listeners = new Set<() => void>();
  let version = 0;
  let nextSeq = 0;
  const observeMailboxWindow = client.observeMailboxWindow?.bind(client);

  function notify() {
    version++;
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      try {
        listener();
      } catch {
        // ignore subscriber errors
      }
    }
  }

  function supersedeOlderPending(admitted: PendingChange) {
    for (const entry of [...pending]) {
      if (entry.seq >= admitted.seq || entry.slot !== admitted.slot) continue;
      for (const conversation of admitted.conversations) {
        entry.conversations.delete(conversation);
      }
      if (entry.conversations.size === 0) pending.delete(entry);
    }
  }

  function overlay<T, H extends QueryHandle<T>>(
    handle: H,
    apply: (data: T, change: PendingChange) => T,
  ): H {
    let cache:
      | { source: QuerySnapshot<T>; version: number; result: QuerySnapshot<T> }
      | undefined;
    let state: OverlayHandleState = { status: "open", subscribed: new Set() };
    return {
      ...handle,
      getSnapshot() {
        const source = handle.getSnapshot();
        if (cache?.source === source && cache.version === version) {
          return cache.result;
        }
        let data = source.data;
        if (data !== null) {
          for (const change of pending) data = apply(data, change);
        }
        const result = data === source.data ? source : { ...source, data };
        cache = { source, version, result };
        return result;
      },
      subscribe(listener: () => void) {
        if (state.status === "closed") return () => undefined;
        const subscribed = state.subscribed;
        const notifyListener = () => listener();
        listeners.add(notifyListener);
        subscribed.add(notifyListener);
        const unsubscribe = handle.subscribe(notifyListener);
        return () => {
          listeners.delete(notifyListener);
          subscribed.delete(notifyListener);
          unsubscribe();
        };
      },
      close() {
        if (state.status === "open") {
          for (const listener of state.subscribed) listeners.delete(listener);
          state.subscribed.clear();
          state = { status: "closed" };
        }
        handle.close();
      },
    };
  }

  return {
    ...client,
    observeMailbox: (query) =>
      overlay(client.observeMailbox(query), applyToMailbox),
    observeMailboxWindow: observeMailboxWindow
      ? (query, options) =>
          overlay(observeMailboxWindow(query, options), applyToMailbox)
      : undefined,
    observeConversation: (key, page) =>
      overlay(client.observeConversation(key, page), applyToConversation),
    async submitConversations(command) {
      const entry: PendingChange = {
        seq: ++nextSeq,
        slot: changeSlot(command.change),
        conversations: new Set(command.conversations.map(conversationId)),
        change: command.change,
      };
      pending.add(entry);
      let admitted = false;
      try {
        notify();
        const result = await client.submitConversations(command);
        admitted = result.status !== "rejected";
        return result;
      } finally {
        pending.delete(entry);
        if (admitted) supersedeOlderPending(entry);
        notify();
      }
    },
  };
}

function applyToMailbox(view: MailboxView, pending: PendingChange) {
  if (!affectsSummaryFields(pending.change)) return view;
  let changed = false;
  const conversations = view.conversations.map((summary) => {
    if (!pending.conversations.has(conversationId(summary.key))) return summary;
    const next = applySummaryFieldChange(summary, pending.change);
    if (next !== summary) changed = true;
    return next;
  });
  return changed ? { ...view, conversations } : view;
}

function affectsSummaryFields(change: MetadataChange): boolean {
  return (
    change.kind === "set_read" ||
    change.kind === "set_starred" ||
    (change.kind === "set_membership" && change.membership === "label")
  );
}

function applySummaryFieldChange(
  summary: ConversationSummary,
  change: MetadataChange,
): ConversationSummary {
  switch (change.kind) {
    case "set_read": {
      const unread = !change.read;
      return summary.unread === unread ? summary : { ...summary, unread };
    }
    case "set_starred":
      return summary.starred === change.starred
        ? summary
        : { ...summary, starred: change.starred };
    case "set_membership": {
      if (change.membership !== "label") return summary;
      const hasLabel = summary.labelIds.includes(change.id);
      if (change.present) {
        return hasLabel
          ? summary
          : { ...summary, labelIds: [...summary.labelIds, change.id] };
      }
      return hasLabel
        ? {
            ...summary,
            labelIds: summary.labelIds.filter((id) => id !== change.id),
          }
        : summary;
    }
    default:
      return summary;
  }
}

function applyToConversation(view: ConversationView, pending: PendingChange) {
  if (!pending.conversations.has(conversationId(view.key))) return view;
  return {
    ...view,
    messages: view.messages.map((message) => ({
      ...message,
      metadata: applyMetadataChange(message.metadata, pending.change),
    })),
  };
}

function conversationId(key: ConversationKey) {
  return `${key.accountId.length}:${key.accountId}:${key.conversationId}`;
}

function changeSlot(change: MetadataChange): string {
  switch (change.kind) {
    case "set_read":
      return "read";
    case "set_starred":
      return "starred";
    case "set_membership":
      return `membership:${change.membership}:${change.id}`;
    case "archive":
    case "unarchive":
      return "archive";
    case "trash":
    case "restore_from_trash":
      return "trash";
    case "set_spam":
      return "spam";
    case "move":
      return "move";
    case "snooze":
      return "snooze";
    case "discard_draft":
      return "discard_draft";
  }
}
