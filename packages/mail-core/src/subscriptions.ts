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
        );
        groups.set(key, group as QueryGroup<unknown>);
      }
      return group.observe();
    },
    async refreshKey(key: string) {
      await groups.get(key)?.refresh();
    },
    async refreshPrefix(prefix: string) {
      await Promise.all(
        [...groups.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([, group]) => group.refresh()),
      );
    },
    async refreshAccount(
      accountId: string,
      options?: { conversationIds?: ReadonlySet<string> },
    ) {
      const conversationIds = options?.conversationIds;
      await Promise.all(
        [...groups.values()]
          .filter(
            (group) =>
              (group.accountIds === null || group.accountIds.has(accountId)) &&
              (!conversationIds ||
                group.conversationId === null ||
                conversationIds.has(group.conversationId)),
          )
          .map((group) => group.refresh()),
      );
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

function createGroup<T>(
  load: () => Promise<{ revision: LocalRevision; data: T }>,
  onEmpty: () => void,
  accountIds: ReadonlySet<string> | null,
  conversationId: string | null,
): QueryGroup<T> {
  const handles = new Set<MutableHandle<T>>();
  let latestRead = 0;
  let inFlight: Promise<void> | null = null;
  let followUp: Promise<void> | null = null;
  let publishedData: string | null = null;
  // A late observer of a loaded query starts from its last ready snapshot
  // instead of waiting for its own read.
  let settled: QuerySnapshot<T> | null = null;

  async function runLoad() {
    const read = ++latestRead;
    try {
      const loaded = await load();
      if (read !== latestRead) return;
      // The revision is database-wide, so most refreshes follow unrelated
      // writes; skip republishing identical data. Query data is plain schema
      // data (no Map, Set, or Date), so comparing its JSON form is faithful.
      const data = JSON.stringify(loaded.data);
      const unchanged = data === publishedData;
      publishedData = data;
      const snapshot: QuerySnapshot<T> = {
        status: "ready",
        revision: loaded.revision,
        data: loaded.data,
        refreshing: false,
        error: null,
      };
      settled = snapshot;
      for (const handle of handles) {
        if (unchanged && handle.getSnapshot().status === "ready") continue;
        handle.publish(snapshot);
      }
    } catch {
      if (read !== latestRead) return;
      // A late observer should load rather than start in the error state.
      settled = null;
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
    }
  }

  // A caller waits for the load in flight plus at most one load that starts
  // after its request, never for refreshes requested later.
  async function refresh() {
    if (handles.size === 0) return;
    if (!inFlight) return startLoad();
    followUp ??= inFlight.then(() => {
      followUp = null;
      return handles.size > 0 ? startLoad() : undefined;
    });
    return followUp;
  }

  function startLoad() {
    for (const handle of handles) {
      const current = handle.getSnapshot();
      if (current.status === "loading" && !current.refreshing) {
        handle.publish({ ...current, refreshing: true });
      }
    }
    inFlight = runLoad().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  return {
    accountIds,
    conversationId,
    handles,
    observe() {
      const handle = createHandle<T>(settled);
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
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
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
  // Runtime query state can change without a database write.
  if (left.revision && right.revision) {
    return (
      revisionEquals(left.revision, right.revision) && left.data === right.data
    );
  }
  return left.revision === right.revision && left.data === right.data;
}
