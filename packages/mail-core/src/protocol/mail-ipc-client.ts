import type { MailboxWindowHandle, MailClient } from "../engine";
import { revisionEquals } from "../identities";
import type { MailboxView, QueryHandle, QuerySnapshot } from "../queries";
import { MAIL_IPC_PROTOCOL_VERSION } from "./mail-ipc";

export function createMailIpcClient(
  invoke: (payload: unknown) => Promise<unknown>,
  options: {
    /** Observations subscribe to snapshots the host pushes when data changes. */
    push: MailIpcPushTransport;
    requestId?: () => string;
    provider?: "google" | "microsoft";
  },
): MailClient & { inspect(): Promise<unknown> } {
  const requestId = options.requestId ?? defaultRequestId;
  const handles = new Set<{ close(): void }>();
  const live = new Set<LiveObservation>();

  function envelope(method: string, payload: unknown) {
    return {
      protocolVersion: MAIL_IPC_PROTOCOL_VERSION,
      requestId: requestId(),
      method,
      payload,
    };
  }

  async function call(method: string, payload: unknown) {
    const response = (await invoke(envelope(method, payload))) as {
      status?: string;
      result?: unknown;
    };
    if (response?.status !== "ok") {
      throw new Error(`Mail engine ${method} failed`);
    }
    return response.result as never;
  }

  const observation: ObservationContext = {
    envelope,
    requestId,
    handles,
    live,
    push: createPushRouter(options.push),
  };

  return {
    observeMailbox: (query) =>
      observeSnapshot(observation, "observeMailbox", () => query),
    observeMailboxCounts: (query) =>
      observeSnapshot(observation, "observeMailboxCounts", () => query),
    observeMailboxWindow: (query) => observeMailboxWindow(observation, query),
    observeConversation: (key, page) =>
      observeSnapshot(observation, "observeConversation", () => ({
        key,
        after: page.after,
        pageSize: page.pageSize,
        includeUnscopedDeletions: page.includeUnscopedDeletions,
        checkMessageIds: page.checkMessageIds,
      })),
    observeOperation: (key) =>
      observeSnapshot(observation, "observeOperation", () => key),
    submitMetadata: (payload) => call("submitMetadata", payload),
    submitConversations: (payload) => call("submitConversations", payload),
    saveDraft: (payload) => call("saveDraft", payload),
    readDraft: (payload) => call("readDraft", payload),
    async listDrafts(accountId) {
      const response = (await invoke(
        envelope("listDrafts", { accountId }),
      )) as {
        status?: string;
        result?: unknown;
        issues?: { path?: unknown[] }[];
      };
      // Desktop builds from before listDrafts reject the method itself as
      // invalid. Their drafts still open with their threads, so the list just
      // goes without marking them until the app updates.
      const isUnknownMethod =
        response?.status === "invalid" &&
        !!response.issues?.some((issue) => issue.path?.[0] === "method");
      if (isUnknownMethod) return [];
      if (response?.status !== "ok") {
        throw new Error("Mail engine listDrafts failed");
      }
      return response.result as never;
    },
    submitSend: (payload) => call("submitSend", payload),
    cancelOperation: (payload) => call("cancelOperation", payload),
    requestSync: (accountIds) =>
      call("requestSync", {
        accountIds,
        ...(options.provider ? { provider: options.provider } : {}),
      }),
    ensureMessageContent: (key) => call("ensureMessageContent", key),
    getDiagnostics: (accountId) => call("getDiagnostics", { accountId }),
    purgeAccount: (accountId) => call("purgeAccount", { accountId }),
    retainAccounts: (accountIds) => call("retainAccounts", { accountIds }),
    inspect: () => call("inspect", {}),
    async close() {
      for (const handle of [...handles]) handle.close();
      observation.push.close();
    },
  };
}

export type MailIpcSnapshotEvent = {
  subscriptionId: string;
  snapshot: unknown;
};

export type MailIpcPushTransport = {
  subscribe(input: {
    subscriptionId: string;
    request: unknown;
  }): Promise<unknown>;
  unsubscribe(subscriptionId: string): Promise<unknown>;
  onSnapshot(listener: (event: MailIpcSnapshotEvent) => void): () => void;
};

type ObservationContext = {
  envelope: (method: string, payload: unknown) => unknown;
  requestId: () => string;
  handles: Set<{ close(): void }>;
  live: Set<LiveObservation>;
  push: ReturnType<typeof createPushRouter>;
};

type LiveObservation = {
  method: string;
  requestKey: string | null;
  snapshot: QuerySnapshot<unknown>;
};

function observeSnapshot<T>(
  context: ObservationContext,
  method: string,
  payload: () => unknown,
): RefreshableQueryHandle<T> {
  // An identical query already being observed, such as a conversation warmed
  // ahead of opening, has the answer the host is about to send. Starting from
  // it lets the new observer render without waiting for the round trip.
  const initialKey = JSON.stringify(payload());
  const seed = [...context.live].find(
    (other) =>
      other.method === method &&
      other.requestKey === initialKey &&
      other.snapshot.status === "ready",
  );
  const observation: LiveObservation = {
    method,
    requestKey: seed ? initialKey : null,
    snapshot: seed?.snapshot ?? {
      status: "loading",
      revision: null,
      data: null,
      refreshing: true,
      error: null,
    },
  };
  let snapshot = observation.snapshot as QuerySnapshot<T>;
  const listeners = new Set<() => void>();
  let closed = false;
  let publishedPayload = observation.requestKey;
  const publish = (next: QuerySnapshot<T>) => {
    snapshot = next;
    observation.snapshot = next;
    observation.requestKey = publishedPayload;
    for (const listener of listeners) listener();
  };

  // Engine recovery and resubscribes can resend the snapshot already held.
  // Republishing it would re-render every subscriber.
  const accept = (requestKey: string, next: QuerySnapshot<T>) => {
    if (closed) return;
    if (requestKey === publishedPayload && sameSnapshot(snapshot, next)) return;
    publishedPayload = requestKey;
    publish(next);
  };
  const fail = () => {
    if (closed) return;
    publish({
      status: "error",
      revision: snapshot.revision,
      data: snapshot.data,
      refreshing: false,
      error: { code: "unavailable", retryable: true },
    });
  };

  if (context.push.isClosed()) {
    const initialSnapshot = observation.snapshot as QuerySnapshot<T>;
    return {
      refresh: () => Promise.resolve(),
      getSnapshot: () => initialSnapshot,
      subscribe: () => () => undefined,
      close: () => undefined,
    };
  }

  const source = pushSource(context, method, payload, accept, fail);

  const handle: RefreshableQueryHandle<T> = {
    refresh: source.refresh,
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      if (closed) return () => undefined;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close: () => {
      if (closed) return;
      closed = true;
      listeners.clear();
      source.close();
      context.handles.delete(handle);
      context.live.delete(observation);
    },
  };
  context.handles.add(handle);
  context.live.add(observation);
  return handle;
}

type SnapshotSource = { refresh(): Promise<void>; close(): void };

type SourceState =
  | { status: "idle" }
  | {
      status: "subscribed";
      subscriptionId: string;
      settlePending: (() => void) | null;
    }
  | { status: "closed" };

function pushSource<T>(
  context: ObservationContext,
  method: string,
  payload: () => unknown,
  accept: (requestKey: string, next: QuerySnapshot<T>) => void,
  fail: () => void,
): SnapshotSource {
  const router = context.push;
  let state: SourceState = { status: "idle" };

  const transition = (next: SourceState) => {
    state = next;
  };

  // A changed payload (loadMore) replaces the subscription; the promise
  // settles once the host delivers its first snapshot, or when it is
  // replaced or closed first.
  const refresh = () => {
    if (state.status === "closed" || router.isClosed()) {
      return Promise.resolve();
    }
    if (state.status === "subscribed") {
      state.settlePending?.();
      router.unsubscribe(state.subscriptionId);
    }
    const request = payload();
    const requestKey = JSON.stringify(request);
    const id = context.requestId();
    return new Promise<void>((resolve) => {
      transition({
        status: "subscribed",
        subscriptionId: id,
        settlePending: resolve,
      });
      router.subscribe(
        id,
        context.envelope(method, request),
        (next) => {
          if (state.status !== "subscribed" || state.subscriptionId !== id) {
            return;
          }
          state.settlePending = null;
          try {
            accept(requestKey, next as QuerySnapshot<T>);
          } finally {
            resolve();
          }
        },
        () => {
          try {
            if (state.status === "subscribed" && state.subscriptionId === id) {
              state.settlePending = null;
              fail();
            }
          } finally {
            resolve();
          }
        },
      );
    });
  };

  refresh().catch(() => undefined);
  return {
    refresh,
    close() {
      if (state.status === "closed") return;
      if (state.status === "subscribed") {
        state.settlePending?.();
        router.unsubscribe(state.subscriptionId);
      }
      transition({ status: "closed" });
    },
  };
}

type SubscribingRoute = {
  status: "subscribing";
  onSnapshot: (snapshot: unknown) => void;
  onError: () => void;
};

type RouteState =
  | SubscribingRoute
  | {
      status: "active";
      onSnapshot: (snapshot: unknown) => void;
    }
  | {
      // Unsubscribe requested while transport.subscribe is still in flight;
      // defer transport.unsubscribe until subscribe resolves so host ordering
      // cannot leak an active subscription.
      status: "cancelling";
      from: SubscribingRoute;
    };

type RouterState =
  | {
      status: "open";
      routes: Map<string, RouteState>;
      stopListening: () => void;
    }
  | { status: "closed" };

function createPushRouter(transport: MailIpcPushTransport) {
  const routes = new Map<string, RouteState>();
  let state: RouterState = {
    status: "open",
    routes,
    stopListening: () => undefined,
  };
  state.stopListening = transport.onSnapshot((event) => {
    if (state.status !== "open") return;
    const entry = state.routes.get(event.subscriptionId);
    if (
      entry &&
      (entry.status === "subscribing" || entry.status === "active")
    ) {
      entry.onSnapshot(event.snapshot);
    }
  });

  const transition = (next: RouterState) => {
    state = next;
  };

  return {
    isClosed() {
      return state.status === "closed";
    },
    subscribe(
      subscriptionId: string,
      request: unknown,
      onSnapshot: (snapshot: unknown) => void,
      onError: () => void,
    ) {
      if (state.status !== "open") return;
      // Routed before subscribing so the host's first snapshot is never lost.
      const entry: SubscribingRoute = {
        status: "subscribing",
        onSnapshot,
        onError,
      };
      state.routes.set(subscriptionId, entry);
      transport
        .subscribe({ subscriptionId, request })
        .then((response) => {
          const ok = (response as { status?: string })?.status === "ok";
          if (state.status !== "open") {
            if (ok) {
              transport.unsubscribe(subscriptionId).catch(() => undefined);
            }
            return;
          }
          const current = state.routes.get(subscriptionId);
          if (current !== entry) {
            const cancelledThis =
              current?.status === "cancelling" && current.from === entry;
            if (cancelledThis) {
              state.routes.delete(subscriptionId);
            }
            if (ok && (!current || cancelledThis)) {
              transport.unsubscribe(subscriptionId).catch(() => undefined);
            }
            return;
          }
          if (!ok) {
            state.routes.delete(subscriptionId);
            entry.onError();
            return;
          }
          state.routes.set(subscriptionId, {
            status: "active",
            onSnapshot: entry.onSnapshot,
          });
        })
        .catch(() => {
          if (state.status !== "open") {
            transport.unsubscribe(subscriptionId).catch(() => undefined);
            return;
          }
          const current = state.routes.get(subscriptionId);
          const cancelledThis =
            current?.status === "cancelling" && current.from === entry;
          if (!current || current === entry || cancelledThis) {
            // Best-effort host cleanup in case transport.subscribe registered
            // before its response rejected.
            transport.unsubscribe(subscriptionId).catch(() => undefined);
          }
          if (current === entry) {
            state.routes.delete(subscriptionId);
            entry.onError();
          } else if (cancelledThis) {
            state.routes.delete(subscriptionId);
          }
        });
    },
    unsubscribe(subscriptionId: string) {
      if (state.status !== "open") return;
      const entry = state.routes.get(subscriptionId);
      if (!entry) return;
      if (entry.status === "subscribing") {
        state.routes.set(subscriptionId, { status: "cancelling", from: entry });
        return;
      }
      if (entry.status === "active") {
        state.routes.delete(subscriptionId);
        transport.unsubscribe(subscriptionId).catch(() => undefined);
      }
    },
    close() {
      if (state.status !== "open") return;
      for (const [subscriptionId, entry] of state.routes) {
        if (entry.status === "active") {
          transport.unsubscribe(subscriptionId).catch(() => undefined);
        }
      }
      state.routes.clear();
      state.stopListening();
      transition({ status: "closed" });
    },
  };
}

function observeMailboxWindow(
  context: ObservationContext,
  query: Parameters<MailClient["observeMailbox"]>[0],
): MailboxWindowHandle {
  let pageCount = 1;
  const handle = observeSnapshot(context, "observeMailboxWindow", () => ({
    query,
    pageCount,
  })) as RefreshableQueryHandle<MailboxView> & MailboxWindowHandle;
  handle.loadMore = async () => {
    pageCount += 1;
    await handle.refresh();
  };
  return handle;
}

type RefreshableQueryHandle<T> = QueryHandle<T> & {
  refresh(): Promise<void>;
};

function defaultRequestId() {
  const cryptoObj = globalThis.crypto;
  if (typeof cryptoObj?.randomUUID === "function")
    return cryptoObj.randomUUID();
  throw new Error("createMailIpcClient requires options.requestId");
}

function sameSnapshot<T>(left: QuerySnapshot<T>, right: QuerySnapshot<T>) {
  return (
    left.status === right.status &&
    left.refreshing === right.refreshing &&
    (left.error?.code ?? null) === (right.error?.code ?? null) &&
    left.revision !== null &&
    right.revision !== null &&
    revisionEquals(left.revision, right.revision) &&
    // Runtime query state (such as searchStatus) can change without a DB write.
    jsonEqual(left.data, right.data)
  );
}

function jsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (
    typeof left !== "object" ||
    typeof right !== "object" ||
    left === null ||
    right === null
  ) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
      if (!jsonEqual(left[i], right[i])) return false;
    }
    return true;
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj);
  if (leftKeys.length !== Object.keys(rightObj).length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(rightObj, key)) return false;
    if (!jsonEqual(leftObj[key], rightObj[key])) return false;
  }
  return true;
}
