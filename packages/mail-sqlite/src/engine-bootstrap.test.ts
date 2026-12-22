import { describe, expect, it, vi } from "vitest";
import {
  createMailEngine,
  createHostRuntime,
} from "@inboxzero/mail-core/engine";
import type {
  MailboxSource,
  ScopeDescriptor,
} from "@inboxzero/mail-core/ports/mailbox-source";
import type { ProviderChange } from "@inboxzero/mail-core/sync";
import { createNodeSqliteDriver } from "./node-sqlite";
import { createSqliteMailStore } from "./store";

describe("engine bootstrap coverage", () => {
  it("gives slow folders fair turns without timing out or refetching pages", async () => {
    let now = 1000;
    const requests: string[] = [];
    const scopes: ScopeDescriptor[] = Array.from(
      { length: 70 },
      (_, index) => ({
        id: `folder:${String(index).padStart(2, "0")}`,
        kind: "folder",
        folderId: String(index),
      }),
    );
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    const account = {
      accountId: "acc-1",
      provider: "microsoft" as const,
      generation: "g1",
    };
    await store.ensureAccount(account);
    const source: MailboxSource = {
      ...slowBootstrapSource({ onBootstrap() {}, onEnumerate() {}, scopes }),
      async beginBootstrap({ scope }) {
        return {
          status: "ok",
          value: {
            bootstrapId: "boot",
            enumerationToken: `${scope.id}/0`,
            catchUpFrom: null,
          },
        };
      },
      async enumerate({ page, signal }) {
        requests.push(page);
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            clearTimeout(timer);
            reject(new Error("enumeration aborted"));
          };
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          }, 5);
          signal.addEventListener("abort", onAbort, { once: true });
        });
        now += 3000;
        const [scopeId = "", offset] = page.split("/");
        const facts = {
          bootstrapId: "boot",
          scopeId,
          changes: [],
          requiredHydration: [],
          bodies: [],
        };
        if (Number(offset) === 0) {
          return {
            status: "ok",
            value: { ...facts, nextPage: `${scopeId}/20`, catchUpFrom: null },
          };
        }
        return {
          status: "ok",
          value: {
            ...facts,
            nextPage: null,
            catchUpFrom: {
              streamId: scopeId,
              generation: "g1",
              checkpoint: "enumerated",
            },
          },
        };
      },
    };
    const createEngine = () =>
      createMailEngine({
        // Keep SQLite open while replacing the engine that owns the sync lane.
        store: { ...store, async close() {} },
        source,
        executor: uncertainExecutor(),
        runtime: createHostRuntime({ nowMs: () => now }),
        syncLaneTimeoutMs: 100,
      });
    let engine = createEngine();
    const failures: unknown[] = [];
    try {
      for (let run = 0; run < 70 && failures.length < 3; run += 1) {
        try {
          await engine.runUntil(now + 1000);
        } catch (error) {
          failures.push(error);
        }
        now += 1000;
      }
      const repeatedPages = requests.length - new Set(requests).size;
      expect(
        new Set(requests.map((page) => page.split("/")[0])).size,
        `${failures.length} lane failures; ${repeatedPages} repeated pages`,
      ).toBe(70);
      expect(failures).toEqual([]);
      expect(requests).toHaveLength(70);
      await engine.close();
      await store.ensureAccount(account);
      engine = createEngine();
      await engine.runUntil(now + 1000);
      expect(requests[70]).toBe("folder:00/20");
      for (let run = 1; run < 70; run += 1) {
        await engine.runUntil(now + 1000);
      }
      expect(requests).toHaveLength(140);
      expect(new Set(requests).size).toBe(requests.length);
      const [state] = await store.readAccountSyncStates();
      expect(state?.streams).toHaveLength(70);
      expect(
        state?.streams.every((stream) => stream.checkpoint === "enumerated"),
      ).toBe(true);
    } finally {
      await engine.close();
      await store.close();
    }
  });

  it("keeps an unfinished initial bootstrap cursor across close and scope rediscovery", async () => {
    let now = 1000;
    const pages: string[] = [];
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    const account = {
      accountId: "acc-1",
      provider: "microsoft" as const,
      generation: "g1",
    };
    await store.ensureAccount(account);
    const source = slowBootstrapSource({
      onBootstrap() {},
      onEnumerate(page) {
        pages.push(page);
        now += 3000;
      },
      pages: ["page-1", "page-2"],
    });
    const createEngine = () =>
      createMailEngine({
        // Keep SQLite open while replacing the engine that owns the sync lane.
        store: { ...store, async close() {} },
        source,
        executor: uncertainExecutor(),
        runtime: createHostRuntime({ nowMs: () => now }),
      });
    const first = createEngine();
    await first.runUntil(now + 1000);
    await first.close();
    await store.ensureAccount(account);
    const second = createEngine();
    try {
      await second.runUntil(now + 1000);
      expect(pages).toEqual(["page-1", "page-2"]);
    } finally {
      await second.close();
      await store.close();
    }
  });

  it("finishes enumeration after bootstrap overruns the runUntil slice", async () => {
    const onSyncPageCommitted = vi.fn();
    let now = 1000;
    let enumerated = 0;
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "google",
      generation: "g1",
    });
    const engine = createMailEngine({
      onSyncPageCommitted,
      store,
      source: slowBootstrapSource({
        onBootstrap: () => {
          now = 5000;
        },
        onEnumerate: () => {
          enumerated += 1;
        },
      }),
      executor: {
        async execute() {
          return { status: "uncertain", receiptId: null };
        },
        async inspect() {
          return { status: "uncertain", receiptId: null };
        },
      },
      runtime: createHostRuntime({ nowMs: () => now }),
    });
    await engine.requestSync(["acc-1"]);
    await engine.runUntil(2000);
    const diagnostics = await engine.getDiagnostics("acc-1");
    expect(enumerated).toBe(1);
    expect(onSyncPageCommitted).not.toHaveBeenCalled();
    expect(diagnostics.coverage).toEqual([
      expect.objectContaining({
        accountId: "acc-1",
        scopeId: "primary",
        metadata: "complete",
      }),
    ]);
    await engine.close();
  });

  it("stores enumerated bodies so bootstrap content is available without hydrate", async () => {
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "google",
      generation: "g1",
    });
    const engine = createMailEngine({
      store,
      source: slowBootstrapSource({
        onBootstrap: () => {},
        onEnumerate: () => {},
        body: { html: "<p>First saved reply</p>", text: "First saved reply" },
      }),
      executor: {
        async execute() {
          return { status: "uncertain", receiptId: null };
        },
        async inspect() {
          return { status: "uncertain", receiptId: null };
        },
      },
      runtime: createHostRuntime({ nowMs: () => 1000 }),
    });
    await engine.requestSync(["acc-1"]);
    await engine.runUntil(5000);
    const conversation = await store.readConversation(
      { accountId: "acc-1", conversationId: "c1" },
      { after: null, pageSize: 10 },
    );
    expect(conversation.view.messages[0]?.content).toEqual({
      status: "available",
      html: "<p>First saved reply</p>",
      text: null,
      attachments: [],
      isMeetingInvitation: false,
    });
    await engine.close();
  });

  it("removes local messages omitted from a completed bootstrap", async () => {
    const onSyncPageCommitted = vi.fn();
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "google",
      generation: "g1",
    });
    await store.applySyncPage({
      ownerId: "owner",
      page: {
        session: { accountId: "acc-1", generation: "g1" },
        requestId: "prior",
        from: { streamId: "account:all", generation: "g1", checkpoint: null },
        to: { streamId: "account:all", generation: "g1", checkpoint: "old" },
        changes: [messagePatch("gone", "c-gone", ["draft"])],
        requiredHydration: [],
        roundComplete: true,
      },
    });
    const engine = createMailEngine({
      onSyncPageCommitted,
      store,
      source: slowBootstrapSource({
        onBootstrap: () => {},
        onEnumerate: () => {},
        readChangesOnce: { status: "reset_required", scopeId: "account:all" },
        scopeId: "account:all",
      }),
      executor: {
        async execute() {
          return { status: "uncertain", receiptId: null };
        },
        async inspect() {
          return { status: "uncertain", receiptId: null };
        },
      },
      runtime: createHostRuntime({ nowMs: () => 1000 }),
    });
    await engine.requestSync(["acc-1"]);
    await engine.runUntil(5000);
    expect(onSyncPageCommitted).not.toHaveBeenCalled();
    const inspection = await engine.inspect();
    expect(
      inspection.messages.find((row) => row.messageId === "gone")?.deleted,
    ).toBe(true);
    expect(
      inspection.messages.find((row) => row.messageId === "m1")?.deleted,
    ).toBe(false);
    await engine.close();
  });

  it("resumes a multi-page bootstrap from the stored scan cursor", async () => {
    let now = 1000;
    let beginCalls = 0;
    const enumeratedPages: string[] = [];
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "google",
      generation: "g1",
    });
    const engine = createMailEngine({
      store,
      source: slowBootstrapSource({
        onBootstrap: () => {
          beginCalls += 1;
        },
        onEnumerate: (page) => {
          enumeratedPages.push(page);
          // Each page uses up a whole bootstrap slice.
          now += 2000;
        },
        pages: ["page-1", "page-2"],
      }),
      executor: {
        async execute() {
          return { status: "uncertain", receiptId: null };
        },
        async inspect() {
          return { status: "uncertain", receiptId: null };
        },
      },
      runtime: createHostRuntime({ nowMs: () => now }),
    });
    await engine.requestSync(["acc-1"]);
    await engine.runUntil(1500);
    expect(beginCalls).toBe(1);
    expect(enumeratedPages).toEqual(["page-1"]);
    expect(
      await store.readBootstrapScan({
        session: { accountId: "acc-1", generation: "g1" },
        scopeId: "primary",
      }),
    ).toMatchObject({ page: "page-2" });

    await engine.runUntil(5000);
    expect(beginCalls).toBe(1);
    expect(enumeratedPages).toEqual(["page-1", "page-2"]);
    expect(
      await store.readBootstrapScan({
        session: { accountId: "acc-1", generation: "g1" },
        scopeId: "primary",
      }),
    ).toBeNull();
    const view = await store.readMailboxView({
      accountIds: ["acc-1"],
      predicate: { kind: "role", role: "inbox" },
      order: "newest_first",
      pageSize: 25,
      after: null,
    });
    expect(view.view.counts.matchingConversations).toBe(2);
    await engine.close();
  });

  it("lets a read queued during a sync run in between bootstrap pages", async () => {
    const events: string[] = [];
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "google",
      generation: "g1",
    });
    const engine = createMailEngine({
      store,
      source: slowBootstrapSource({
        onBootstrap: () => undefined,
        onEnumerate: (page) => {
          events.push(page);
          if (page !== "page-1") return;
          // Stands in for a window request arriving while page 1 is applied.
          setTimeout(() => {
            store.getDiagnostics("acc-1").then(() => events.push("read"));
          }, 0);
        },
        pages: ["page-1", "page-2", "page-3"],
      }),
      executor: {
        async execute() {
          return { status: "uncertain", receiptId: null };
        },
        async inspect() {
          return { status: "uncertain", receiptId: null };
        },
      },
      runtime: createHostRuntime({ nowMs: () => 1000 }),
    });
    await engine.requestSync(["acc-1"]);
    await engine.runUntil(2000);
    expect(events).toEqual(["page-1", "read", "page-2", "page-3"]);
    await engine.close();
  });

  it("passes the discovered folder scope descriptor into bootstrap", async () => {
    let receivedScope: ScopeDescriptor | null = null;
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "google",
      generation: "g1",
    });
    const engine = createMailEngine({
      store,
      source: slowBootstrapSource({
        onBootstrap: () => {},
        onEnumerate: () => {},
        scopeId: "folder:inbox",
        scopes: [
          { id: "folder:inbox", kind: "folder", folderId: "inbox-provider-id" },
        ],
        onBeginScope: (scope) => {
          receivedScope = scope;
        },
      }),
      executor: {
        async execute() {
          return { status: "uncertain", receiptId: null };
        },
        async inspect() {
          return { status: "uncertain", receiptId: null };
        },
      },
      runtime: createHostRuntime({ nowMs: () => 1000 }),
    });
    await engine.requestSync(["acc-1"]);
    await engine.runUntil(5000);
    expect(receivedScope).toEqual({
      id: "folder:inbox",
      kind: "folder",
      folderId: "inbox-provider-id",
    });
    await engine.close();
  });

  it.each([
    "rediscovery",
    "safety probe",
    "system folder retry",
    "provider system folder retry",
  ])("resumes a missing folder from its checkpoint on %s", async (recovery) => {
    let now = 1000;
    const providerSystem = recovery === "provider system folder retry";
    const system = recovery === "system folder retry" || providerSystem;
    const folder = {
      priority: recovery === "system folder retry" ? "high" : "low",
      id: "projects",
      kind: "folder",
      folderId: "projects",
    } as const;
    const scopes: ScopeDescriptor[] = [
      { id: "inbox", kind: "folder", folderId: "inbox" },
      folder,
    ];
    const reads: string[] = [];
    let missing = true;
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "microsoft",
      generation: "g1",
    });
    const engine = createMailEngine({
      store,
      source: {
        ...slowBootstrapSource({ onBootstrap() {}, onEnumerate() {}, scopes }),
        async readChanges({ position, session, requestId }) {
          reads.push(position.streamId);
          if (position.streamId === "projects") {
            expect(position.checkpoint).toBe("enumerated");
            if (missing)
              return {
                status: "paused",
                reason: "unavailable",
                retryAfterMs: 600_000,
                missingScopePriority: providerSystem ? "high" : "unknown",
              };
          }
          return {
            status: "page",
            page: {
              session,
              requestId,
              from: position,
              to: position,
              changes: [],
              requiredHydration: [],
              roundComplete: true,
            },
          };
        },
      },
      executor: uncertainExecutor(),
      runtime: createHostRuntime({ nowMs: () => now }),
    });
    try {
      await engine.runUntil(now + 1000);
      now += 600_000;
      await engine.runUntil(now + 1000);
      expect(reads.splice(0)).toEqual(["inbox", "projects"]);
      expect(await engine.getSyncFreshness()).toMatchObject([
        {
          connection: system ? "offline" : "ready",
          streamsPaused: 1,
          oldestStreamCaughtUpAgeMs: system ? 600_000 : 0,
        },
      ]);
      scopes.pop();
      missing = false;
      now += 600_000;
      await engine.requestSync(["acc-1"]);
      await engine.runUntil(now + 1000);
      if (!system) {
        expect(reads.splice(0)).toEqual(["inbox"]);
        expect(await engine.getSyncFreshness()).toMatchObject([
          {
            connection: "ready",
            streamsPaused: 1,
            oldestStreamCaughtUpAgeMs: 0,
            oldestPausedStreamCaughtUpAgeMs: 1_200_000,
          },
        ]);
        if (recovery === "rediscovery") scopes.push(folder);
        now += recovery === "rediscovery" ? 600_000 : 6 * 60 * 60_000;
        await engine.runUntil(now + 1000);
      }
      expect(reads).toEqual(["inbox", "projects"]);
      expect(await engine.getSyncFreshness()).toMatchObject([
        {
          connection: "ready",
          streamsPaused: 0,
          oldestPausedStreamCaughtUpAgeMs: null,
        },
      ]);
    } finally {
      await engine.close();
    }
  });

  it.each([
    "unknown",
    "low",
    "high",
  ] as const)("handles a saved folder omitted after restart with %s provider priority", async (priority) => {
    let now = 1000;
    const scopes: ScopeDescriptor[] = [
      { id: "inbox", kind: "folder", folderId: "inbox" },
      { id: "saved", kind: "folder", folderId: "saved" },
    ];
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "microsoft",
      generation: "g1",
    });
    const reads: string[] = [];
    const createEngine = () =>
      createMailEngine({
        store: { ...store, async close() {} },
        source: {
          ...slowBootstrapSource({
            onBootstrap() {},
            onEnumerate() {},
            scopes,
          }),
          async readChanges({ position, session, requestId }) {
            reads.push(position.streamId);
            if (position.streamId === "saved")
              return {
                status: "paused",
                reason: "unavailable",
                retryAfterMs: 600_000,
                missingScopePriority: priority,
              };
            return {
              status: "page",
              page: {
                session,
                requestId,
                from: position,
                to: position,
                changes: [],
                requiredHydration: [],
                roundComplete: true,
              },
            };
          },
        },
        executor: uncertainExecutor(),
        runtime: createHostRuntime({ nowMs: () => now }),
      });
    let engine = createEngine();
    try {
      await engine.runUntil(now + 1000);
      await engine.close();
      scopes.pop();
      engine = createEngine();
      await engine.runUntil(now + 1000);
      expect(reads.splice(0)).toEqual(["inbox", "saved"]);
      expect(await engine.getSyncFreshness()).toMatchObject([
        {
          connection: priority === "low" ? "ready" : "offline",
          streamsPaused: 1,
        },
      ]);
      now += 60_000;
      await engine.runUntil(now + 1000);
      expect(await engine.getSyncFreshness()).toMatchObject([
        {
          streamsPaused: 1,
          oldestStreamCaughtUpAgeMs: priority === "low" ? 0 : 60_000,
          oldestPausedStreamCaughtUpAgeMs: 60_000,
        },
      ]);
      now += 540_000;
      await engine.runUntil(now + 1000);
      expect(reads.filter((id) => id === "saved")).toHaveLength(
        priority === "low" ? 0 : 1,
      );
      expect(await engine.getSyncFreshness()).toMatchObject([
        {
          connection: priority === "low" ? "ready" : "offline",
        },
      ]);
    } finally {
      await engine.close();
      await store.close();
    }
  });

  it("honors a folder's retry delay across an engine restart", async () => {
    let now = 1000;
    const scopes: ScopeDescriptor[] = [
      { id: "inbox", kind: "folder", folderId: "inbox" },
      { id: "custom", kind: "folder", folderId: "custom" },
    ];
    const readStreams: string[] = [];
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "microsoft",
      generation: "g1",
    });
    const createEngine = () =>
      createMailEngine({
        store: { ...store, async close() {} },
        source: {
          ...slowBootstrapSource({
            onBootstrap() {},
            onEnumerate() {},
            scopes,
          }),
          async readChanges({ position }) {
            readStreams.push(position.streamId);
            return {
              status: "paused",
              retryAfterMs: position.streamId === "custom" ? 10 * 60_000 : 0,
              reason: "unavailable",
            };
          },
        },
        executor: uncertainExecutor(),
        runtime: createHostRuntime({ nowMs: () => now }),
      });
    let engine = createEngine();
    try {
      await engine.runUntil(now + 1000);
      now += 61_000;
      await engine.runUntil(now + 1000);
      expect(readStreams).toEqual(["custom", "inbox"]);
      const retryAtMs = now + 10 * 60_000;

      const position = {
        streamId: "custom",
        generation: "g1",
        checkpoint: "enumerated",
      };
      const unchangedPage = await store.applySyncPage({
        ownerId: "owner",
        page: {
          session: { accountId: "acc-1", generation: "g1" },
          requestId: "late-newest-page",
          from: position,
          to: position,
          changes: [],
          requiredHydration: [],
          roundComplete: false,
        },
      });
      expect(unchangedPage.status).toBe("committed");

      await engine.close();
      engine = createEngine();
      now = retryAtMs - 1;
      await engine.requestSync(["acc-1"]);
      await engine.runUntil(now + 1000);
      expect(readStreams).toEqual(["custom", "inbox", "inbox"]);

      now = retryAtMs;
      await engine.requestSync(["acc-1"]);
      await engine.runUntil(now + 1000);
      expect(readStreams).toEqual([
        "custom",
        "inbox",
        "inbox",
        "custom",
        "inbox",
      ]);
    } finally {
      await engine.close();
      await store.close();
    }
  });

  it("commits the remaining batch pages when a retry deadline write fails", async () => {
    let now = 1000;
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "microsoft",
      generation: "g1",
    });
    const failure = new Error("Retry deadline write failed");
    const deferSyncStream = vi
      .fn(store.deferSyncStream)
      .mockRejectedValueOnce(failure);
    const engine = createMailEngine({
      store: { ...store, deferSyncStream },
      source: {
        ...slowBootstrapSource({
          onBootstrap() {},
          onEnumerate() {},
          scopes: [
            { id: "custom", kind: "folder", folderId: "custom" },
            { id: "inbox", kind: "folder", folderId: "inbox" },
          ],
        }),
        async readChangesBatch({ reads, session }) {
          return reads.map(({ position, requestId }) => {
            if (position.streamId === "custom") {
              return {
                status: "paused",
                retryAfterMs: 10 * 60_000,
                reason: "unavailable",
              };
            }
            return {
              status: "page",
              page: {
                session,
                requestId,
                from: position,
                to: { ...position, checkpoint: "inbox-advanced" },
                changes: [],
                requiredHydration: [],
                roundComplete: true,
              },
            };
          });
        },
      },
      executor: uncertainExecutor(),
      runtime: createHostRuntime({ nowMs: () => now }),
    });
    try {
      await engine.runUntil(now + 1000);
      now += 61_000;
      await expect(engine.runUntil(now + 1000)).rejects.toThrow(failure);
      const [account] = await store.readAccountSyncStates();
      expect(
        account?.streams.find((stream) => stream.streamId === "inbox")
          ?.checkpoint,
      ).toBe("inbox-advanced");

      await engine.runUntil(now + 1000);
      expect(deferSyncStream).toHaveBeenCalledTimes(2);
    } finally {
      await engine.close();
    }
  });

  it("starts every discovered folder in one pass after the time budget runs out", async () => {
    let now = 1000;
    const receivedScopes: string[] = [];
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "microsoft",
      generation: "g1",
    });
    const engine = createMailEngine({
      store,
      source: slowBootstrapSource({
        onBootstrap: () => {},
        onEnumerate: () => {
          now = 2000;
        },
        scopes: [
          { id: "folder:a", kind: "folder", folderId: "a" },
          { id: "folder:b", kind: "folder", folderId: "b" },
        ],
        onBeginScope: (scope) => {
          receivedScopes.push(scope.id);
        },
      }),
      executor: {
        async execute() {
          return { status: "uncertain", receiptId: null };
        },
        async inspect() {
          return { status: "uncertain", receiptId: null };
        },
      },
      runtime: createHostRuntime({ nowMs: () => now }),
    });
    await engine.requestSync(["acc-1"]);
    await engine.runUntil(1500);
    // The lane outlives the spent budget, so wait on it rather than racing
    // runUntil's zero-delay return.
    await vi.waitFor(() =>
      expect(receivedScopes).toEqual(["folder:a", "folder:b"]),
    );
    expect((await engine.getDiagnostics("acc-1")).coverage).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scopeId: "folder:a", metadata: "complete" }),
        expect.objectContaining({ scopeId: "folder:b", metadata: "complete" }),
      ]),
    );

    await engine.runUntil(5000);
    expect(receivedScopes).toEqual(["folder:a", "folder:b"]);
    const inspection = await store.inspect();
    expect(inspection.streams.map((stream) => stream.streamId).sort()).toEqual([
      "folder:a",
      "folder:b",
    ]);
    await engine.close();
  });

  it("syncs system folders before custom folders in a mailbox with many folders", async () => {
    let now = 1000;
    const receivedScopes: string[] = [];
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "microsoft",
      generation: "g1",
    });
    const engine = createMailEngine({
      store,
      source: slowBootstrapSource({
        onBootstrap: () => {},
        // Each folder uses up a whole bootstrap slice.
        onEnumerate: () => {
          now += 3000;
        },
        scopes: [
          ...Array.from({ length: 10 }, (_, index) => ({
            id: `custom:${index}`,
            kind: "folder" as const,
            folderId: `custom:${index}`,
            priority: "low" as const,
          })),
          {
            id: "inbox",
            kind: "folder",
            folderId: "inbox",
            priority: "high",
          },
        ],
        onBeginScope: (scope) => {
          receivedScopes.push(scope.id);
        },
      }),
      executor: uncertainExecutor(),
      runtime: createHostRuntime({ nowMs: () => now }),
    });
    try {
      for (let run = 0; run < 40 && receivedScopes.length < 11; run += 1)
        await engine.runUntil(now + 1000);
      expect(receivedScopes[0]).toBe("inbox");
      expect(new Set(receivedScopes).size).toBe(11);
    } finally {
      await engine.close();
    }
  });

  it("keeps syncing custom folders while a huge inbox is still loading", async () => {
    let now = 1000;
    const receivedScopes: string[] = [];
    const custom = Array.from({ length: 4 }, (_, index) => `custom:${index}`);
    const base = slowBootstrapSource({
      onBootstrap: () => {},
      onEnumerate: () => {},
      scopes: [
        { id: "inbox", kind: "folder", folderId: "inbox", priority: "high" },
        ...custom.map((id) => ({
          id,
          kind: "folder" as const,
          folderId: id,
          priority: "low" as const,
        })),
      ],
    });
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "microsoft",
      generation: "g1",
    });
    const engine = createMailEngine({
      store,
      source: {
        ...base,
        async beginBootstrap({ scope }) {
          return {
            status: "ok",
            value: {
              bootstrapId: "boot",
              enumerationToken: `${scope.id}/0`,
              catchUpFrom: null,
            },
          };
        },
        async enumerate({ page }) {
          now += 3000;
          const [scopeId = "", offset] = page.split("/");
          receivedScopes.push(scopeId);
          const facts = {
            bootstrapId: "boot",
            scopeId,
            changes: [],
            requiredHydration: [],
            bodies: [],
          };
          if (scopeId === "inbox") {
            return {
              status: "ok",
              value: {
                ...facts,
                nextPage: `inbox/${Number(offset) + 1}`,
                catchUpFrom: null,
              },
            };
          }
          return {
            status: "ok",
            value: {
              ...facts,
              nextPage: null,
              catchUpFrom: {
                streamId: scopeId,
                generation: "g1",
                checkpoint: "enumerated",
              },
            },
          };
        },
      },
      executor: uncertainExecutor(),
      runtime: createHostRuntime({ nowMs: () => now }),
    });
    try {
      for (let run = 0; run < 40 && receivedScopes.length < 8; run += 1)
        await engine.runUntil(now + 1000);
      expect(receivedScopes.slice(0, 8)).toEqual(
        custom.flatMap((id) => ["inbox", id]),
      );
    } finally {
      await engine.close();
    }
  });

  it("stops waiting on unsynced folders the mailbox no longer has", async () => {
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    const session = { accountId: "acc-1", generation: "g1" };
    await store.ensureAccount({ ...session, provider: "microsoft" });
    await store.registerSyncScopes({ session, scopeIds: ["old-inbox"] });
    const engine = createMailEngine({
      store,
      source: slowBootstrapSource({
        onBootstrap: () => {},
        onEnumerate: () => {},
        scopes: [{ id: "new-inbox", kind: "folder", folderId: "new-inbox" }],
      }),
      executor: uncertainExecutor(),
      runtime: createHostRuntime({ nowMs: () => 1000 }),
    });
    try {
      await engine.runUntil(5000);
      expect((await engine.getDiagnostics("acc-1")).coverage).toEqual([
        expect.objectContaining({ scopeId: "new-inbox", metadata: "complete" }),
      ]);
    } finally {
      await engine.close();
    }
  });

  it("pauses a bootstrap scan when enumeration returns the same cursor", async () => {
    let enumerated = 0;
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "google",
      generation: "g1",
    });
    const engine = createMailEngine({
      store,
      source: slowBootstrapSource({
        onBootstrap: () => {},
        onEnumerate: () => {
          enumerated += 1;
        },
        repeatNextPage: true,
      }),
      executor: {
        async execute() {
          return { status: "uncertain", receiptId: null };
        },
        async inspect() {
          return { status: "uncertain", receiptId: null };
        },
      },
      runtime: createHostRuntime({ nowMs: () => 1000 }),
    });
    await engine.requestSync(["acc-1"]);
    await engine.runUntil(5000);
    expect(enumerated).toBe(1);
    const scan = await store.readBootstrapScan({
      session: { accountId: "acc-1", generation: "g1" },
      scopeId: "primary",
    });
    expect(scan).toMatchObject({
      page: "page-1",
      nextAttemptAtMs: 61_000,
      errorCode: "non_advancing_cursor",
    });
    await engine.runUntil(5000);
    expect(enumerated).toBe(1);
    await engine.close();
  });

  it("waits out a paused enumeration instead of retrying it every run", async () => {
    let now = 1000;
    let enumerated = 0;
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "google",
      generation: "g1",
    });
    const engine = createMailEngine({
      store,
      source: slowBootstrapSource({
        onBootstrap: () => {},
        onEnumerate: () => {
          enumerated += 1;
        },
        pauseFirstEnumerationMs: 15_000,
      }),
      executor: {
        async execute() {
          return { status: "uncertain", receiptId: null };
        },
        async inspect() {
          return { status: "uncertain", receiptId: null };
        },
      },
      runtime: createHostRuntime({ nowMs: () => now }),
    });
    await engine.requestSync(["acc-1"]);
    await engine.runUntil(5000);
    await engine.runUntil(5000);
    expect(enumerated).toBe(1);

    now = 16_000;
    await engine.runUntil(20_000);
    expect(enumerated).toBe(2);
    expect((await engine.getDiagnostics("acc-1")).coverage).toEqual([
      expect.objectContaining({ scopeId: "primary", metadata: "complete" }),
    ]);
    await engine.close();
  });

  it("waits for the idle interval when the provider keeps asking for a resync", async () => {
    let now = 1000;
    let beginCalls = 0;
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "google",
      generation: "g1",
    });
    const engine = createMailEngine({
      store,
      source: slowBootstrapSource({
        onBootstrap: () => {
          beginCalls += 1;
        },
        onEnumerate: () => {},
        resetEveryRead: true,
      }),
      executor: uncertainExecutor(),
      runtime: createHostRuntime({ nowMs: () => now }),
    });
    await engine.requestSync(["acc-1"]);

    for (let elapsed = 0; elapsed < 59_000; elapsed += 250) {
      now += 250;
      await engine.runUntil(now + 2000);
    }

    // The first sync plus one resync; further resyncs wait for the interval.
    expect(beginCalls).toBe(2);
    await engine.close();
  });

  it("finishes a resync bootstrap that spans runs without waiting for the idle interval", async () => {
    let now = 1000;
    let readChangesCalls = 0;
    const pages = Array.from({ length: 30 }, (_, index) => `page-${index + 1}`);
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "google",
      generation: "g1",
    });
    const engine = createMailEngine({
      store,
      source: slowBootstrapSource({
        onBootstrap: () => {},
        onEnumerate: () => {},
        onReadChanges: () => {
          readChangesCalls += 1;
        },
        readChangesOnce: { status: "reset_required", scopeId: "primary" },
        pages,
      }),
      executor: uncertainExecutor(),
      runtime: createHostRuntime({ nowMs: () => now }),
    });
    await engine.requestSync(["acc-1"]);
    for (let run = 0; run < 3 && readChangesCalls === 0; run += 1) {
      now += 250;
      await engine.runUntil(now + 2000);
    }
    expect(readChangesCalls).toBe(1);
    expect(
      await store.readBootstrapScan({
        session: { accountId: "acc-1", generation: "g1" },
        scopeId: "primary",
      }),
    ).toMatchObject({ page: "page-26" });

    for (let run = 0; run < 4; run += 1) {
      now += 250;
      await engine.runUntil(now + 2000);
    }

    expect(
      await store.readBootstrapScan({
        session: { accountId: "acc-1", generation: "g1" },
        scopeId: "primary",
      }),
    ).toBeNull();
    expect(readChangesCalls).toBe(1);
    await engine.close();
  });
  it("finishes a resync bootstrap left unfinished by an engine restart", async () => {
    let now = 1000;
    let readChangesCalls = 0;
    const pages = Array.from({ length: 30 }, (_, index) => `page-${index + 1}`);
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "google",
      generation: "g1",
    });
    const source = slowBootstrapSource({
      onBootstrap: () => {},
      onEnumerate: () => {},
      onReadChanges: () => {
        readChangesCalls += 1;
      },
      readChangesOnce: { status: "reset_required", scopeId: "primary" },
      pages,
    });
    const createEngine = () =>
      createMailEngine({
        store,
        source,
        executor: uncertainExecutor(),
        runtime: createHostRuntime({ nowMs: () => now }),
      });
    const beforeRestart = createEngine();
    await beforeRestart.requestSync(["acc-1"]);
    for (let run = 0; run < 3 && readChangesCalls === 0; run += 1) {
      now += 250;
      await beforeRestart.runUntil(now + 2000);
    }
    expect(
      await store.readBootstrapScan({
        session: { accountId: "acc-1", generation: "g1" },
        scopeId: "primary",
      }),
    ).toMatchObject({ page: "page-26" });

    const afterRestart = createEngine();
    for (let run = 0; run < 4; run += 1) {
      now += 250;
      await afterRestart.runUntil(now + 2000);
    }

    expect(
      await store.readBootstrapScan({
        session: { accountId: "acc-1", generation: "g1" },
        scopeId: "primary",
      }),
    ).toBeNull();
    await afterRestart.close();
  });
});

function uncertainExecutor() {
  return {
    async execute() {
      return { status: "uncertain" as const, receiptId: null };
    },
    async inspect() {
      return { status: "uncertain" as const, receiptId: null };
    },
  };
}

function slowBootstrapSource(hooks: {
  onBootstrap: () => void;
  onEnumerate: (page: string) => void;
  readChangesOnce?: { status: "reset_required"; scopeId: string };
  resetEveryRead?: boolean;
  onReadChanges?: () => void;
  body?: { html: string | null; text: string | null };
  scopeId?: string;
  pages?: string[];
  scopes?: ScopeDescriptor[];
  onBeginScope?: (scope: ScopeDescriptor) => void;
  repeatNextPage?: boolean;
  pauseFirstEnumerationMs?: number;
}): MailboxSource {
  const pages = hooks.pages ?? ["page-1"];
  const changesByPage = new Map(
    pages.map((page, index) => [
      page,
      messagePatch(`m${index + 1}`, `c${index + 1}`, ["inbox"]),
    ]),
  );
  const firstChange =
    changesByPage.get(pages[0] ?? "page-1") ??
    messagePatch("m1", "c1", ["inbox"]);
  let resetConsumed = false;
  let enumerationPaused = false;
  let activeScopeId = hooks.scopeId ?? "primary";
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
      return {
        status: "ok",
        value: {
          scopes: hooks.scopes ?? [
            { id: "primary", kind: "account", folderId: null },
          ],
          nextPage: null,
        },
      };
    },
    async beginBootstrap(input) {
      hooks.onBootstrap();
      hooks.onBeginScope?.(input.scope);
      activeScopeId = input.scope.id;
      return {
        status: "ok",
        value: {
          bootstrapId: "boot",
          enumerationToken: "page-1",
          catchUpFrom: null,
        },
      };
    },
    async enumerate(input) {
      hooks.onEnumerate(input.page);
      if (hooks.pauseFirstEnumerationMs && !enumerationPaused) {
        enumerationPaused = true;
        return {
          status: "paused",
          retryAfterMs: hooks.pauseFirstEnumerationMs,
          reason: "throttled",
        };
      }
      const change =
        changesByPage.get(input.page) ??
        messagePatch("m-missing", "c-missing", ["inbox"]);
      const pageIndex = pages.indexOf(input.page);
      const nextPage = hooks.repeatNextPage
        ? input.page
        : pageIndex >= 0
          ? (pages[pageIndex + 1] ?? null)
          : null;
      const base = {
        bootstrapId: "boot",
        scopeId: activeScopeId,
        changes: [change],
        requiredHydration: [],
        bodies: hooks.body
          ? [
              {
                key: { accountId: "acc-1", messageId: "m1" },
                version: "1",
                html: hooks.body.html,
                text: hooks.body.text,
              },
            ]
          : [],
      };
      return {
        status: "ok",
        value: nextPage
          ? { ...base, nextPage, catchUpFrom: null }
          : {
              ...base,
              nextPage: null,
              catchUpFrom: {
                streamId: activeScopeId,
                generation: "g1",
                checkpoint: "enumerated",
              },
            },
      };
    },
    async readChanges() {
      hooks.onReadChanges?.();
      if (hooks.resetEveryRead) {
        return { status: "reset_required", scopeId: activeScopeId };
      }
      if (hooks.readChangesOnce && !resetConsumed) {
        resetConsumed = true;
        return hooks.readChangesOnce;
      }
      return { status: "paused", retryAfterMs: 0, reason: "unavailable" };
    },
    async hydrate() {
      return {
        status: "ok",
        value: { changes: [], bodies: [], unresolved: [] },
      };
    },
    async readConversationMembership({ conversation }) {
      return {
        status: "ok",
        value: {
          status: "page",
          page: {
            conversation,
            resolutionId: "res",
            keys: [firstChange.key],
            changes: [],
            nextPage: null,
            evidence: null,
          },
        },
      };
    },
    async search() {
      return { status: "unsupported" };
    },
    async readAttachment() {
      return { status: "paused", retryAfterMs: 0, reason: "unavailable" };
    },
  };
}

function messagePatch(
  messageId: string,
  conversationId: string,
  roles: Array<"inbox" | "draft">,
): Extract<ProviderChange, { kind: "message_patch" }> {
  return {
    kind: "message_patch",
    key: { accountId: "acc-1", messageId },
    reference: {
      provider: "google",
      messageId,
      conversationId,
      version: "1",
    },
    fields: {
      subject: messageId,
      preview: messageId,
      from: "ada@example.com",
      to: ["me@example.com"],
      cc: [],
      receivedAtMs: 1000,
      read: false,
      starred: false,
      folderId: roles.includes("inbox") ? "inbox" : null,
      labelIds: roles.includes("inbox") ? ["INBOX"] : ["DRAFT"],
      categoryIds: [],
      roles,
      hasAttachments: false,
    },
  };
}
