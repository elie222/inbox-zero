import {
  canonicalizeCountsQuery,
  canonicalizeQuery,
  type ConversationQuery,
  type MailboxCountsQuery,
  type QueryHandle,
  type QuerySnapshot,
} from "./queries";
import { revisionEquals, type LocalRevision } from "./identities";

export function createQueryRegistry() {
  const groups = new Map<string, QueryGroup<unknown>>();

  return {
    observe<T>(
      key: string,
      load: () => Promise<{ revision: LocalRevision; data: T }>,
      accountIds?: readonly string[],
      conversationId?: string,
      options?: { publishRevisionChanges?: boolean },
    ): QueryHandle<T> {
      let group = groups.get(key) as QueryGroup<T> | undefined;
      if (!group) {
        group = createGroup(
          load,
          () => {
            if (group && group.handles.size === 0) groups.delete(key);
          },
          accountIds ? new Set(accountIds) : null,
          conversationId ?? null,
          options?.publishRevisionChanges ?? false,
        );
        groups.set(key, group as QueryGroup<unknown>);
      }
      return group.observe();
    },
    async refreshKey(key: string) {
      await groups.get(key)?.refresh();
    },
    async refreshAccount(
      accountId: string,
      options?: { conversationIds?: ReadonlySet<string> },
    ) {
      await this.refreshAccounts([accountId], options);
    },
    async refreshAccounts(
      accountIds: Iterable<string>,
      options?: { conversationIds?: ReadonlySet<string> },
    ) {
      const target = new Set(accountIds);
      if (target.size === 0) return;
      const conversationIds = options?.conversationIds;
      await Promise.all(
        [...groups.values()]
          .filter((group) => {
            if (
              conversationIds &&
              group.conversationId !== null &&
              !conversationIds.has(group.conversationId)
            ) {
              return false;
            }
            if (group.accountIds === null) return true;
            for (const id of target) {
              if (group.accountIds.has(id)) return true;
            }
            return false;
          })
          .map((group) => group.refresh()),
      );
    },
    async refreshAll() {
      await Promise.all([...groups.values()].map((group) => group.refresh()));
    },
    closeAll() {
      for (const group of groups.values()) group.close();
      groups.clear();
    },
  };
}

export function mailboxQueryKey(query: ConversationQuery): string {
  return `mailbox:${canonicalizeQuery(query)}`;
}

export function mailboxCountsQueryKey(query: MailboxCountsQuery): string {
  return `counts:${canonicalizeCountsQuery(query)}`;
}

type QueryGroup<T> = {
  accountIds: ReadonlySet<string> | null;
  conversationId: string | null;
  handles: Set<MutableHandle<T>>;
  observe(): QueryHandle<T>;
  refresh(): Promise<void>;
  close(): void;
};

type MutableHandle<T> = {
  getSnapshot(): QuerySnapshot<T>;
  publish(snapshot: QuerySnapshot<T>): void;
  subscribe(listener: () => void): () => void;
  close(): void;
};

type GroupLoadState =
  | { status: "idle" }
  | { status: "loading"; read: number }
  | {
      status: "loading_with_follow_up";
      read: number;
      followUp: Promise<void>;
      resolveFollowUp: () => void;
      rejectFollowUp: (error: unknown) => void;
    };

function createGroup<T>(
  load: () => Promise<{ revision: LocalRevision; data: T }>,
  onEmpty: () => void,
  accountIds: ReadonlySet<string> | null,
  conversationId: string | null,
  publishRevisionChanges: boolean,
): QueryGroup<T> {
  const handles = new Set<MutableHandle<T>>();
  let latestRead = 0;
  let loadState: GroupLoadState = { status: "idle" };
  let lastPublishedJson: string | null = null;
  let lastReadySnapshot: QuerySnapshot<T> | null = null;

  async function runLoad(read: number) {
    try {
      const loaded = await load();
      if (read !== latestRead) return;
      const serializedPayload = JSON.stringify(
        publishRevisionChanges ? loaded : loaded.data,
      );
      const unchanged = serializedPayload === lastPublishedJson;
      lastPublishedJson = serializedPayload;
      const snapshot: QuerySnapshot<T> = {
        status: "ready",
        revision: loaded.revision,
        data: loaded.data,
        refreshing: false,
        error: null,
      };
      lastReadySnapshot = snapshot;
      for (const handle of handles) {
        if (unchanged && handle.getSnapshot().status === "ready") continue;
        handle.publish(snapshot);
      }
    } catch {
      if (read !== latestRead) return;
      lastReadySnapshot = null;
      lastPublishedJson = null;
      for (const handle of handles) {
        const current = handle.getSnapshot();
        handle.publish({
          status: "error",
          revision: current.revision,
          data: current.data,
          refreshing: false,
          error: { code: "unavailable", retryable: true },
        });
      }
    } finally {
      finishLoad(read);
    }
  }

  function finishLoad(read: number) {
    if (loadState.status === "idle" || loadState.read !== read) return;
    if (loadState.status === "loading") {
      loadState = { status: "idle" };
      return;
    }
    const { resolveFollowUp, rejectFollowUp } = loadState;
    if (handles.size === 0) {
      loadState = { status: "idle" };
      resolveFollowUp();
      return;
    }
    const next = startLoad();
    next.then(resolveFollowUp, rejectFollowUp);
  }

  function refresh(): Promise<void> {
    if (handles.size === 0) return Promise.resolve();
    if (loadState.status === "idle") return startLoad();
    if (loadState.status === "loading") {
      let resolveFollowUp!: () => void;
      let rejectFollowUp!: (error: unknown) => void;
      const followUp = new Promise<void>((resolve, reject) => {
        resolveFollowUp = resolve;
        rejectFollowUp = reject;
      });
      loadState = {
        status: "loading_with_follow_up",
        read: loadState.read,
        followUp,
        resolveFollowUp,
        rejectFollowUp,
      };
    }
    return loadState.followUp;
  }

  function startLoad(): Promise<void> {
    for (const handle of handles) {
      const current = handle.getSnapshot();
      if (current.status === "loading" && !current.refreshing) {
        handle.publish({ ...current, refreshing: true });
      }
    }
    const read = ++latestRead;
    loadState = { status: "loading", read };
    return runLoad(read);
  }

  return {
    accountIds,
    conversationId,
    handles,
    observe() {
      const handle = createHandle<T>(lastReadySnapshot);
      handles.add(handle);
      refresh().catch(() => undefined);
      return {
        getSnapshot: () => handle.getSnapshot(),
        subscribe: (listener) => handle.subscribe(listener),
        close: () => {
          handle.close();
          handles.delete(handle);
          if (handles.size === 0) onEmpty();
        },
      };
    },
    refresh,
    close() {
      for (const handle of handles) handle.close();
      handles.clear();
    },
  };
}

function createHandle<T>(seed: QuerySnapshot<T> | null): MutableHandle<T> {
  let snapshot: QuerySnapshot<T> = seed ?? {
    status: "loading",
    revision: null,
    data: null,
    refreshing: true,
    error: null,
  };
  const listeners = new Set<() => void>();
  let closed = false;
  return {
    getSnapshot() {
      return snapshot;
    },
    publish(next) {
      if (closed) return;
      if (snapshotEquals(snapshot, next)) return;
      snapshot = next;
      for (const listener of [...listeners]) {
        if (closed || !listeners.has(listener)) continue;
        listener();
      }
    },
    subscribe(listener) {
      if (closed) return () => undefined;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      listeners.clear();
    },
  };
}

function snapshotEquals<T>(left: QuerySnapshot<T>, right: QuerySnapshot<T>) {
  if (left.status !== right.status) return false;
  if (left.refreshing !== right.refreshing) return false;
  if ((left.error?.code ?? null) !== (right.error?.code ?? null)) return false;
  if (left.revision && right.revision) {
    return (
      revisionEquals(left.revision, right.revision) && left.data === right.data
    );
  }
  return left.revision === right.revision && left.data === right.data;
}
