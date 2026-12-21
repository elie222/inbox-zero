import { randomUUID } from "node:crypto";
import { isObservationRequest, parseMailIpcRequest } from "./ipc";
import type { DesktopMailOwner } from "./owner";
import type {
  ChildHealth,
  ChildToMainMessage,
  MainToChildMessage,
} from "./utility-child";

const RESTART_BASE_DELAY_MS = 1000;
const RESTART_MAX_DELAY_MS = 60_000;
// A child that stayed up this long is treated as healthy again, so a later
// crash restarts quickly instead of inheriting the old backoff.
const STABLE_UPTIME_MS = 60_000;
const CLOSE_TIMEOUT_MS = 5000;
const HEALTH_TIMEOUT_MS = 2000;

/** The Electron `UtilityProcess` surface the proxy uses. */
export type MailChildProcess = {
  postMessage(message: MainToChildMessage): void;
  on(
    event: "message",
    listener: (message: ChildToMainMessage) => void,
  ): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  kill(): boolean;
};

// Sync freshness reaches the main process through `health`.
export type DesktopMailProcessOwner = Omit<
  DesktopMailOwner,
  "syncFreshness"
> & {
  health(): Promise<{
    running: boolean;
    restarts: number;
    child: ChildHealth | null;
  }>;
};

/**
 * Main-process proxy for the mail engine running in a utility process. Keeps
 * session cookies and crash recovery here, and the engine and SQLite there.
 */
export function createDesktopMailProcessOwner(input: {
  databasePath: string;
  origin: string;
  /** `<client>/<version>` the engine sends on mail API requests. */
  client?: string;
  fork: () => MailChildProcess;
  cookieHeader: (url: string) => Promise<string>;
  onEngineError: (error: Error) => void;
  onNewMail?: (payload: unknown) => void;
  /** True while a child opens the mailbox, which runs any pending migrations. */
  onOpeningChange?: (opening: boolean) => void;
}): DesktopMailProcessOwner {
  const subscriptions = new Map<
    string,
    { payload: unknown; onSnapshot: (snapshot: unknown) => void }
  >();
  let state: OwnerState = { kind: "idle" };
  let consecutiveCrashes = 0;
  let restarts = 0;

  function transition(next: OwnerState) {
    if (state.kind === "closed") {
      if (next.kind === "restarting") clearTimeout(next.timer);
      return;
    }
    const wasOpening = state.kind === "starting";
    if (state.kind === "restarting") clearTimeout(state.timer);
    state = next;
    const isOpening = state.kind === "starting";
    if (wasOpening !== isOpening) input.onOpeningChange?.(isOpening);
  }

  function currentChild() {
    return state.kind === "starting" || state.kind === "ready"
      ? state.child
      : undefined;
  }

  function spawn(): RunningChild {
    const child = input.fork();
    const channel: ChildChannel = {
      child,
      pending: new Map(),
      hasExited: false,
    };
    let resolveExited!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });
    const running: RunningChild = {
      ...channel,
      startedAt: Date.now(),
      exitReported: false,
      ready: Promise.resolve(),
      exited,
    };
    const wasOpening = state.kind === "starting";
    if (state.kind === "restarting") clearTimeout(state.timer);
    state = { kind: "starting", child: running };
    child.on("message", (message) => handleMessage(running, message));
    child.on("exit", (code) => {
      resolveExited();
      handleExit(running, code);
    });
    const ready = call(running, (id) => ({
      type: "start",
      id,
      databasePath: input.databasePath,
      origin: input.origin,
      client: input.client,
    })).then(() => {
      if (state.kind !== "starting" || state.child !== running) return;
      transition({ kind: "ready", child: running });
      for (const [subscriptionId, { payload }] of subscriptions) {
        child.postMessage({ type: "subscribe", subscriptionId, payload });
      }
    });
    // A child that cannot open the mailbox is restarted with backoff. An exit
    // or close before start replies transitions out of `starting` first, and
    // the exit handler already reports a crash.
    ready.catch((error: unknown) => {
      if (state.kind !== "starting" || state.child !== running) return;
      input.onEngineError(asError(error));
      running.exitReported = true;
      child.kill();
    });
    running.ready = ready;
    if (!wasOpening && state.kind === "starting" && state.child === running) {
      input.onOpeningChange?.(true);
    }
    return running;
  }

  async function callReady(message: (id: string) => MainToChildMessage) {
    const running = requireChild();
    await running.ready;
    if (state.kind !== "ready" || state.child !== running) {
      throw new Error("mail engine process exited");
    }
    return call(running, message);
  }

  function requireChild() {
    switch (state.kind) {
      case "closed":
        throw new Error("mail engine is closed");
      case "restarting":
        throw new Error("mail engine is restarting");
      case "starting":
      case "ready":
        return state.child;
      case "idle":
        return spawn();
    }
  }

  function handleMessage(running: RunningChild, message: ChildToMainMessage) {
    switch (message.type) {
      case "reply": {
        const waiter = running.pending.get(message.id);
        running.pending.delete(message.id);
        if (message.status === "ok") waiter?.resolve(message.result);
        else waiter?.reject(new Error(message.message));
        return;
      }
      case "newMail":
        if (currentChild() === running) input.onNewMail?.(message.payload);
        return;
      case "snapshot":
        if (currentChild() === running) {
          subscriptions
            .get(message.subscriptionId)
            ?.onSnapshot(message.snapshot);
        }
        return;
      case "engineError": {
        const error = new Error(message.message);
        if (message.stack) error.stack = message.stack;
        input.onEngineError(error);
        return;
      }
      case "cookieHeaderRequest":
        readCookieHeader(message.url).then((cookieHeader) => {
          if (currentChild() !== running) return;
          running.child.postMessage({
            type: "cookieHeader",
            requestId: message.requestId,
            cookieHeader,
          });
        });
        return;
      default: {
        const exhaustive: never = message;
        return exhaustive;
      }
    }
  }

  // The child asks for cookies by URL, so only the app origin ever gets them.
  async function readCookieHeader(url: string) {
    if (URL.parse(url)?.origin !== new URL(input.origin).origin) return "";
    try {
      return await input.cookieHeader(url);
    } catch {
      return "";
    }
  }

  function handleExit(running: RunningChild, code: number) {
    running.hasExited = true;
    for (const waiter of running.pending.values()) {
      waiter.reject(new Error("mail engine process exited"));
    }
    running.pending.clear();
    if (currentChild() !== running) return;
    consecutiveCrashes =
      Date.now() - running.startedAt >= STABLE_UPTIME_MS
        ? 1
        : consecutiveCrashes + 1;
    const delay = Math.min(
      RESTART_MAX_DELAY_MS,
      RESTART_BASE_DELAY_MS * 2 ** (consecutiveCrashes - 1),
    );
    // Quitting or installing an update can kill the child before the app's
    // quit handlers run. Reporting only when the restart is still due, after
    // close() had its chance to cancel it, keeps those exits out of crash reports.
    const timer = setTimeout(() => {
      if (state.kind !== "restarting") return;
      if (!running.exitReported) {
        input.onEngineError(
          new Error(
            `mail engine process exited unexpectedly with code ${code}`,
          ),
        );
      }
      if (state.kind !== "restarting") return;
      restarts += 1;
      spawn();
    }, delay);
    transition({ kind: "restarting", timer });
  }

  spawn();

  return {
    async handleIpc(payload) {
      return (await callReady((id) => ({
        type: "ipc",
        id,
        payload,
      }))) as Awaited<ReturnType<DesktopMailOwner["handleIpc"]>>;
    },
    subscribe(payload, onSnapshot) {
      if (state.kind === "closed") return null;
      const parsed = parseMailIpcRequest(payload);
      if (!parsed.success || !isObservationRequest(parsed.data)) return null;
      const subscriptionId = randomUUID();
      subscriptions.set(subscriptionId, { payload, onSnapshot });
      // Before the child is ready, its start sends every subscription.
      if (state.kind === "ready") {
        state.child.child.postMessage({
          type: "subscribe",
          subscriptionId,
          payload,
        });
      }
      return () => {
        if (!subscriptions.delete(subscriptionId)) return;
        currentChild()?.child.postMessage({
          type: "unsubscribe",
          subscriptionId,
        });
      };
    },
    async recover() {
      await callReady((id) => ({ type: "recover", id }));
    },
    async health() {
      if (state.kind !== "ready")
        return { running: false, restarts, child: null };
      const running = state.child;
      const child = (await withTimeout(
        call(running, (id) => ({ type: "health", id })),
        HEALTH_TIMEOUT_MS,
      ).catch(() => null)) as ChildHealth | null;
      return { running: true, restarts, child };
    },
    async close() {
      if (state.kind === "closed") return state.done;
      const running = currentChild();
      subscriptions.clear();
      const done = running
        ? (async () => {
            // Wipe deletes the database files next, so the child must be gone.
            await withTimeout(
              running.ready.then(() =>
                call(running, (id) => ({ type: "close", id })),
              ),
              CLOSE_TIMEOUT_MS,
            ).catch(() => undefined);
            running.child.kill();
            await running.exited;
          })()
        : Promise.resolve();
      transition({ kind: "closed", done });
      await done;
    },
  };
}

type OwnerState =
  | { kind: "idle" }
  | { kind: "starting"; child: RunningChild }
  | { kind: "ready"; child: RunningChild }
  | { kind: "restarting"; timer: ReturnType<typeof setTimeout> }
  | { kind: "closed"; done: Promise<void> };

type ChildChannel = {
  child: MailChildProcess;
  pending: Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >;
  hasExited: boolean;
};

type RunningChild = ChildChannel & {
  startedAt: number;
  /** Set when the reason for the exit was already reported. */
  exitReported: boolean;
  ready: Promise<void>;
  exited: Promise<void>;
};

function call(
  channel: ChildChannel,
  message: (id: string) => MainToChildMessage,
) {
  if (channel.hasExited) {
    return Promise.reject(new Error("mail engine process exited"));
  }
  const id = randomUUID();
  return new Promise<unknown>((resolve, reject) => {
    channel.pending.set(id, { resolve, reject });
    channel.child.postMessage(message(id));
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function asError(error: unknown) {
  return error instanceof Error ? error : new Error(String(error));
}
