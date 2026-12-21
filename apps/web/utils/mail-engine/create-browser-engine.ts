import type { MailEngine, WorkAdmission } from "@inboxzero/mail-core/engine";
import type {
  MailboxView,
  QueryHandle,
  QuerySnapshot,
} from "@inboxzero/mail-core/queries";
import {
  pageConnectivityOnline,
  readPageMaxPendingOperations,
  requestSyncUnlessOffline,
  type BrowserEngineStart,
  type WorkerObserveKind,
  type WorkerRequest,
  type WorkerResponse,
} from "@/utils/mail-engine/worker-protocol";
import { MailEngineStartupError } from "./startup-error";

export type BrowserMailEngine = MailEngine & {
  ensureAccount(input: {
    accountId: string;
    provider: "google" | "microsoft";
    generation?: string;
  }): Promise<void>;
};

export async function createBrowserMailEngine(
  input: BrowserEngineStart,
): Promise<BrowserMailEngine> {
  // A failed SAH pool installation is cached by SQLite. Retry in a fresh
  // worker so partial pools and their handles cannot survive the attempt.
  for (let attempt = 0; ; attempt++) {
    try {
      return await startBrowserMailEngine(input);
    } catch (error) {
      if (
        !(error instanceof MailEngineStartupError) ||
        error.stage !== "opfs-open" ||
        !["NoModificationAllowedError", "InvalidStateError"].includes(
          error.name,
        ) ||
        attempt === 7
      ) {
        throw error;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(50 * 2 ** attempt, 1000)),
      );
    }
  }
}

type PendingWaiter = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

type WorkerObservation = {
  queryKey: string;
  snapshot: QuerySnapshot<unknown>;
  listeners: Set<() => void>;
};

type BrowserEngineState =
  | {
      status: "starting";
      worker: Worker;
      pending: Map<string, PendingWaiter>;
      observations: Map<string, WorkerObservation>;
      startupTimer: ReturnType<typeof setTimeout> | undefined;
    }
  | {
      status: "ready";
      worker: Worker;
      pending: Map<string, PendingWaiter>;
      observations: Map<string, WorkerObservation>;
    }
  | {
      status: "closing";
      worker: Worker;
      pending: Map<string, PendingWaiter>;
      observations: Map<string, WorkerObservation>;
      closeTimer: ReturnType<typeof setTimeout> | undefined;
      closePromise: Promise<void>;
    }
  | {
      status: "closed";
      error: Error;
    };

type BrowserEngineEvent =
  | { type: "started" }
  | { type: "terminate"; error: Error }
  | { type: "close" };

async function startBrowserMailEngine(
  input: BrowserEngineStart,
): Promise<BrowserMailEngine> {
  let worker: Worker;
  try {
    worker = new Worker(new URL("./engine-worker.ts", import.meta.url), {
      type: "module",
    });
  } catch (error) {
    throw new MailEngineStartupError("worker-load", error);
  }

  let state: BrowserEngineState = {
    status: "starting",
    worker,
    pending: new Map(),
    observations: new Map(),
    startupTimer: undefined,
  };

  function postWorkerRequest(
    activeWorker: Worker,
    pending: Map<string, PendingWaiter>,
    message: WorkerRequest,
  ) {
    return new Promise((resolve, reject) => {
      pending.set(message.id, { resolve, reject });
      activeWorker.postMessage(message);
    });
  }

  function transition(event: BrowserEngineEvent): Promise<void> | undefined {
    if (event.type === "started") {
      if (state.status !== "starting") return;
      clearTimeout(state.startupTimer);
      state = {
        status: "ready",
        worker: state.worker,
        pending: state.pending,
        observations: state.observations,
      };
      return;
    }

    if (event.type === "terminate") {
      if (state.status === "closed") return;
      const previous = state;
      state = { status: "closed", error: event.error };
      if (previous.status === "starting") clearTimeout(previous.startupTimer);
      if (previous.status === "closing") clearTimeout(previous.closeTimer);
      for (const waiter of previous.pending.values()) {
        waiter.reject(event.error);
      }
      previous.pending.clear();
      previous.observations.clear();
      // SAHPool keeps OPFS handles until the worker is gone, even if the
      // graceful close RPC fails.
      previous.worker.terminate();
      return;
    }

    if (state.status === "closed") return Promise.resolve();
    if (state.status === "closing") return state.closePromise;
    const previous = state;
    const closedError = new Error("Mail engine is closed");
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const closePromise = Promise.race([
      postWorkerRequest(previous.worker, previous.pending, {
        id: crypto.randomUUID(),
        type: "close",
      }).catch(() => undefined),
      new Promise<void>((resolve) => {
        closeTimer = setTimeout(resolve, 1000);
      }),
    ]).then(() => {
      transition({ type: "terminate", error: closedError });
    });
    state = {
      status: "closing",
      worker: previous.worker,
      pending: previous.pending,
      observations: previous.observations,
      closeTimer,
      closePromise,
    };
    return closePromise;
  }

  worker.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
    if (state.status === "closed") return;
    const message = event.data;
    if (message.type === "snapshot") {
      const observation = state.observations.get(message.handleId);
      if (!observation) return;
      observation.snapshot = message.snapshot;
      for (const listener of observation.listeners) listener();
      return;
    }
    const waiter = state.pending.get(message.id);
    if (!waiter) return;
    state.pending.delete(message.id);
    if (message.type === "ok") {
      waiter.resolve(message.value);
    } else {
      const error = new Error(message.message);
      error.name = message.errorName ?? "Error";
      waiter.reject(
        message.stage
          ? new MailEngineStartupError(message.stage, error)
          : error,
      );
    }
  });
  worker.addEventListener("error", (event) => {
    transition({
      type: "terminate",
      error: new MailEngineStartupError(
        "worker-load",
        new Error(event.message || "mail engine worker failed"),
      ),
    });
  });

  try {
    await Promise.race([
      postWorkerRequest(state.worker, state.pending, {
        id: crypto.randomUUID(),
        type: "start",
        input: {
          ...input,
          maxPendingOperations:
            input.maxPendingOperations ?? readPageMaxPendingOperations(),
        },
      }),
      new Promise<never>((_, reject) => {
        if (state.status !== "starting") return;
        state.startupTimer = setTimeout(
          () =>
            reject(
              new MailEngineStartupError(
                "worker-start",
                new Error("Mail engine worker startup timed out"),
              ),
            ),
          30_000,
        );
      }),
    ]);
    transition({ type: "started" });
  } catch (error) {
    const startupError =
      error instanceof MailEngineStartupError
        ? error
        : new MailEngineStartupError("worker-start", error);
    transition({ type: "terminate", error: startupError });
    throw startupError;
  }

  function sendRequest(message: WorkerRequest) {
    if (state.status !== "ready") {
      return Promise.reject(
        state.status === "closed"
          ? state.error
          : new Error("Mail engine is closing"),
      );
    }
    return postWorkerRequest(state.worker, state.pending, message);
  }

  function callWorker<T>(method: string, args: unknown[]) {
    return sendRequest({
      id: crypto.randomUUID(),
      type: "call",
      method,
      args,
    }) as Promise<T>;
  }

  function observe<T>(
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
    if (state.status !== "ready") {
      return {
        handleId,
        getSnapshot: () => initialSnapshot as QuerySnapshot<T>,
        subscribe: () => () => {},
        close: () => {},
      };
    }
    const queryKey = JSON.stringify([kind, args]);
    // An identical query already being observed, such as a conversation warmed
    // ahead of opening, has the answer the worker is about to send. Starting
    // from it lets the new observer render without waiting for the round trip.
    // Mailbox windows have independent pagination state in the worker.
    const seed =
      kind === "mailboxWindow"
        ? undefined
        : [...state.observations.values()].find(
            (other) =>
              other.queryKey === queryKey && other.snapshot.status === "ready",
          );
    const observation: WorkerObservation = {
      queryKey,
      snapshot: seed?.snapshot ?? initialSnapshot,
      listeners: new Set<() => void>(),
    };
    state.observations.set(handleId, observation);
    sendRequest({
      id: crypto.randomUUID(),
      type: "observe",
      kind,
      handleId,
      args,
    }).catch(() => undefined);
    return {
      handleId,
      getSnapshot: () => observation.snapshot as QuerySnapshot<T>,
      subscribe: (listener) => {
        if (state.status !== "ready") return () => {};
        observation.listeners.add(listener);
        return () => observation.listeners.delete(listener);
      },
      close: () => {
        if (state.status !== "ready") return;
        if (!state.observations.delete(handleId)) return;
        sendRequest({
          id: crypto.randomUUID(),
          type: "unobserve",
          handleId,
        }).catch(() => undefined);
      },
    };
  }

  return {
    queryContactSuggestions: (query) =>
      callWorker("queryContactSuggestions", [query]),
    observeMailbox: (query) => observe("mailbox", [query]),
    observeMailboxCounts: (query) => observe("mailboxCounts", [query]),
    observeMailboxWindow: (query) => {
      const handle = observe<MailboxView>("mailboxWindow", [query]);
      return {
        ...handle,
        loadMore: () =>
          sendRequest({
            id: crypto.randomUUID(),
            type: "loadMore",
            handleId: handle.handleId,
          }) as Promise<void>,
      };
    },
    observeConversation: (key, page) => observe("conversation", [key, page]),
    observeOperation: (key) => observe("operation", [key]),
    submitMetadata: (payload) => callWorker("submitMetadata", [payload]),
    submitConversations: (payload) =>
      callWorker("submitConversations", [payload]),
    saveDraft: (payload) => callWorker("saveDraft", [payload]),
    readDraft: (payload) => callWorker("readDraft", [payload]),
    listDrafts: (accountId) => callWorker("listDrafts", [accountId]),
    submitSend: (payload) => callWorker("submitSend", [payload]),
    cancelOperation: (payload) => callWorker("cancelOperation", [payload]),
    requestSync: (accountIds) =>
      requestSyncUnlessOffline(pageConnectivityOnline(), () =>
        callWorker<WorkAdmission>("requestSync", [accountIds]),
      ),
    ensureAccount: (account) => callWorker<void>("ensureAccount", [account]),
    ensureMessageContent: (key) => callWorker("ensureMessageContent", [key]),
    getDiagnostics: (accountId) => callWorker("getDiagnostics", [accountId]),
    purgeAccount: (accountId) => callWorker("purgeAccount", [accountId]),
    retainAccounts: (accountIds) =>
      callWorker<void>("retainAccounts", [accountIds]),
    inspect: () => callWorker("inspect", []),
    getSyncFreshness: () => callWorker("getSyncFreshness", []),
    runUntil: (deadlineMs) => callWorker("runUntil", [deadlineMs]),
    close: () => transition({ type: "close" }) ?? Promise.resolve(),
  };
}
