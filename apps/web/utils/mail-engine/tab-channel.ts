import type { MailClient, WorkAdmission } from "@inboxzero/mail-core/engine";
import type {
  MailboxView,
  QueryHandle,
  QuerySnapshot,
} from "@inboxzero/mail-core/queries";
import {
  shouldFollowerAcceptTabMessage,
  shouldOwnerHandleTabMessage,
  tabFollowerOnOwner,
} from "@/utils/mail-engine/tab-session-policy";
import {
  observeByKind,
  pageConnectivityOnline,
  requestSyncUnlessOffline,
  type WorkerObserveKind,
} from "@/utils/mail-engine/worker-protocol";

export const MAIL_ENGINE_OWNER_LOCK = "inbox-zero:mail-engine-owner";
export const MAIL_ENGINE_TAB_CHANNEL = "inbox-zero:mail-engine-tabs";

export type TabMailMessage =
  | {
      type: "hello";
      accountId: string;
      provider?: "google" | "microsoft";
    }
  | { type: "ready" }
  | { type: "owner"; accountId: string; ownerId: string; fenced?: true }
  | {
      type: "call";
      id: string;
      accountId: string;
      ownerId?: string;
      method: string;
      args: unknown[];
    }
  | {
      type: "observe";
      id: string;
      accountId: string;
      ownerId: string;
      handleId: string;
      kind: WorkerObserveKind;
      args: unknown[];
    }
  | { type: "loadMore"; id: string; ownerId?: string; handleId: string }
  | { type: "unobserve"; id: string; ownerId: string; handleId: string }
  | { type: "ok"; id: string; ownerId: string; value?: unknown }
  | { type: "error"; id: string; ownerId: string; message: string }
  | {
      type: "snapshot";
      ownerId: string;
      handleId: string;
      snapshot: QuerySnapshot<unknown>;
    };

export type TabMailBus = {
  post(message: TabMailMessage): void;
  subscribe(listener: (message: TabMailMessage) => void): () => void;
};

export function createMemoryTabBus(): TabMailBus {
  const listeners = new Set<(message: TabMailMessage) => void>();
  return {
    post(message) {
      for (const listener of [...listeners]) listener(message);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

type TabOwnerHandle = {
  close: () => void;
  loadMore?: () => Promise<void>;
};

type TabOwnerState =
  | {
      status: "active";
      ownerId: string;
      handles: Map<string, TabOwnerHandle>;
    }
  | { status: "stopped" };

type PendingWaiter = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

type QueuedFollowerRequest = {
  id: string;
  message: Extract<TabMailMessage, { type: "call" | "loadMore" }>;
  waiter: PendingWaiter;
};

type FollowerObservation = {
  kind: WorkerObserveKind;
  args: unknown[];
  snapshot: QuerySnapshot<unknown>;
  listeners: Set<() => void>;
};

type TabFollowerState =
  | {
      status: "connecting";
      queued: QueuedFollowerRequest[];
      observations: Map<string, FollowerObservation>;
    }
  | {
      status: "connected";
      ownerId: string;
      ownerFenced: boolean;
      pending: Map<string, PendingWaiter>;
      observations: Map<string, FollowerObservation>;
    }
  | { status: "disposed" };

type TabFollowerEvent =
  | { type: "owner"; ownerId: string; fenced: boolean }
  | { type: "dispose" };

export function bindTabMailOwner(input: {
  client: MailClient;
  bus: TabMailBus;
  ensureAccount?: (input: {
    accountId: string;
    provider: "google" | "microsoft";
  }) => Promise<void>;
}): () => void {
  let state: TabOwnerState = {
    status: "active",
    ownerId: crypto.randomUUID(),
    handles: new Map(),
  };

  function postIfActive(message: TabMailMessage) {
    if (state.status === "active") input.bus.post(message);
  }

  const unsubscribe = input.bus.subscribe((message) => {
    if (state.status !== "active") return;
    if (message.type === "hello") {
      announceOwner(
        input,
        message,
        state.ownerId,
        () => state.status === "active",
      );
      return;
    }
    if (message.type === "loadMore") {
      if (!shouldOwnerHandleTabMessage(state.ownerId, message.ownerId)) return;
      const ownerId = state.ownerId;
      const handle = state.handles.get(message.handleId);
      if (!handle?.loadMore) {
        postIfActive({
          type: "error",
          id: message.id,
          ownerId,
          message: "mailbox_window_unavailable",
        });
        return;
      }
      handle
        .loadMore()
        .then(() => postIfActive({ type: "ok", id: message.id, ownerId }))
        .catch((error) =>
          postIfActive({
            type: "error",
            id: message.id,
            ownerId,
            message: error instanceof Error ? error.message : "owner_error",
          }),
        );
      return;
    }
    if (message.type === "unobserve") {
      if (!shouldOwnerHandleTabMessage(state.ownerId, message.ownerId)) return;
      state.handles.get(message.handleId)?.close();
      state.handles.delete(message.handleId);
      postIfActive({ type: "ok", id: message.id, ownerId: state.ownerId });
      return;
    }
    if (message.type === "observe") {
      if (!shouldOwnerHandleTabMessage(state.ownerId, message.ownerId)) return;
      const ownerId = state.ownerId;
      state.handles.get(message.handleId)?.close();
      const observed = observeByKind(input.client, message.kind, message.args);
      state.handles.set(message.handleId, observed);
      observed.subscribe(() => {
        postIfActive({
          type: "snapshot",
          ownerId,
          handleId: message.handleId,
          snapshot: observed.getSnapshot(),
        });
      });
      postIfActive({
        type: "snapshot",
        ownerId,
        handleId: message.handleId,
        snapshot: observed.getSnapshot(),
      });
      postIfActive({ type: "ok", id: message.id, ownerId });
      return;
    }
    if (message.type !== "call") return;
    if (!shouldOwnerHandleTabMessage(state.ownerId, message.ownerId)) return;
    const ownerId = state.ownerId;
    const method = input.client[message.method as keyof MailClient];
    if (typeof method !== "function") {
      postIfActive({
        type: "error",
        id: message.id,
        ownerId,
        message: `unsupported method ${message.method}`,
      });
      return;
    }
    (method as (...args: unknown[]) => Promise<unknown>)
      .apply(input.client, message.args)
      .then((value) =>
        postIfActive({ type: "ok", id: message.id, ownerId, value }),
      )
      .catch((error) =>
        postIfActive({
          type: "error",
          id: message.id,
          ownerId,
          message: error instanceof Error ? error.message : "owner_error",
        }),
      );
  });

  return () => {
    if (state.status !== "active") return;
    const { handles } = state;
    state = { status: "stopped" };
    unsubscribe();
    for (const handle of handles.values()) handle.close();
    handles.clear();
  };
}

const followerDisposers = new WeakMap<MailClient, () => void>();

export function disposeTabFollowerClient(client: MailClient) {
  followerDisposers.get(client)?.();
}

export function createTabFollowerClient(input: {
  accountId: string;
  provider?: "google" | "microsoft";
  bus: TabMailBus;
}): MailClient {
  let state: TabFollowerState = {
    status: "connecting",
    queued: [],
    observations: new Map(),
  };

  const announce = () => {
    if (state.status === "disposed") return;
    input.bus.post({
      type: "hello",
      accountId: input.accountId,
      provider: input.provider,
    });
  };

  function postObserve(
    ownerId: string,
    handleId: string,
    observation: FollowerObservation,
  ) {
    input.bus.post({
      type: "observe",
      id: crypto.randomUUID(),
      accountId: input.accountId,
      ownerId,
      handleId,
      kind: observation.kind,
      args: observation.args,
    });
  }

  function transition(event: TabFollowerEvent) {
    if (state.status === "disposed") return;
    if (event.type === "dispose") {
      const previous = state;
      state = { status: "disposed" };
      unsubscribe();
      if (previous.status === "connected") {
        for (const handleId of previous.observations.keys()) {
          input.bus.post({
            type: "unobserve",
            id: crypto.randomUUID(),
            ownerId: previous.ownerId,
            handleId,
          });
        }
      }
      previous.observations.clear();
      const closedError = new Error("channel_closed");
      if (previous.status === "connecting") {
        for (const request of previous.queued) {
          request.waiter.reject(closedError);
        }
        previous.queued.length = 0;
      } else {
        for (const waiter of previous.pending.values()) {
          waiter.reject(closedError);
        }
        previous.pending.clear();
      }
      return;
    }

    const decision = tabFollowerOnOwner(
      state.status,
      state.status === "connected" ? state.ownerId : null,
      event.ownerId,
    );
    if (decision === "ignore") return;

    if (decision === "handover" && state.status === "connected") {
      const handoverError = new Error("owner_changed");
      for (const waiter of state.pending.values()) {
        waiter.reject(handoverError);
      }
      state.pending.clear();
      const observations = state.observations;
      state = {
        status: "connected",
        ownerId: event.ownerId,
        ownerFenced: event.fenced,
        pending: new Map(),
        observations,
      };
      for (const [handleId, observation] of observations) {
        postObserve(event.ownerId, handleId, observation);
      }
      return;
    }

    if (state.status !== "connecting") return;
    const { queued, observations } = state;
    const pending = new Map<string, PendingWaiter>();
    state = {
      status: "connected",
      ownerId: event.ownerId,
      ownerFenced: event.fenced,
      pending,
      observations,
    };
    for (const [handleId, observation] of observations) {
      postObserve(event.ownerId, handleId, observation);
    }
    for (const request of queued) {
      pending.set(request.id, request.waiter);
      input.bus.post({ ...request.message, ownerId: event.ownerId });
    }
  }

  const unsubscribe = input.bus.subscribe((message) => {
    if (state.status === "disposed") return;
    if (message.type === "ready") {
      announce();
      return;
    }
    if (message.type === "owner" && message.accountId === input.accountId) {
      transition({
        type: "owner",
        ownerId: message.ownerId,
        fenced: message.fenced === true,
      });
      return;
    }
    const connectedOwnerId =
      state.status === "connected" ? state.ownerId : null;
    const ownerFenced =
      state.status === "connected" ? state.ownerFenced : false;
    if (message.type === "snapshot") {
      if (
        !shouldFollowerAcceptTabMessage(
          connectedOwnerId,
          ownerFenced,
          message.ownerId,
        )
      )
        return;
      const observation = state.observations.get(message.handleId);
      if (!observation) return;
      observation.snapshot = message.snapshot;
      for (const listener of observation.listeners) listener();
      return;
    }
    if (message.type !== "ok" && message.type !== "error") return;
    if (
      !shouldFollowerAcceptTabMessage(
        connectedOwnerId,
        ownerFenced,
        message.ownerId,
      )
    )
      return;
    if (state.status !== "connected") return;
    const waiter = state.pending.get(message.id);
    if (!waiter) return;
    state.pending.delete(message.id);
    if (message.type === "ok") waiter.resolve(message.value);
    else waiter.reject(new Error(message.message));
  });
  announce();

  function sendRequest(
    message: Extract<TabMailMessage, { type: "call" | "loadMore" }>,
  ) {
    if (state.status === "disposed") {
      return Promise.reject(new Error("channel_closed"));
    }
    return new Promise((resolve, reject) => {
      const waiter: PendingWaiter = { resolve, reject };
      if (state.status === "connecting") {
        state.queued.push({ id: message.id, message, waiter });
        return;
      }
      if (state.status === "connected") {
        state.pending.set(message.id, waiter);
        input.bus.post({ ...message, ownerId: state.ownerId });
        return;
      }
      reject(new Error("channel_closed"));
    });
  }

  function call(method: string, args: unknown[]) {
    return sendRequest({
      type: "call",
      id: crypto.randomUUID(),
      accountId: input.accountId,
      method,
      args,
    });
  }

  function loadMoreRemote(handleId: string) {
    return sendRequest({
      type: "loadMore",
      id: crypto.randomUUID(),
      handleId,
    }).then(() => undefined);
  }

  function observeRemote<T>(
    kind: WorkerObserveKind,
    args: unknown[],
  ): QueryHandle<T> & { handleId: string } {
    const handleId = crypto.randomUUID();
    const initialSnapshot: QuerySnapshot<unknown> = {
      status: "loading",
      revision: null,
      data: null,
      refreshing: true,
      error: null,
    };
    if (state.status === "disposed") {
      return {
        handleId,
        getSnapshot: () => initialSnapshot as QuerySnapshot<T>,
        subscribe: () => () => {},
        close: () => {},
      };
    }
    const observation: FollowerObservation = {
      kind,
      args,
      snapshot: initialSnapshot,
      listeners: new Set<() => void>(),
    };
    state.observations.set(handleId, observation);
    if (state.status === "connected") {
      postObserve(state.ownerId, handleId, observation);
    }
    return {
      handleId,
      getSnapshot: () => observation.snapshot as QuerySnapshot<T>,
      subscribe: (listener) => {
        if (state.status === "disposed") return () => {};
        observation.listeners.add(listener);
        return () => observation.listeners.delete(listener);
      },
      close: () => {
        if (state.status === "disposed") return;
        if (!state.observations.delete(handleId)) return;
        if (state.status === "connected") {
          input.bus.post({
            type: "unobserve",
            id: crypto.randomUUID(),
            ownerId: state.ownerId,
            handleId,
          });
        }
      },
    };
  }

  const client: MailClient = {
    queryContactSuggestions: (query) =>
      call("queryContactSuggestions", [query]) as never,
    observeMailbox: (query) => observeRemote("mailbox", [query]),
    observeMailboxCounts: (query) => observeRemote("mailboxCounts", [query]),
    observeMailboxWindow: (query) => {
      const handle = observeRemote<MailboxView>("mailboxWindow", [query]);
      return {
        ...handle,
        loadMore: () => loadMoreRemote(handle.handleId),
      };
    },
    observeConversation: (key, page) =>
      observeRemote("conversation", [key, page]),
    observeOperation: (key) => observeRemote("operation", [key]),
    submitMetadata: (payload) => call("submitMetadata", [payload]) as never,
    submitConversations: (payload) =>
      call("submitConversations", [payload]) as never,
    saveDraft: (payload) => call("saveDraft", [payload]) as never,
    readDraft: (payload) => call("readDraft", [payload]) as never,
    listDrafts: (accountId) => call("listDrafts", [accountId]) as never,
    submitSend: (payload) => call("submitSend", [payload]) as never,
    cancelOperation: (payload) => call("cancelOperation", [payload]) as never,
    requestSync: (accountIds) =>
      requestSyncUnlessOffline(
        pageConnectivityOnline(),
        () => call("requestSync", [accountIds]) as Promise<WorkAdmission>,
      ),
    ensureMessageContent: (key) => call("ensureMessageContent", [key]) as never,
    async getDiagnostics(accountId) {
      return call("getDiagnostics", [accountId]) as never;
    },
    async purgeAccount(accountId) {
      return call("purgeAccount", [accountId]) as never;
    },
    async retainAccounts(accountIds) {
      await call("retainAccounts", [accountIds]);
    },
  };
  followerDisposers.set(client, () => {
    transition({ type: "dispose" });
    followerDisposers.delete(client);
  });
  return client;
}

export function createBroadcastTabBus(channel: BroadcastChannel): TabMailBus {
  return {
    post(message) {
      try {
        channel.postMessage(message);
      } catch {
        // Owner/follower effects close the channel on unmount; pending
        // hello/observe replies must not throw into React.
      }
    },
    subscribe(listener) {
      const handler = (event: MessageEvent<TabMailMessage>) => {
        listener(event.data);
      };
      channel.addEventListener("message", handler);
      return () => channel.removeEventListener("message", handler);
    },
  };
}

function announceOwner(
  input: {
    bus: TabMailBus;
    ensureAccount?: (account: {
      accountId: string;
      provider: "google" | "microsoft";
    }) => Promise<void>;
  },
  message: Extract<TabMailMessage, { type: "hello" }>,
  ownerId: string,
  isActive: () => boolean,
) {
  const postOwner = () => {
    if (!isActive()) return;
    input.bus.post({
      type: "owner",
      accountId: message.accountId,
      ownerId,
      fenced: true,
    });
  };
  if (!message.provider || !input.ensureAccount) {
    postOwner();
    return;
  }
  input
    .ensureAccount({
      accountId: message.accountId,
      provider: message.provider,
    })
    .then(postOwner)
    .catch(() => undefined);
}
