import { randomUUID } from "node:crypto";
import type { MailSyncFreshness } from "@inboxzero/mail-core/engine";
import {
  createDurationRecorder,
  type DurationSummary,
  startEventLoopDelayMonitor,
} from "../health";
import { newMailFromSyncPage } from "../mail-notifications";
import { isTransientNetworkError } from "../network-errors";
import { createRoutedBackendPorts } from "./backend";
import { followMailboxSignal } from "./mailbox-signals";
import { createDesktopMailOwner, type DesktopMailOwner } from "./owner";
import { createOriginMailRequest } from "./request";
import { createSlowSqliteQueryLogger, type SlowSqliteQuery } from "./sqlite";

// Under the host's health timeout, leaving room for the reply.
const SYNC_FRESHNESS_TIMEOUT_MS = 1000;
const SLOW_QUERY_FLUSH_TIMEOUT_MS = 500;

export type MainToChildMessage =
  | {
      type: "start";
      id: string;
      databasePath: string;
      origin: string;
      client?: string;
    }
  | { type: "ipc"; id: string; payload: unknown }
  | { type: "subscribe"; subscriptionId: string; payload: unknown }
  | { type: "unsubscribe"; subscriptionId: string }
  | { type: "recover"; id: string }
  | { type: "close"; id: string }
  | { type: "health"; id: string }
  | { type: "cookieHeader"; requestId: string; cookieHeader: string };

export type ChildToMainMessage =
  | { type: "reply"; id: string; status: "ok"; result: unknown }
  | { type: "reply"; id: string; status: "error"; message: string }
  | { type: "snapshot"; subscriptionId: string; snapshot: unknown }
  | { type: "newMail"; payload: ReturnType<typeof newMailFromSyncPage> }
  | { type: "engineError"; message: string; stack?: string }
  | { type: "cookieHeaderRequest"; requestId: string; url: string };

export type ChildHealth = {
  eventLoopDelayMs: DurationSummary | null;
  /** From the call, so including time queued behind other transactions. */
  sqliteReadMs: DurationSummary | null;
  sqliteWriteMs: DurationSummary | null;
  /** Archive, star, send and other commands, until accepted and shown in open views. */
  mailCommandMs: DurationSummary | null;
  /** One entry per local account, with no account ids. Null before the engine starts. */
  mailSync: MailSyncFreshness[] | null;
  /** Recent SQLite statements that exceeded the slow-query threshold. */
  slowSqliteQueries: SlowSqliteQuery[];
};

type RuntimeState =
  | { kind: "idle" }
  | {
      kind: "starting";
      closeRequested: boolean;
      closeDone: Promise<void> | null;
      resolveCloseDone?: () => void;
    }
  | { kind: "running"; owner: DesktopMailOwner }
  | { kind: "closing"; done: Promise<void> }
  | { kind: "closed" };

/**
 * Owns SQLite and the engine loop in the mail utility process, so long
 * synchronous database work never blocks the main process's window input.
 */
export function createUtilityChildRuntime(
  post: (message: ChildToMainMessage) => void,
) {
  let state: RuntimeState = { kind: "idle" };
  const subscriptions = new Map<string, () => void>();
  const cookieRequests = new Map<
    string,
    {
      resolve: (cookieHeader: string) => void;
      reject: (error: Error) => void;
    }
  >();
  const eventLoopDelay = startEventLoopDelayMonitor();
  const sqliteReads = createDurationRecorder();
  const sqliteWrites = createDurationRecorder();
  const mailCommands = createDurationRecorder();
  let slowSqliteQueries: ReturnType<typeof createSlowSqliteQueryLogger> | null =
    null;

  // Session cookies stay in the main process; it answers per request.
  function requestCookieHeader(url: string) {
    if (
      state.kind === "closing" ||
      state.kind === "closed" ||
      (state.kind === "starting" && state.closeRequested)
    ) {
      return Promise.reject(new Error("mail engine is closed"));
    }
    const requestId = randomUUID();
    return new Promise<string>((resolve, reject) => {
      cookieRequests.set(requestId, { resolve, reject });
      post({ type: "cookieHeaderRequest", requestId, url });
    });
  }

  function rejectPendingCookieRequests() {
    for (const pending of cookieRequests.values()) {
      pending.reject(new Error("mail engine is closed"));
    }
    cookieRequests.clear();
  }

  function clearSubscriptions() {
    for (const unsubscribe of subscriptions.values()) unsubscribe();
    subscriptions.clear();
  }

  function requireOwner() {
    switch (state.kind) {
      case "running":
        return state.owner;
      case "closing":
      case "closed":
        throw new Error("mail engine is closed");
      case "idle":
      case "starting":
        throw new Error("mail engine is not started");
    }
  }

  async function health(): Promise<ChildHealth> {
    // Read first and bounded, so a read queued behind a long write cannot
    // push the reply past the host's timeout and lose the drained timings.
    const mailSync =
      state.kind === "running" ? await readSyncFreshness(state.owner) : null;
    return {
      eventLoopDelayMs: eventLoopDelay.drain(),
      sqliteReadMs: sqliteReads.drain(),
      sqliteWriteMs: sqliteWrites.drain(),
      mailCommandMs: mailCommands.drain(),
      mailSync,
      slowSqliteQueries: slowSqliteQueries?.recent() ?? [],
    };
  }

  async function flushSlowSqliteQueries() {
    if (!slowSqliteQueries) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      slowSqliteQueries.flush(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SLOW_QUERY_FLUSH_TIMEOUT_MS);
      }),
    ])
      .catch(() => undefined)
      .finally(() => clearTimeout(timer));
  }

  async function start(
    message: Extract<MainToChildMessage, { type: "start" }>,
  ) {
    if (state.kind === "closing" || state.kind === "closed") {
      throw new Error("mail engine is closed");
    }
    if (state.kind !== "idle") {
      throw new Error("mail engine is already started");
    }

    const starting: Extract<RuntimeState, { kind: "starting" }> = {
      kind: "starting",
      closeRequested: false,
      closeDone: null,
    };
    state = starting;

    const slowQueryLogger = createSlowSqliteQueryLogger(message.databasePath);
    slowSqliteQueries = slowQueryLogger;

    let createdOwner: DesktopMailOwner;
    try {
      createdOwner = await createDesktopMailOwner({
        databasePath: message.databasePath,
        ...createRoutedBackendPorts(
          createOriginMailRequest({
            origin: message.origin,
            client: message.client,
            cookieHeader: requestCookieHeader,
          }),
        ),
        onSyncPageCommitted: (page) => {
          if (state.kind !== "running" || state.owner !== createdOwner) return;
          const payload = newMailFromSyncPage(page);
          if (payload.messages.length) post({ type: "newMail", payload });
        },
        onEngineError: (error) => {
          if (state.kind !== "running" || state.owner !== createdOwner) return;
          if (isTransientNetworkError(error)) return;
          post(engineErrorMessage(error));
        },
        onSqliteTransaction: (kind, durationMs) =>
          (kind === "read" ? sqliteReads : sqliteWrites).record(durationMs),
        onSlowSqliteQuery: (entry) => slowQueryLogger.record(entry),
        followMailboxSignal: (accountId, signal, onChange) =>
          followMailboxSignal({
            origin: message.origin,
            accountId,
            cookieHeader: requestCookieHeader,
            signal,
            onChange,
          }),
      });
    } catch (error) {
      await flushSlowSqliteQueries();
      if (state === starting) {
        if (starting.closeRequested) {
          state = { kind: "closed" };
          starting.resolveCloseDone?.();
        } else {
          state = { kind: "idle" };
        }
      }
      throw error;
    }

    if (starting.closeRequested) {
      clearSubscriptions();
      rejectPendingCookieRequests();
      const done = createdOwner
        .close()
        .finally(() => flushSlowSqliteQueries())
        .finally(() => {
          state = { kind: "closed" };
          starting.resolveCloseDone?.();
        });
      state = { kind: "closing", done };
      await done;
      throw new Error("mail engine is closed");
    }

    state = { kind: "running", owner: createdOwner };
    return null;
  }

  async function close() {
    switch (state.kind) {
      case "closed":
        return null;
      case "closing":
        await state.done;
        return null;
      case "idle":
        clearSubscriptions();
        rejectPendingCookieRequests();
        state = { kind: "closed" };
        return null;
      case "starting": {
        if (!state.closeDone) {
          let resolveCloseDone!: () => void;
          state.closeDone = new Promise<void>((resolve) => {
            resolveCloseDone = resolve;
          });
          state.resolveCloseDone = resolveCloseDone;
          state.closeRequested = true;
          clearSubscriptions();
          rejectPendingCookieRequests();
        }
        await state.closeDone;
        return null;
      }
      case "running": {
        const closingOwner = state.owner;
        clearSubscriptions();
        rejectPendingCookieRequests();
        const done = closingOwner
          .close()
          .finally(() => flushSlowSqliteQueries())
          .finally(() => {
            state = { kind: "closed" };
          });
        state = { kind: "closing", done };
        await done;
        return null;
      }
    }
  }

  async function run(message: MainToChildMessage): Promise<unknown> {
    switch (message.type) {
      case "start":
        return start(message);
      case "ipc": {
        const activeOwner = requireOwner();
        if (!isMailCommand(message.payload)) {
          return activeOwner.handleIpc(message.payload);
        }
        const startedAt = performance.now();
        try {
          return await activeOwner.handleIpc(message.payload);
        } finally {
          mailCommands.record(performance.now() - startedAt);
        }
      }
      case "subscribe": {
        const activeOwner = requireOwner();
        const { subscriptionId } = message;
        subscriptions.get(subscriptionId)?.();
        subscriptions.delete(subscriptionId);
        // Register a placeholder before subscribing so synchronous initial
        // snapshots emitted inside owner.subscribe() are forwarded.
        const placeholder = () => undefined;
        subscriptions.set(subscriptionId, placeholder);
        let unsubscribe: (() => void) | null;
        try {
          unsubscribe = activeOwner.subscribe(message.payload, (snapshot) => {
            if (state.kind !== "running" || !subscriptions.has(subscriptionId))
              return;
            post({ type: "snapshot", subscriptionId, snapshot });
          });
        } catch (error) {
          if (subscriptions.get(subscriptionId) === placeholder) {
            subscriptions.delete(subscriptionId);
          }
          throw error;
        }
        if (
          unsubscribe &&
          state.kind === "running" &&
          subscriptions.get(subscriptionId) === placeholder
        ) {
          subscriptions.set(subscriptionId, unsubscribe);
        } else {
          if (subscriptions.get(subscriptionId) === placeholder) {
            subscriptions.delete(subscriptionId);
          }
          unsubscribe?.();
        }
        return null;
      }
      case "unsubscribe":
        subscriptions.get(message.subscriptionId)?.();
        subscriptions.delete(message.subscriptionId);
        return null;
      case "recover":
        await requireOwner().recover();
        return null;
      case "close":
        return close();
      case "health":
        return health();
      case "cookieHeader":
        cookieRequests.get(message.requestId)?.resolve(message.cookieHeader);
        cookieRequests.delete(message.requestId);
        return null;
      default: {
        const exhaustive: never = message;
        return exhaustive;
      }
    }
  }

  return {
    async handle(message: MainToChildMessage) {
      const id = "id" in message ? message.id : null;
      try {
        const result = await run(message);
        if (id !== null) post({ type: "reply", id, status: "ok", result });
      } catch (error) {
        if (id === null) {
          post(engineErrorMessage(error));
          return;
        }
        post({
          type: "reply",
          id,
          status: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}

function readSyncFreshness(owner: DesktopMailOwner) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    owner.syncFreshness(),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), SYNC_FRESHNESS_TIMEOUT_MS);
    }),
  ])
    .catch(() => null)
    .finally(() => clearTimeout(timer));
}

function isMailCommand(payload: unknown) {
  const method = (payload as { method?: unknown } | null)?.method;
  return (
    method === "submitConversations" ||
    method === "submitMetadata" ||
    method === "submitSend"
  );
}

function engineErrorMessage(error: unknown): ChildToMainMessage {
  return error instanceof Error
    ? { type: "engineError", message: error.message, stack: error.stack }
    : { type: "engineError", message: String(error) };
}
