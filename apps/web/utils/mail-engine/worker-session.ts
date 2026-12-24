import { MailEngineStartupError } from "./startup-error";
import type { MailEngine } from "@inboxzero/mail-core/engine";
import {
  shouldWorkerHandleRequest,
  shouldWorkerPostSnapshot,
  workerStartAction,
} from "@/utils/mail-engine/tab-session-policy";
import {
  observeByKind,
  type BrowserEngineStart,
  type WorkerRequest,
  type WorkerResponse,
} from "./worker-protocol";

type SessionState =
  | { kind: "idle" }
  | { kind: "starting"; accountId: string }
  | { kind: "running"; accountId: string; engine: MailEngine }
  | { kind: "closing"; accountId: string; engine: MailEngine };

export function createMailWorkerHost(hooks: {
  createEngine: (input: BrowserEngineStart) => Promise<MailEngine>;
  post: (message: WorkerResponse) => void;
}) {
  const handles = new Map<
    string,
    { close: () => void; loadMore?: () => Promise<void> }
  >();
  let state: SessionState = { kind: "idle" };
  let lifecycleQueue = Promise.resolve();
  let lifecyclePending = 0;

  function enqueueLifecycle(work: () => Promise<void>) {
    lifecyclePending += 1;
    const run = lifecyclePending === 1 ? work() : lifecycleQueue.then(work);
    lifecycleQueue = run.then(
      () => {
        lifecyclePending -= 1;
      },
      () => {
        lifecyclePending -= 1;
      },
    );
    return run;
  }

  async function handle(message: WorkerRequest) {
    try {
      if (message.type === "start") {
        await enqueueLifecycle(() => start(message));
        return;
      }
      if (message.type === "close") {
        await enqueueLifecycle(() => close(message));
        return;
      }
      if (!shouldWorkerHandleRequest(state.kind) || state.kind !== "running") {
        hooks.post({
          id: message.id,
          type: "error",
          message: "engine not started",
        });
        return;
      }
      const { engine } = state;
      if (message.type === "loadMore") {
        const handle = handles.get(message.handleId);
        if (!handle?.loadMore) throw new Error("Mailbox window is unavailable");
        await handle.loadMore();
        hooks.post({ id: message.id, type: "ok" });
        return;
      }
      if (message.type === "unobserve") {
        handles.get(message.handleId)?.close();
        handles.delete(message.handleId);
        hooks.post({ id: message.id, type: "ok" });
        return;
      }
      if (message.type === "observe") {
        handles.get(message.handleId)?.close();
        const observed = observeByKind(engine, message.kind, message.args);
        handles.set(message.handleId, observed);
        observed.subscribe(() => {
          if (
            !shouldWorkerPostSnapshot(
              state.kind,
              handles.get(message.handleId) === observed,
            )
          ) {
            return;
          }
          hooks.post({
            type: "snapshot",
            handleId: message.handleId,
            snapshot: observed.getSnapshot(),
          });
        });
        if (
          shouldWorkerPostSnapshot(
            state.kind,
            handles.get(message.handleId) === observed,
          )
        ) {
          hooks.post({
            type: "snapshot",
            handleId: message.handleId,
            snapshot: observed.getSnapshot(),
          });
        }
        hooks.post({ id: message.id, type: "ok" });
        return;
      }
      const method = engine[message.method as keyof MailEngine];
      if (typeof method !== "function") {
        hooks.post({
          id: message.id,
          type: "error",
          message: `unsupported method ${message.method}`,
        });
        return;
      }
      const value = await (
        method as (...args: unknown[]) => Promise<unknown>
      ).apply(engine, message.args);
      hooks.post({ id: message.id, type: "ok", value });
    } catch (error) {
      hooks.post({
        id: "id" in message ? message.id : "worker",
        type: "error",
        message: error instanceof Error ? error.message : "worker_error",
        ...(error instanceof MailEngineStartupError
          ? { stage: error.stage, errorName: error.name }
          : {}),
      });
    }
  }

  async function start(message: Extract<WorkerRequest, { type: "start" }>) {
    const activeAccount = state.kind === "idle" ? undefined : state.accountId;
    const action = workerStartAction(
      state.kind,
      activeAccount,
      message.input.accountId,
    );
    if (action === "reject_mismatch") {
      hooks.post({
        id: message.id,
        type: "error",
        message: "account_mismatch",
      });
      return;
    }
    if (action === "reuse") {
      hooks.post({ id: message.id, type: "ok" });
      return;
    }
    state = { kind: "starting", accountId: message.input.accountId };
    try {
      const engine = await hooks.createEngine(message.input);
      state = { kind: "running", accountId: message.input.accountId, engine };
    } catch (error) {
      state = { kind: "idle" };
      throw error;
    }
    hooks.post({ id: message.id, type: "ok" });
  }

  async function close(message: Extract<WorkerRequest, { type: "close" }>) {
    if (state.kind !== "running") {
      hooks.post({
        id: message.id,
        type: "error",
        message: "engine not started",
      });
      return;
    }
    const { accountId, engine } = state;
    state = { kind: "closing", accountId, engine };
    for (const item of handles.values()) item.close();
    handles.clear();
    try {
      await engine.close();
    } finally {
      state = { kind: "idle" };
    }
    hooks.post({ id: message.id, type: "ok" });
  }

  return { handle };
}
