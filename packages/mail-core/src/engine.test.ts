import { describe, expect, it, vi } from "vitest";
import { createHostRuntime, createMailEngine } from "./engine";
import type { AccountSyncState, MailStore } from "./ports/mail-store";
import type { MailboxSource, ScopeDescriptor } from "./ports/mailbox-source";
import type { AssistantStateSource } from "./ports/assistant-source";
import type { OperationExecutor } from "./ports/operation-executor";
import type { ConversationQuery, QueryHandle } from "./queries";

describe("held send cancellation", () => {
  it.each([
    "cancelled",
    "unavailable",
  ] as const)("reconciles a timed-out cancellation when the retry returns %s", async (status) => {
    vi.useFakeTimers();
    const cancelHeldSend = vi.fn().mockResolvedValue({ status: "cancelled" });
    let attempts = 0;
    const engine = createMailEngine({
      store: {
        cancelOperation: async () => ({ status: "too_late" }),
        readHeldSend: async () => ({ intent: { kind: "send" } }),
        cancelHeldSend,
        close: async () => {},
      } as unknown as MailStore,
      source: idleSource(),
      executor: {
        ...idleExecutor(),
        cancel: ({ signal }) =>
          ++attempts === 2 && status === "cancelled"
            ? Promise.resolve({ status })
            : new Promise((resolve) => {
                signal.addEventListener("abort", () =>
                  resolve({ status: "unavailable" }),
                );
              }),
      },
      runtime: createHostRuntime(),
    });
    try {
      const settled = vi.fn();
      engine
        .cancelOperation({ accountId: "account", operationId: "send" })
        .then(settled);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(settled).toHaveBeenCalledWith({ status });
      expect(attempts).toBe(2);
      expect(cancelHeldSend).toHaveBeenCalledTimes(
        status === "cancelled" ? 1 : 0,
      );
    } finally {
      vi.useRealTimers();
      await engine.close();
    }
  });
});

describe("mail engine mailbox windows", () => {
  it("delegates window reads to the store snapshot and increments page count on load more", async () => {
    const query = inboxQuery();
    const requestedPageCounts: number[] = [];
    const engine = createMailEngine({
      store: mailboxWindowStore(requestedPageCounts),
      source: idleSource(),
      executor: idleExecutor(),
      runtime: createHostRuntime(),
    });
    const handle = engine.observeMailboxWindow?.(query);
    if (!handle) throw new Error("missing mailbox window handle");
    await waitForReady(handle);

    await handle.loadMore();

    expect(requestedPageCounts).toEqual([1, 2]);
    expect(handle.getSnapshot().revision).toEqual({
      databaseEpoch: "test:pages:2",
      sequence: 1,
    });
    expect(handle.getSnapshot().data?.counts.matchingConversations).toBe(2);
    await engine.close();
  });

  it("can start a mailbox window at a requested page count", async () => {
    const requestedPageCounts: number[] = [];
    const engine = createMailEngine({
      store: mailboxWindowStore(requestedPageCounts),
      source: idleSource(),
      executor: idleExecutor(),
      runtime: createHostRuntime(),
    });
    const handle = engine.observeMailboxWindow?.(inboxQuery(), {
      pageCount: 3,
    });
    if (!handle) throw new Error("missing mailbox window handle");
    await waitForReady(handle);

    await handle.loadMore();

    expect(requestedPageCounts).toEqual([3, 4]);
    expect(handle.getSnapshot().data?.counts.matchingConversations).toBe(4);
    await engine.close();
  });

  it("caps mailbox window page count", async () => {
    const requestedPageCounts: number[] = [];
    const engine = createMailEngine({
      store: mailboxWindowStore(requestedPageCounts),
      source: idleSource(),
      executor: idleExecutor(),
      runtime: createHostRuntime(),
    });
    const handle = engine.observeMailboxWindow?.(inboxQuery(), {
      pageCount: 99,
    });
    if (!handle) throw new Error("missing mailbox window handle");
    await waitForReady(handle);
    expect(requestedPageCounts).toEqual([40]);
    await engine.close();
  });
});

describe("mail engine command admission", () => {
  it("answers a command once a view refresh covers it, even while more refreshes keep arriving", async () => {
    const reads: Array<() => void> = [];
    const store = {
      readMailboxView: () =>
        new Promise((resolve) => {
          reads.push(() =>
            resolve({
              revision: { databaseEpoch: "test", sequence: reads.length },
              view: { conversations: [] },
            }),
          );
        }),
      enqueueSearch: async () => ({ databaseEpoch: "test", sequence: 0 }),
      admitConversations: async (command: { commandId: string }) => ({
        status: "queued",
        operation: { accountId: "acc-1", operationId: command.commandId },
        revision: { databaseEpoch: "test", sequence: 1 },
      }),
      close: async () => {},
    } as unknown as MailStore;
    const engine = createMailEngine({
      store,
      source: idleSource(),
      executor: idleExecutor(),
      runtime: createHostRuntime(),
    });
    engine.observeMailbox(inboxQuery());
    await waitUntil(() => reads.length === 1);
    reads[0]();

    let archived = false;
    const archive = engine
      .submitConversations(archiveCommand("archive"))
      .then(() => {
        archived = true;
      });
    await waitUntil(() => reads.length === 2);
    // Sync, other windows, and the engine loop request refreshes all the time.
    let laterAdmitted = false;
    const later = engine
      .submitConversations(archiveCommand("later"))
      .then(() => {
        laterAdmitted = true;
      });
    reads[1]();

    await waitUntil(() => archived);
    expect(laterAdmitted).toBe(false);
    await waitUntil(() => reads.length === 3);
    reads[2]();
    await Promise.all([archive, later]);
    await engine.close();
  });
});

describe("mail engine idle catch-up scheduling", () => {
  it("emits committed incremental pages, excluding stale results", async () => {
    const onSyncPageCommitted = vi.fn();
    const harness = idleCatchUpHarness({
      streamIds: ["inbox"],
      onSyncPageCommitted,
    });
    await harness.engine.runUntil(10_000);
    expect(onSyncPageCommitted).toHaveBeenCalledTimes(1);
    expect(onSyncPageCommitted.mock.calls[0][0].session.accountId).toBe(
      "acc-1",
    );
    vi.spyOn(harness.store, "applySyncPage").mockResolvedValue({
      status: "stale",
    });
    harness.advance(60_000);
    await harness.engine.runUntil(70_000);
    expect(onSyncPageCommitted).toHaveBeenCalledTimes(1);
    await harness.engine.close();
  });

  it("keeps committed sync working when a host callback throws", async () => {
    const harness = idleCatchUpHarness({
      streamIds: ["inbox"],
      onSyncPageCommitted: () => {
        throw new Error("notification transport unavailable");
      },
    });
    const recordConnection = vi.spyOn(harness.store, "recordConnection");
    await expect(harness.engine.runUntil(10_000)).resolves.toBeUndefined();
    expect(recordConnection).toHaveBeenCalledWith({
      accountId: "acc-1",
      connection: "ready",
    });
    await harness.engine.runUntil(10_000);
    expect(harness.readChangeStreams).toEqual(["inbox"]);
    await harness.engine.close();
  });

  it("checks every stream once, then waits for the idle interval", async () => {
    const harness = idleCatchUpHarness({ streamIds: ["inbox", "archive"] });
    await harness.engine.runUntil(10_000);

    await harness.engine.runUntil(10_000);

    expect(harness.discoveredScopeRequests).toBe(1);
    expect(harness.readChangeStreams).toEqual(["inbox", "archive"]);

    harness.advance(60_000);
    await harness.engine.runUntil(70_000);

    expect(harness.discoveredScopeRequests).toBe(1);
    expect(harness.readChangeStreams).toEqual([
      "inbox",
      "archive",
      "inbox",
      "archive",
    ]);
    await harness.engine.close();
  });

  it("lets host work run between streams in one idle catch-up", async () => {
    const harness = idleCatchUpHarness({ streamIds: ["inbox", "archive"] });
    harness.onReadChanges = (streamId) => {
      if (streamId !== "inbox") return;
      setTimeout(() => harness.readChangeStreams.push("host"), 0);
    };
    await harness.engine.runUntil(10_000);

    expect(harness.readChangeStreams).toEqual(["inbox", "host", "archive"]);
    await harness.engine.close();
  });

  it("does not claim work once the deadline passes while yielding", async () => {
    const harness = idleCatchUpHarness({ streamIds: ["inbox"] });
    const claimWork = vi.spyOn(harness.store, "claimWork");
    setTimeout(() => harness.advance(10_000), 0);
    await harness.engine.runUntil(5000);

    expect(claimWork).not.toHaveBeenCalled();
    expect(harness.readChangeStreams).toEqual([]);
    await harness.engine.close();
  });

  it("explicit sync bypasses the idle catch-up gate", async () => {
    const harness = idleCatchUpHarness({ streamIds: ["inbox"] });
    await harness.engine.runUntil(10_000);
    harness.advance(1000);
    await harness.engine.runUntil(11_000);

    await harness.engine.requestSync(["acc-1"]);
    await harness.engine.runUntil(11_000);

    expect(harness.discoveredScopeRequests).toBe(1);
    expect(harness.readChangeStreams).toEqual(["inbox", "inbox"]);
    await harness.engine.close();
  });

  it("checks low-priority streams and rediscovers scopes on a slower clock", async () => {
    const harness = idleCatchUpHarness({
      streamIds: ["inbox", "projects"],
      lowPriority: ["projects"],
    });
    await harness.engine.runUntil(10_000);

    for (let minute = 1; minute < 10; minute++) {
      harness.advance(60_000);
      await harness.engine.runUntil(harness.nowMs + 1000);
    }

    expect(countOf(harness.readChangeStreams, "inbox")).toBe(10);
    expect(countOf(harness.readChangeStreams, "projects")).toBe(1);
    expect(harness.discoveredScopeRequests).toBe(1);

    harness.advance(60_000);
    await harness.engine.runUntil(harness.nowMs + 1000);

    expect(countOf(harness.readChangeStreams, "projects")).toBe(2);
    expect(harness.discoveredScopeRequests).toBe(2);
    await harness.engine.close();
  });

  it("a sync request refreshes low-priority streams only after a short minimum", async () => {
    const harness = idleCatchUpHarness({
      streamIds: ["inbox", "projects"],
      lowPriority: ["projects"],
    });
    await harness.engine.runUntil(10_000);

    harness.advance(30_000);
    await harness.engine.requestSync(["acc-1"]);
    await harness.engine.runUntil(harness.nowMs + 1000);

    expect(harness.readChangeStreams).toEqual(["inbox", "projects", "inbox"]);

    harness.advance(120_000);
    await harness.engine.runUntil(harness.nowMs + 1000);

    expect(countOf(harness.readChangeStreams, "projects")).toBe(2);
    expect(harness.discoveredScopeRequests).toBe(2);
    await harness.engine.close();
  });

  it("keeps syncing later accounts while an earlier account's streams are slow", async () => {
    const harness = multiAccountHarness({
      accounts: [
        { accountId: "acc-a", streamIds: folderIds(20), readMs: 4000 },
        { accountId: "acc-b", streamIds: ["primary"], readMs: 500 },
      ],
    });

    await harness.runFor(10 * 60_000);

    expect(harness.readsFor("acc-b")).toBeGreaterThanOrEqual(5);
    await harness.engine.close();
  });

  it("syncs other accounts while one account's request hangs", async () => {
    const harness = multiAccountHarness({
      accounts: [
        { accountId: "acc-a", streamIds: ["inbox"], readMs: 0, hangs: true },
        { accountId: "acc-b", streamIds: ["primary"], readMs: 0 },
      ],
    });

    await harness.engine.runUntil(50);
    harness.advance(61_000);
    await harness.engine.runUntil(harness.nowMs + 50);

    expect(harness.reads).toEqual([
      "acc-a:inbox",
      "acc-b:primary",
      "acc-b:primary",
    ]);
    harness.releaseHangs();
    await harness.engine.close();
  });

  it("runs commands while an account's sync request hangs", async () => {
    const executed: string[] = [];
    const harness = multiAccountHarness({
      accounts: [
        { accountId: "acc-a", streamIds: ["inbox"], readMs: 0, hangs: true },
      ],
      onExecute: (operationId) => executed.push(operationId),
    });
    await harness.engine.runUntil(50);
    harness.queueCommand("op-1");

    await harness.engine.runUntil(50);

    expect(harness.reads).toEqual(["acc-a:inbox"]);
    expect(executed).toEqual(["op-1"]);
    harness.releaseHangs();
    await harness.engine.close();
  });

  it("syncs accounts while claimable work never runs out", async () => {
    const harness = multiAccountHarness({
      accounts: [{ accountId: "acc-a", streamIds: ["inbox"], readMs: 0 }],
      onExecute: () => harness.advance(10),
    });
    vi.spyOn(harness.store, "claimWork").mockResolvedValue({
      kind: "command",
      attemptId: "attempt-search",
      operation: { key: { accountId: "acc-a", operationId: "op-search" } },
    } as Awaited<ReturnType<MailStore["claimWork"]>>);

    await harness.engine.runUntil(500);

    expect(harness.reads).toEqual(["acc-a:inbox"]);
    await harness.engine.close();
  });

  it("reports a failing lane while claimable work never runs out", async () => {
    const harness = multiAccountHarness({
      accounts: [
        { accountId: "acc-a", streamIds: ["inbox"], readMs: 0, fails: true },
      ],
      onExecute: () => harness.advance(10),
    });
    vi.spyOn(harness.store, "claimWork").mockResolvedValue({
      kind: "command",
      attemptId: "attempt-search",
      operation: { key: { accountId: "acc-a", operationId: "op-search" } },
    } as Awaited<ReturnType<MailStore["claimWork"]>>);

    await harness.engine.runUntil(500);

    await expect(harness.engine.runUntil(1000)).rejects.toThrow("read failed");
    await harness.engine.close();
  });

  it("abandons a hung lane, reports it, and retries after a backoff", async () => {
    const harness = multiAccountHarness({
      accounts: [
        { accountId: "acc-a", streamIds: ["inbox"], readMs: 0, hangs: true },
      ],
      syncLaneTimeoutMs: 20,
    });
    await expect(harness.engine.runUntil(50)).rejects.toThrow("timed out");

    await harness.engine.requestSync(["acc-a"]);
    await harness.engine.runUntil(50);
    expect(harness.reads).toEqual(["acc-a:inbox"]);

    harness.advance(1000);
    await harness.engine.runUntil(harness.nowMs + 10).catch(() => {});

    expect(harness.reads).toEqual(["acc-a:inbox", "acc-a:inbox"]);
    harness.releaseHangs();
    await harness.engine.close();
  });

  it("restarts a lane the device slept through without reporting it", async () => {
    const harness = multiAccountHarness({
      accounts: [
        { accountId: "acc-a", streamIds: ["inbox"], readMs: 0, hangs: true },
      ],
      syncLaneTimeoutMs: 40,
    });
    await harness.engine.runUntil(10);
    harness.advance(60 * 60_000);
    await new Promise((resolve) => setTimeout(resolve, 60));

    await harness.engine.runUntil(harness.nowMs + 10);

    expect(harness.reads).toEqual(["acc-a:inbox", "acc-a:inbox"]);
    harness.releaseHangs();
    await harness.engine.close();
  });

  it("stops a purged account's lane so a re-added account syncs right away", async () => {
    const harness = multiAccountHarness({
      accounts: [
        { accountId: "acc-a", streamIds: ["inbox"], readMs: 0, hangs: true },
      ],
    });
    await harness.engine.runUntil(50);

    await harness.engine.purgeAccount("acc-a");
    await harness.engine.runUntil(50);

    expect(harness.reads).toEqual(["acc-a:inbox", "acc-a:inbox"]);
    harness.releaseHangs();
    await harness.engine.close();
  });

  it("reports a failing lane and backs off that account", async () => {
    const harness = multiAccountHarness({
      accounts: [
        { accountId: "acc-a", streamIds: ["inbox"], readMs: 0, fails: true },
        { accountId: "acc-b", streamIds: ["primary"], readMs: 0 },
      ],
    });
    await expect(harness.engine.runUntil(50)).rejects.toThrow("read failed");

    await harness.engine.requestSync(["acc-a", "acc-b"]);
    await harness.engine.runUntil(50);

    expect(harness.reads).toEqual([
      "acc-a:inbox",
      "acc-b:primary",
      "acc-b:primary",
    ]);
    await harness.engine.close();
  });

  it("keeps the low-priority minimum across a burst of sync requests", async () => {
    const harness = idleCatchUpHarness({
      streamIds: ["inbox", "projects"],
      lowPriority: ["projects"],
    });
    await harness.engine.runUntil(10_000);

    for (let request = 0; request < 3; request++) {
      harness.advance(30_000);
      await harness.engine.requestSync(["acc-1"]);
      await harness.engine.runUntil(harness.nowMs + 1000);
    }

    expect(countOf(harness.readChangeStreams, "inbox")).toBe(4);
    expect(countOf(harness.readChangeStreams, "projects")).toBe(1);
    expect(harness.discoveredScopeRequests).toBe(1);

    harness.advance(30_000);
    await harness.engine.runUntil(harness.nowMs + 1000);

    expect(countOf(harness.readChangeStreams, "projects")).toBe(2);
    expect(harness.discoveredScopeRequests).toBe(2);
    await harness.engine.close();
  });

  it("keeps a sync request that arrives while a stream is being read", async () => {
    const harness = idleCatchUpHarness({ streamIds: ["inbox"] });
    let requested = false;
    harness.onReadChanges = () => {
      if (requested) return;
      requested = true;
      harness.engine.requestSync(["acc-1"]).catch(() => {});
    };
    await harness.engine.runUntil(10_000);

    harness.advance(1000);
    await harness.engine.runUntil(harness.nowMs + 1000);

    expect(harness.readChangeStreams).toEqual(["inbox", "inbox"]);
    await harness.engine.close();
  });

  it("retries a failed scope discovery on the normal clock", async () => {
    const harness = idleCatchUpHarness({ streamIds: ["inbox"] });
    let failDiscovery = true;
    const discoverScopes = harness.source.discoverScopes;
    harness.source.discoverScopes = async (request) => {
      if (failDiscovery) {
        failDiscovery = false;
        return { status: "paused", retryAfterMs: 1000, reason: "unavailable" };
      }
      return discoverScopes(request);
    };
    await harness.engine.runUntil(10_000);

    harness.advance(60_000);
    await harness.engine.runUntil(harness.nowMs + 1000);

    expect(harness.discoveredScopeRequests).toBe(1);
    await harness.engine.close();
  });

  it("reads every due stream of an account in one batch", async () => {
    const harness = idleCatchUpHarness({
      streamIds: ["inbox", "archive", "sent"],
      batch: true,
    });
    await harness.engine.runUntil(10_000);

    expect(harness.batchReads).toEqual([["inbox", "archive", "sent"]]);
    expect(harness.store.streamCheckpoints()).toEqual([
      "inbox-1",
      "archive-2",
      "sent-3",
    ]);

    await harness.engine.requestSync(["acc-1"]);
    harness.advance(1000);
    await harness.engine.runUntil(harness.nowMs + 1000);

    expect(harness.batchReads).toHaveLength(2);
    expect(harness.store.streamCheckpoints()).toEqual([
      "inbox-4",
      "archive-5",
      "sent-6",
    ]);
    await harness.engine.close();
  });

  it("reads a single due stream without a batch", async () => {
    const harness = idleCatchUpHarness({ streamIds: ["inbox"], batch: true });
    await harness.engine.runUntil(10_000);

    expect(harness.batchReads).toEqual([]);
    expect(harness.readChangeStreams).toEqual(["inbox"]);
    await harness.engine.close();
  });

  it("gates idle assistant catch-up and lets explicit sync wake it", async () => {
    const assistantCursors: Array<string | null> = [];
    const harness = idleCatchUpHarness({
      streamIds: ["inbox"],
      assistant: assistantSource(assistantCursors),
    });
    await harness.engine.runUntil(10_000);
    harness.advance(1000);
    await harness.engine.runUntil(11_000);

    await harness.engine.requestSync(["acc-1"]);
    await harness.engine.runUntil(11_000);

    expect(assistantCursors).toEqual([null, null]);
    await harness.engine.close();
  });

  it("continues assistant pages without waiting for the idle interval", async () => {
    const assistantCursors: Array<string | null> = [];
    const harness = idleCatchUpHarness({
      streamIds: ["inbox"],
      assistant: pagedAssistantSource(assistantCursors),
    });
    await harness.engine.runUntil(10_000);
    harness.advance(1000);
    await harness.engine.runUntil(11_000);
    harness.advance(1000);
    await harness.engine.runUntil(12_000);

    expect(assistantCursors).toEqual([null, "cursor-1", "cursor-2"]);
    await harness.engine.close();
  });

  it("backs off scope discovery for 15 minutes on blocked_auth until manual sync", async () => {
    const harness = idleCatchUpHarness({ streamIds: ["inbox"] });
    let discoveryCalls = 0;
    const discoverScopes = harness.source.discoverScopes;
    let blocked = true;
    harness.source.discoverScopes = async (request) => {
      discoveryCalls += 1;
      if (blocked) return { status: "blocked_auth" };
      return discoverScopes(request);
    };
    const recordConnection = vi.spyOn(harness.store, "recordConnection");

    await harness.engine.runUntil(10_000);
    expect(discoveryCalls).toBe(1);
    expect(recordConnection).toHaveBeenCalledWith({
      accountId: "acc-1",
      connection: "blocked_auth",
    });

    // Still backed off after 14 minutes.
    harness.advance(14 * 60_000);
    await harness.engine.runUntil(harness.nowMs + 1000);
    expect(discoveryCalls).toBe(1);

    // Retries after 15 minutes.
    harness.advance(60_000);
    await harness.engine.runUntil(harness.nowMs + 1000);
    expect(discoveryCalls).toBe(2);

    // Manual requestSync resets blocked_auth backoff immediately.
    blocked = false;
    harness.advance(1000);
    await harness.engine.requestSync(["acc-1"]);
    await harness.engine.runUntil(harness.nowMs + 1000);
    expect(discoveryCalls).toBe(3);
    await harness.engine.close();
  });

  it("records blocked_auth and backs off assistant catch-up for 15 minutes", async () => {
    let reads = 0;
    const harness = idleCatchUpHarness({
      streamIds: ["inbox"],
      assistant: {
        async read() {
          reads += 1;
          return { status: "blocked_auth" };
        },
      },
    });
    const recordConnection = vi.spyOn(harness.store, "recordConnection");

    await harness.engine.runUntil(10_000);
    expect(reads).toBe(1);
    expect(recordConnection).toHaveBeenCalledWith({
      accountId: "acc-1",
      connection: "blocked_auth",
    });

    harness.advance(14 * 60_000);
    await harness.engine.runUntil(harness.nowMs + 1000);
    expect(reads).toBe(1);

    harness.advance(60_000);
    await harness.engine.runUntil(harness.nowMs + 1000);
    expect(reads).toBe(2);

    await harness.engine.requestSync(["acc-1"]);
    await harness.engine.runUntil(harness.nowMs + 1000);
    expect(reads).toBe(3);
    await harness.engine.close();
  });

  it("does not overwrite an in-flight manual sync retry with blocked_auth backoff", async () => {
    let discoveryCalls = 0;
    let assistantCalls = 0;
    const harness = idleCatchUpHarness({
      streamIds: ["inbox"],
      assistant: {
        async read() {
          assistantCalls += 1;
          if (assistantCalls === 1) {
            await harness.engine.requestSync(["acc-1"]);
          }
          return { status: "blocked_auth" };
        },
      },
    });
    harness.source.discoverScopes = async () => {
      discoveryCalls += 1;
      if (discoveryCalls === 1) {
        await harness.engine.requestSync(["acc-1"]);
      }
      return { status: "blocked_auth" };
    };

    await harness.engine.runUntil(10_000);
    expect(discoveryCalls).toBe(1);
    expect(assistantCalls).toBe(1);

    // Because requestSync arrived while both calls were in flight, the next run
    // retries immediately instead of waiting 15 minutes.
    harness.advance(1000);
    await harness.engine.runUntil(harness.nowMs + 1000);
    expect(discoveryCalls).toBe(2);
    expect(assistantCalls).toBe(2);
    await harness.engine.close();
  });

  it("does not overwrite blocked_auth connection state when assistant catch-up pauses", async () => {
    const harness = idleCatchUpHarness({
      streamIds: ["inbox"],
      assistant: {
        async read() {
          return { status: "paused", retryAfterMs: 1000 };
        },
      },
    });
    const recordConnection = vi.spyOn(harness.store, "recordConnection");

    await harness.engine.runUntil(10_000);

    expect(recordConnection).not.toHaveBeenCalledWith({
      accountId: "acc-1",
      connection: "offline",
    });
    await harness.engine.close();
  });

  it("records blocked_auth connection when command execution or inspection is blocked", async () => {
    const harness = idleCatchUpHarness({ streamIds: ["inbox"] });
    const recordConnection = vi.spyOn(harness.store, "recordConnection");
    const operation = {
      key: { accountId: "acc-1", operationId: "op-1" },
      session: { accountId: "acc-1", generation: "g1" },
      authority: "backend" as const,
      payloadHash: "hash",
      intent: {
        kind: "metadata" as const,
        targets: [{ accountId: "acc-1", messageId: "m1" }],
        change: { kind: "archive" as const },
      },
    };
    let claimed = 0;
    vi.spyOn(harness.store, "claimWork").mockImplementation(async () => {
      claimed += 1;
      if (claimed === 1) {
        return { kind: "command", attemptId: "att-1", operation };
      }
      if (claimed === 2) {
        return {
          kind: "inspect",
          attemptId: "att-2",
          operation,
          receiptId: null,
        };
      }
      return null;
    });
    const blockedExecutor = {
      execute: vi.fn().mockResolvedValue({
        status: "not_dispatched",
        reason: "blocked_auth",
        retryAfterMs: 30_000,
      }),
      inspect: vi.fn().mockResolvedValue({
        status: "not_dispatched",
        reason: "blocked_auth",
        retryAfterMs: 30_000,
      }),
    };
    const store = Object.assign(harness.store, {
      settleAttempt: vi.fn().mockResolvedValue({ status: "deferred" }),
    });
    const engine = createMailEngine({
      store,
      source: harness.source,
      executor: blockedExecutor,
      runtime: createHostRuntime({ nowMs: () => harness.nowMs }),
    });

    await engine.runUntil(10_000);

    expect(blockedExecutor.execute).toHaveBeenCalledTimes(1);
    expect(blockedExecutor.inspect).toHaveBeenCalledTimes(1);
    const blockedCalls = recordConnection.mock.calls.filter(
      ([arg]) => arg.accountId === "acc-1" && arg.connection === "blocked_auth",
    );
    expect(blockedCalls).toHaveLength(2);
    await engine.close();
    await harness.engine.close();
  });

  it("indexes the search backlog while idle and claims work between batches", async () => {
    const harness = idleCatchUpHarness({ streamIds: ["inbox"] });
    const events: string[] = [];
    let batches = 3;
    vi.spyOn(harness.store, "claimWork").mockImplementation(async () => {
      events.push("claim");
      return null;
    });
    vi.spyOn(harness.store, "indexSearchBacklog").mockImplementation(
      async () => {
        batches -= 1;
        events.push("batch");
        return { remaining: batches > 0 };
      },
    );
    await harness.engine.runUntil(10_000);

    expect(events).toEqual([
      "claim",
      "batch",
      "claim",
      "batch",
      "claim",
      "batch",
    ]);
    await harness.engine.close();
  });

  it("continues partial sync pages without waiting for the idle interval", async () => {
    const harness = idleCatchUpHarness({
      streamIds: ["inbox"],
      partialPagesBeforeComplete: 1,
    });
    await harness.engine.runUntil(10_000);
    harness.advance(1000);
    await harness.engine.runUntil(11_000);
    harness.advance(1000);
    await harness.engine.runUntil(12_000);

    expect(harness.readChangeStreams).toEqual(["inbox", "inbox"]);
    await harness.engine.close();
  });
});

describe("mail engine changes read across a command", () => {
  it("keeps what a command confirmed when a page read before it lands after", async () => {
    let nowMs = 0;
    let releaseFirstRead = () => {};
    const firstReadHeld = new Promise<void>((resolve) => {
      releaseFirstRead = resolve;
    });
    let readCount = 0;
    const applied: string[][] = [];
    const queued = ["op-1"];
    const streams = [
      {
        accountId: "acc-1",
        streamId: "inbox",
        generation: "g1",
        checkpoint: "start",
      },
    ];
    const store = {
      ...idleCatchUpStore(streams),
      async claimWork() {
        const operationId = queued.shift();
        if (!operationId) return null;
        return {
          kind: "command",
          attemptId: `attempt-${operationId}`,
          operation: { key: { accountId: "acc-1", operationId } },
        };
      },
      async settleAttempt() {
        return {
          status: "committed",
          revision: { databaseEpoch: "test", sequence: 1 },
        };
      },
      async applySyncPage(input: Parameters<MailStore["applySyncPage"]>[0]) {
        applied.push(
          input.page.changes.map((change) =>
            change.kind === "message_patch" ? change.key.messageId : "",
          ),
        );
        return {
          status: "committed",
          revision: { databaseEpoch: "test", sequence: 1 },
        };
      },
    } as unknown as MailStore;
    const source: MailboxSource = {
      ...idleSource(),
      async discoverScopes() {
        return {
          status: "ok",
          value: {
            scopes: [{ id: "inbox", kind: "folder", folderId: "inbox" }],
            nextPage: null,
          },
        };
      },
      async readChanges({ session, requestId, position }) {
        readCount += 1;
        if (readCount === 1) await firstReadHeld;
        return {
          status: "page",
          page: {
            session,
            requestId,
            from: position,
            to: position,
            changes: [messagePatch("msg-1"), messagePatch("msg-2")],
            requiredHydration: [],
            bodies: [],
            roundComplete: true,
          },
        };
      },
    };
    const engine = createMailEngine({
      store,
      source,
      executor: {
        ...idleExecutor(),
        async execute() {
          await waitUntil(() => readCount === 1);
          // The read returns only after this command has settled.
          setTimeout(releaseFirstRead, 0);
          return {
            status: "confirmed",
            receiptId: "receipt-1",
            observations: [],
            targets: [
              {
                key: { accountId: "acc-1", messageId: "msg-1" },
                outcome: "applied",
                code: null,
              },
            ],
          };
        },
      },
      runtime: createHostRuntime({
        nowMs: () => nowMs,
        randomId: () => `id-${readCount}`,
      }),
    });

    await engine.runUntil(10_000);
    expect(applied).toEqual([["msg-2"]]);

    nowMs += 60_000;
    await engine.runUntil(70_000);
    expect(applied).toEqual([["msg-2"], ["msg-1", "msg-2"]]);
    await engine.close();
  });

  it("does not start a sync lane for an account purged while readAccountSyncStates is in flight", async () => {
    let releaseAccounts!: (accounts: AccountSyncState[]) => void;
    let readCalls = 0;
    let discoverCalls = 0;
    const store = {
      ...idleCatchUpStore([]),
      readAccountSyncStates() {
        readCalls += 1;
        if (readCalls > 1) return Promise.resolve([]);
        return new Promise<AccountSyncState[]>((resolve) => {
          releaseAccounts = resolve;
        });
      },
      async purgeAccount() {
        return { databaseEpoch: "test", sequence: 1 };
      },
    } as unknown as MailStore;
    const engine = createMailEngine({
      store,
      source: {
        ...idleSource(),
        async discoverScopes() {
          discoverCalls += 1;
          return { status: "ok", value: { scopes: [], nextPage: null } };
        },
      },
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => 1000 }),
    });

    const run = engine.runUntil(5000);
    await waitUntil(() => Boolean(releaseAccounts));
    await engine.purgeAccount("acc-1");
    releaseAccounts([
      {
        accountId: "acc-1",
        generation: "g1",
        assistantCursor: null,
        streams: [],
        stream: null,
      },
    ]);
    await run;

    expect(discoverCalls).toBe(0);
    await engine.close();
  });

  it("does not let a stopped sync lane clear a newer lane's backoff retry state", async () => {
    let nowMs = 1000;
    let accountPresent = true;
    let attempt = 0;
    let releaseFirstLane!: () => void;
    const store = {
      ...idleCatchUpStore([]),
      async readAccountSyncStates() {
        if (!accountPresent) return [];
        return [
          {
            accountId: "acc-1",
            generation: "g1",
            assistantCursor: null,
            streams: [
              {
                accountId: "acc-1",
                streamId: "primary",
                generation: "g1",
                checkpoint: "c1",
              },
            ],
            stream: {
              accountId: "acc-1",
              streamId: "primary",
              generation: "g1",
              checkpoint: "c1",
            },
          },
        ];
      },
      async purgeAccount() {
        accountPresent = false;
        return { databaseEpoch: "test", sequence: 1 };
      },
    } as unknown as MailStore;
    const engine = createMailEngine({
      store,
      source: {
        ...idleSource(),
        async discoverScopes() {
          attempt += 1;
          if (attempt === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstLane = resolve;
            });
            return { status: "ok", value: { scopes: [], nextPage: null } };
          }
          throw new Error("provider boom");
        },
      },
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => nowMs }),
    });

    // Start lane 1 and suspend inside discoverScopes.
    const firstRun = engine.runUntil(nowMs + 50);
    await waitUntil(() => attempt === 1);
    // Purge stops lane 1; immediately re-add account and start lane 2 which fails into backoff.
    await engine.purgeAccount("acc-1");
    accountPresent = true;
    await expect(engine.runUntil(nowMs + 50)).rejects.toThrow("provider boom");
    // Release lane 1's underlying promise so any stale settlement handlers run.
    releaseFirstLane();
    await firstRun;

    // Lane 2's backoff (1000ms) must still be intact; a run before retryAtMs must not start attempt 3.
    nowMs += 200;
    await engine.runUntil(nowMs + 50);
    expect(attempt).toBe(2);
    await engine.close();
  });

  it("does not let a stale pre-purge search job settle a newly created search", async () => {
    let releaseSearch1!: () => void;
    let searchCalls = 0;
    const hydratedCalls: number[] = [];
    const jobs: Array<{
      kind: "search";
      jobId: string;
      attemptId: string;
      accountId: string;
      session: { accountId: string; generation: string };
      predicate: ConversationQuery["predicate"];
      page: string | null;
    }> = [];
    const store = {
      ...idleCatchUpStore([]),
      async readAccountSyncStates() {
        return [];
      },
      async readMailboxView() {
        return {
          revision: { databaseEpoch: "test", sequence: 1 },
          view: {
            conversations: [],
            counts: {
              matchingConversations: 0,
              unreadConversations: 0,
              extent: "complete_scope",
            },
            nextPage: null,
            coverage: [],
            connection: "ready",
          },
        };
      },
      async enqueueSearch(input: {
        accountId: string;
        predicate: ConversationQuery["predicate"];
        page: string | null;
      }) {
        jobs.push({
          kind: "search",
          jobId: `job-${jobs.length + 1}`,
          attemptId: `attempt-${jobs.length + 1}`,
          accountId: input.accountId,
          session: { accountId: input.accountId, generation: "g1" },
          predicate: input.predicate,
          page: input.page,
        });
        return { databaseEpoch: "test", sequence: 1 };
      },
      async claimWork() {
        return jobs.shift() ?? null;
      },
      async enqueueHydration(input: { keys: unknown[] }) {
        hydratedCalls.push(input.keys.length);
        return { databaseEpoch: "test", sequence: 1 };
      },
      async completeJob() {
        return { databaseEpoch: "test", sequence: 1 };
      },
      async purgeAccount() {
        jobs.length = 0;
        return { databaseEpoch: "test", sequence: 1 };
      },
    } as unknown as MailStore;
    const engine = createMailEngine({
      store,
      source: {
        ...idleSource(),
        async search() {
          searchCalls += 1;
          if (searchCalls === 1) {
            await new Promise<void>((resolve) => {
              releaseSearch1 = resolve;
            });
            return {
              status: "ok",
              value: {
                matches: [{ accountId: "acc-1", messageId: "stale-msg" }],
                nextPage: null,
              },
            };
          }
          return {
            status: "ok",
            value: { matches: [], nextPage: null },
          };
        },
      },
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => 1000 }),
    });

    const query: ConversationQuery = {
      accountIds: ["acc-1"],
      predicate: { kind: "text", text: "invoice" },
      order: "newest_first",
      pageSize: 20,
      after: null,
    };

    const handle1 = engine.observeMailbox(query);
    await waitForReady(handle1);
    expect(handle1.getSnapshot().data?.searchStatus).toBe("loading");

    // Start runUntil so job1 is claimed and suspended at await source.search(...)
    const run = engine.runUntil(2000);
    await waitUntil(() => searchCalls === 1);

    // Purge account while job1 is in flight, then open a fresh search for the same query.
    await engine.purgeAccount("acc-1");
    handle1.close();
    const handle2 = engine.observeMailbox(query);
    await waitForReady(handle2);
    expect(handle2.getSnapshot().data?.searchStatus).toBe("loading");

    // Pause job2 by draining jobs so only job1 finishes right now.
    const savedJob2 = jobs.splice(0);
    releaseSearch1();
    await run;

    // Stale job1 must NOT have hydrated stale matches or marked handle2 ready.
    expect(hydratedCalls).toEqual([]);
    expect(handle2.getSnapshot().data?.searchStatus).toBe("loading");

    // Now let job2 actually run and settle handle2.
    jobs.push(...savedJob2);
    await engine.runUntil(2000);
    expect(searchCalls).toBe(2);
    expect(handle2.getSnapshot().data?.searchStatus).toBe("ready");
    handle2.close();
    await engine.close();
  });
});

function inboxQuery(): ConversationQuery {
  return {
    accountIds: ["acc-1"],
    predicate: { kind: "role", role: "inbox" },
    order: "newest_first",
    pageSize: 1,
    after: null,
  };
}

function mailboxWindowStore(requestedPageCounts: number[]): MailStore {
  return {
    async readMailboxWindow(input: ConversationQuery, pageCount: number) {
      requestedPageCounts.push(pageCount);
      return {
        revision: { databaseEpoch: "test", sequence: 1 },
        view: {
          conversations: [
            {
              key: {
                accountId: input.accountIds[0] ?? "acc-1",
                conversationId: `c${pageCount}`,
              },
              subject: `c${pageCount}`,
              preview: `c${pageCount}`,
              from: "ada@example.com",
              to: "me@example.com",
              senders: ["ada@example.com"],
              latestMessageAtMs: pageCount,
              unread: false,
              starred: false,
              hasAttachments: false,
              labelIds: [],
              roles: ["inbox"],
              pendingOperationIds: [],
            },
          ],
          counts: {
            matchingConversations: pageCount,
            unreadConversations: 0,
            extent: "complete_scope",
          },
          nextPage: null,
          coverage: [],
          connection: "ready",
        },
      };
    },
    async enqueueSearch() {
      return { databaseEpoch: "test", sequence: 0 };
    },
    async close() {},
  } as unknown as MailStore;
}

async function waitForReady(handle: QueryHandle<unknown>) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (handle.getSnapshot().status === "ready") return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("mailbox window did not become ready");
}

async function waitUntil(condition: () => boolean) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("condition was not met");
}

function archiveCommand(commandId: string) {
  return {
    accountId: "acc-1",
    commandId,
    conversations: [{ accountId: "acc-1", conversationId: commandId }],
    change: { kind: "archive" as const },
    observedRevision: { databaseEpoch: "test", sequence: 1 },
  };
}

function idleSource(): MailboxSource {
  return {
    async describe() {
      return {
        status: "ok",
        value: {
          strategy: "account_history",
          supportedChanges: ["archive"],
          maxPageSize: 50,
          maxHydrationBatch: 20,
        },
      };
    },
    async discoverScopes() {
      return { status: "ok", value: { scopes: [], nextPage: null } };
    },
    async beginBootstrap() {
      return { status: "paused", retryAfterMs: 0, reason: "unavailable" };
    },
    async enumerate() {
      return { status: "paused", retryAfterMs: 0, reason: "unavailable" };
    },
    async readChanges() {
      return { status: "paused", retryAfterMs: 0, reason: "unavailable" };
    },
    async hydrate() {
      return { status: "paused", retryAfterMs: 0, reason: "unavailable" };
    },
    async readConversationMembership() {
      return { status: "paused", retryAfterMs: 0, reason: "unavailable" };
    },
    async search() {
      return { status: "unsupported" };
    },
    async readAttachment() {
      return { status: "paused", retryAfterMs: 0, reason: "unavailable" };
    },
  };
}

function idleExecutor(): OperationExecutor {
  return {
    async execute() {
      return { status: "uncertain", receiptId: null };
    },
    async inspect() {
      return { status: "uncertain", receiptId: null };
    },
  };
}

function idleCatchUpHarness(input: {
  streamIds: string[];
  lowPriority?: string[];
  batch?: boolean;
  partialPagesBeforeComplete?: number;
  assistant?: AssistantStateSource;
  onSyncPageCommitted?: (page: import("./sync").SyncPage) => void;
}) {
  let nowMs = 0;
  let nextId = 0;
  const readChangeStreams: string[] = [];
  const streams: Array<AccountSyncState["streams"][number]> =
    input.streamIds.map((streamId) => ({
      accountId: "acc-1",
      streamId,
      generation: "g1",
      checkpoint: "start",
    }));
  let discoveredScopeRequests = 0;
  const batchReads: string[][] = [];
  let pagesRead = 0;
  let partialPagesRemaining = input.partialPagesBeforeComplete ?? 0;
  const source: MailboxSource = {
    ...idleSource(),
    async discoverScopes() {
      discoveredScopeRequests += 1;
      return {
        status: "ok",
        value: {
          scopes: input.streamIds.map((streamId) => ({
            id: streamId,
            kind: "folder" as const,
            folderId: streamId,
            priority: input.lowPriority?.includes(streamId)
              ? ("low" as const)
              : ("high" as const),
          })) satisfies ScopeDescriptor[],
          nextPage: null,
        },
      };
    },
    async readChanges({ session, requestId, position }) {
      readChangeStreams.push(position.streamId);
      harness.onReadChanges(position.streamId);
      const roundComplete = partialPagesRemaining === 0;
      if (partialPagesRemaining > 0) partialPagesRemaining -= 1;
      return {
        status: "page",
        page: {
          session,
          requestId,
          from: position,
          to: {
            ...position,
            checkpoint: `${position.streamId}-${++pagesRead}`,
          },
          changes: [],
          requiredHydration: [],
          bodies: [],
          roundComplete,
        },
      };
    },
  };
  if (input.batch) {
    source.readChangesBatch = async ({ session, reads, pageSize, signal }) => {
      batchReads.push(reads.map((read) => read.position.streamId));
      const results = [];
      for (const read of reads) {
        results.push(
          await source.readChanges({
            session,
            requestId: read.requestId,
            position: read.position,
            pageSize,
            signal,
          }),
        );
      }
      // Batched reads are tracked in batchReads, not as single reads.
      readChangeStreams.splice(-reads.length);
      return results;
    };
  }
  const store = idleCatchUpStore(streams);
  const engine = createMailEngine({
    store,
    source,
    executor: idleExecutor(),
    assistant: input.assistant,
    onSyncPageCommitted: input.onSyncPageCommitted,
    runtime: createHostRuntime({
      nowMs: () => nowMs,
      randomId: () => {
        nextId += 1;
        return `id-${nextId}`;
      },
    }),
  });
  const harness = {
    engine,
    store,
    source,
    readChangeStreams,
    batchReads,
    onReadChanges: (_streamId: string) => {},
    get discoveredScopeRequests() {
      return discoveredScopeRequests;
    },
    get nowMs() {
      return nowMs;
    },
    advance(ms: number) {
      nowMs += ms;
    },
  };
  return harness;
}

function multiAccountHarness(input: {
  accounts: Array<{
    accountId: string;
    streamIds: string[];
    readMs: number;
    hangs?: boolean;
    fails?: boolean;
  }>;
  syncLaneTimeoutMs?: number;
  onExecute?: (operationId: string) => void;
}) {
  let nowMs = 0;
  let nextId = 0;
  const reads: string[] = [];
  const hangingReads: Array<() => void> = [];
  const accounts: AccountSyncState[] = input.accounts.map((account) => ({
    accountId: account.accountId,
    generation: "g1",
    assistantCursor: null,
    streams: account.streamIds.map((streamId) => ({
      accountId: account.accountId,
      streamId,
      generation: "g1",
      checkpoint: "start",
    })),
    stream: null,
  }));
  const accountFor = (accountId: string) => {
    const account = input.accounts.find((item) => item.accountId === accountId);
    if (!account) throw new Error(`Unknown account ${accountId}`);
    return account;
  };
  const source: MailboxSource = {
    ...idleSource(),
    async discoverScopes({ session }) {
      return {
        status: "ok",
        value: {
          scopes: accountFor(session.accountId).streamIds.map((streamId) => ({
            id: streamId,
            kind: "folder" as const,
            folderId: streamId,
          })),
          nextPage: null,
        },
      };
    },
    async readChanges({ session, requestId, position }) {
      reads.push(`${session.accountId}:${position.streamId}`);
      const account = accountFor(session.accountId);
      nowMs += account.readMs;
      if (account.hangs) {
        await new Promise<void>((resolve) => hangingReads.push(resolve));
      }
      if (account.fails) throw new Error("read failed");
      return {
        status: "page",
        page: {
          session,
          requestId,
          from: position,
          to: position,
          changes: [],
          requiredHydration: [],
          bodies: [],
          roundComplete: true,
        },
      };
    },
  };
  const queuedCommands: string[] = [];
  const store = {
    ...idleCatchUpStore([]),
    async readAccountSyncStates() {
      return accounts;
    },
    async claimWork() {
      const operationId = queuedCommands.shift();
      if (!operationId) return null;
      return {
        kind: "command",
        attemptId: `attempt-${operationId}`,
        operation: { key: { accountId: "acc-a", operationId } },
      };
    },
    async settleAttempt() {
      return {
        status: "committed",
        revision: { databaseEpoch: "test", sequence: 1 },
      };
    },
    async purgeAccount() {
      return { databaseEpoch: "test", sequence: 1 };
    },
  } as unknown as MailStore;
  const engine = createMailEngine({
    store,
    source,
    syncLaneTimeoutMs: input.syncLaneTimeoutMs,
    executor: {
      ...idleExecutor(),
      async execute({ operation }) {
        input.onExecute?.(operation.key.operationId);
        return { status: "uncertain", receiptId: null };
      },
    },
    runtime: createHostRuntime({
      nowMs: () => nowMs,
      randomId: () => {
        nextId += 1;
        return `id-${nextId}`;
      },
    }),
  });
  return {
    engine,
    store,
    reads,
    get nowMs() {
      return nowMs;
    },
    advance(ms: number) {
      nowMs += ms;
    },
    releaseHangs() {
      for (const release of hangingReads.splice(0)) release();
    },
    queueCommand(operationId: string) {
      queuedCommands.push(operationId);
    },
    readsFor(accountId: string) {
      return reads.filter((read) => read.startsWith(`${accountId}:`)).length;
    },
    // Mirrors the host loop: short runs with a pause between them.
    async runFor(durationMs: number) {
      const endMs = nowMs + durationMs;
      while (nowMs < endMs) {
        await engine.runUntil(nowMs + 2000);
        nowMs += 250;
      }
    },
  };
}

function countOf(values: string[], value: string) {
  return values.filter((item) => item === value).length;
}

function folderIds(count: number) {
  return Array.from({ length: count }, (_, index) => `folder-${index}`);
}

function idleCatchUpStore(
  streams: Array<AccountSyncState["streams"][number]>,
): MailStore {
  let assistantCursor: string | null = null;
  return {
    async claimWork() {
      return null;
    },
    async releaseReadOnlyClaims() {},
    async readAccountSyncStates() {
      return [
        {
          accountId: "acc-1",
          generation: "g1",
          assistantCursor,
          streams,
          stream:
            streams.find((stream) => stream.streamId === "primary") ?? null,
        },
      ];
    },
    async registerSyncScopes() {
      return false;
    },
    async readBootstrapScan() {
      return null;
    },
    async applyAssistantEntries(
      input: Parameters<MailStore["applyAssistantEntries"]>[0],
    ) {
      assistantCursor = input.cursor ?? null;
      return { databaseEpoch: "test", sequence: streams.length };
    },
    async applySyncPage(input: Parameters<MailStore["applySyncPage"]>[0]) {
      const stream = streams.find(
        (item) => item.streamId === input.page.to.streamId,
      );
      if (stream) stream.checkpoint = input.page.to.checkpoint;
      return {
        status: "committed",
        revision: { databaseEpoch: "test", sequence: streams.length },
      };
    },
    async recordConnection() {
      return false;
    },
    async releaseDeferredOperations() {},
    async indexContactBacklog() {
      return { remaining: false };
    },
    async indexSearchBacklog() {
      return { remaining: false };
    },
    async close() {},
    streamCheckpoints() {
      return streams.map((stream) => stream.checkpoint);
    },
  } as unknown as MailStore & { streamCheckpoints(): Array<string | null> };
}

function assistantSource(cursors: Array<string | null>): AssistantStateSource {
  return {
    async read({ session, cursor }) {
      const currentCursor = cursor ?? null;
      cursors.push(currentCursor);
      return {
        status: "ok",
        page: {
          session,
          cursor: currentCursor,
          entries: [],
          nextCursor: currentCursor,
          reset: false,
        },
      };
    },
  };
}

function pagedAssistantSource(
  cursors: Array<string | null>,
): AssistantStateSource {
  return {
    async read({ session, cursor }) {
      const currentCursor = cursor ?? null;
      cursors.push(currentCursor);
      const nextCursor =
        currentCursor === null
          ? "cursor-1"
          : currentCursor === "cursor-1"
            ? "cursor-2"
            : currentCursor;
      return {
        status: "ok",
        page: {
          session,
          cursor: currentCursor,
          entries: [],
          nextCursor,
          reset: false,
        },
      };
    },
  };
}

function messagePatch(messageId: string) {
  return {
    kind: "message_patch" as const,
    key: { accountId: "acc-1", messageId },
    reference: {
      provider: "google" as const,
      messageId,
      conversationId: messageId,
      version: null,
    },
    fields: {},
  };
}
