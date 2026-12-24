import { MailEngineStartupError } from "./startup-error";
import { describe, expect, it } from "vitest";
import type { MailEngine } from "@inboxzero/mail-core/engine";
import { createMailWorkerHost } from "./worker-session";
import type { WorkerResponse } from "./worker-protocol";

describe("mail worker account fencing", () => {
  it("rejects a second account while the first engine is still starting", async () => {
    const posts: WorkerResponse[] = [];
    let createCount = 0;
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const host = createMailWorkerHost({
      async createEngine() {
        createCount += 1;
        await gate;
        return stubEngine();
      },
      post: (message) => posts.push(message),
    });

    const first = host.handle({
      id: "start-1",
      type: "start",
      input: { accountId: "acc-1", provider: "google" },
    });
    const second = host.handle({
      id: "start-2",
      type: "start",
      input: { accountId: "acc-2", provider: "microsoft" },
    });
    release();
    await Promise.all([first, second]);

    expect(createCount).toBe(1);
    expect(posts).toEqual([
      { id: "start-1", type: "ok" },
      { id: "start-2", type: "error", message: "account_mismatch" },
    ]);
  });

  it("reuses the running engine for the same account", async () => {
    const posts: WorkerResponse[] = [];
    let createCount = 0;
    const host = createMailWorkerHost({
      async createEngine() {
        createCount += 1;
        return stubEngine();
      },
      post: (message) => posts.push(message),
    });

    await host.handle({
      id: "start-1",
      type: "start",
      input: { accountId: "acc-1", provider: "google" },
    });
    await host.handle({
      id: "start-1b",
      type: "start",
      input: { accountId: "acc-1", provider: "google" },
    });

    expect(createCount).toBe(1);
    expect(posts).toEqual([
      { id: "start-1", type: "ok" },
      { id: "start-1b", type: "ok" },
    ]);
  });

  it("allows a different account after close", async () => {
    const posts: WorkerResponse[] = [];
    const created: string[] = [];
    const host = createMailWorkerHost({
      async createEngine(input) {
        created.push(input.accountId);
        return stubEngine();
      },
      post: (message) => posts.push(message),
    });

    await host.handle({
      id: "start-1",
      type: "start",
      input: { accountId: "acc-1", provider: "google" },
    });
    await host.handle({ id: "close-1", type: "close" });
    await host.handle({
      id: "start-2",
      type: "start",
      input: { accountId: "acc-2", provider: "microsoft" },
    });

    expect(created).toEqual(["acc-1", "acc-2"]);
    expect(posts).toEqual([
      { id: "start-1", type: "ok" },
      { id: "close-1", type: "ok" },
      { id: "start-2", type: "ok" },
    ]);
  });
});

function stubEngine(): MailEngine {
  return {
    async close() {},
  } as MailEngine;
}

describe("worker startup diagnostics", () => {
  it("sends the failed startup stage back to the page", async () => {
    const posts: WorkerResponse[] = [];
    const host = createMailWorkerHost({
      createEngine: async () => {
        throw new MailEngineStartupError(
          "wasm-init",
          new Error("WASM compilation failed"),
        );
      },
      post: (message) => posts.push(message),
    });
    await host.handle({
      id: "start",
      type: "start",
      input: { accountId: "test", provider: "google" },
    });
    expect(posts).toEqual([
      {
        id: "start",
        type: "error",
        message: "WASM compilation failed",
        stage: "wasm-init",
        errorName: "Error",
      },
    ]);
  });

  it("serializes close behind an in-flight start so the created engine is closed", async () => {
    const posts: WorkerResponse[] = [];
    let closedCount = 0;
    const { promise: startGate, resolve: releaseStart } =
      Promise.withResolvers<void>();
    const host = createMailWorkerHost({
      async createEngine() {
        await startGate;
        return {
          async close() {
            closedCount += 1;
          },
        } as MailEngine;
      },
      post: (message) => posts.push(message),
    });

    const startPromise = host.handle({
      id: "start-1",
      type: "start",
      input: { accountId: "acc-1", provider: "google" },
    });
    const closePromise = host.handle({ id: "close-1", type: "close" });
    releaseStart();
    await Promise.all([startPromise, closePromise]);

    expect(closedCount).toBe(1);
    expect(posts).toEqual([
      { id: "start-1", type: "ok" },
      { id: "close-1", type: "ok" },
    ]);
  });

  it("queues start and rejects observe while close is in flight", async () => {
    const posts: WorkerResponse[] = [];
    let createCount = 0;
    const { promise: closeGate, resolve: releaseClose } =
      Promise.withResolvers<void>();
    const host = createMailWorkerHost({
      async createEngine() {
        createCount += 1;
        return {
          async close() {
            await closeGate;
          },
        } as MailEngine;
      },
      post: (message) => posts.push(message),
    });

    await host.handle({
      id: "start-1",
      type: "start",
      input: { accountId: "acc-1", provider: "google" },
    });
    const closePromise = host.handle({ id: "close-1", type: "close" });
    const observeWhileClosing = host.handle({
      id: "obs-1",
      type: "observe",
      handleId: "h-1",
      kind: "mailboxCounts",
      args: [{}],
    });
    const restartWhileClosing = host.handle({
      id: "start-2",
      type: "start",
      input: { accountId: "acc-1", provider: "google" },
    });
    await observeWhileClosing;
    releaseClose();
    await Promise.all([closePromise, restartWhileClosing]);

    expect(createCount).toBe(2);
    expect(posts).toEqual([
      { id: "start-1", type: "ok" },
      { id: "obs-1", type: "error", message: "engine not started" },
      { id: "close-1", type: "ok" },
      { id: "start-2", type: "ok" },
    ]);
  });

  it("closes a replaced handle on duplicate observe and suppresses late snapshots after unobserve or close", async () => {
    const posts: WorkerResponse[] = [];
    const closedHandles: string[] = [];
    const listeners = new Map<string, () => void>();
    let observeCount = 0;
    const host = createMailWorkerHost({
      async createEngine() {
        return {
          observeMailboxCounts() {
            const label = `obs-${++observeCount}`;
            return {
              getSnapshot: () => ({
                status: "ready",
                revision: { databaseEpoch: "e", sequence: observeCount },
                data: { label },
                refreshing: false,
                error: null,
              }),
              subscribe: (listener: () => void) => {
                listeners.set(label, listener);
                return () => {};
              },
              close: () => {
                closedHandles.push(label);
              },
            };
          },
          async close() {},
        } as unknown as MailEngine;
      },
      post: (message) => posts.push(message),
    });

    await host.handle({
      id: "start-1",
      type: "start",
      input: { accountId: "acc-1", provider: "google" },
    });
    await host.handle({
      id: "obs-1",
      type: "observe",
      handleId: "h-1",
      kind: "mailboxCounts",
      args: [{}],
    });
    await host.handle({
      id: "obs-2",
      type: "observe",
      handleId: "h-1",
      kind: "mailboxCounts",
      args: [{}],
    });

    expect(closedHandles).toEqual(["obs-1"]);
    const snapshotCountBeforeLate = posts.filter(
      (post) => post.type === "snapshot",
    ).length;
    listeners.get("obs-1")?.();
    expect(posts.filter((post) => post.type === "snapshot")).toHaveLength(
      snapshotCountBeforeLate,
    );

    await host.handle({ id: "unobs-1", type: "unobserve", handleId: "h-1" });
    expect(closedHandles).toEqual(["obs-1", "obs-2"]);
    listeners.get("obs-2")?.();
    expect(posts.filter((post) => post.type === "snapshot")).toHaveLength(
      snapshotCountBeforeLate,
    );

    await host.handle({
      id: "obs-3",
      type: "observe",
      handleId: "h-2",
      kind: "mailboxCounts",
      args: [{}],
    });
    const snapshotCountBeforeClose = posts.filter(
      (post) => post.type === "snapshot",
    ).length;

    await host.handle({ id: "close-1", type: "close" });
    expect(closedHandles).toEqual(["obs-1", "obs-2", "obs-3"]);
    listeners.get("obs-3")?.();
    expect(posts.filter((post) => post.type === "snapshot")).toHaveLength(
      snapshotCountBeforeClose,
    );
  });
});
